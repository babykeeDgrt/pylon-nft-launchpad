<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import {
    NFT_BATCH_LIMIT,
    NFT_FEE_CREDIT_MICRONOID,
    NOIDIUM_NFTS_URL,
    PARANO1D_PROTOCOL_VERSION,
    formatNoidCompact,
    parseAllowlistText,
    formatLaunchpadHash,
    validateDropConfig,
    type ClassifiedRpcError,
    type DropAttribute,
    type DropListingStrategy,
    type RegisterDropEditionInput,
    type RegisterDropPayload,
  } from "@pylon-launchpad/shared";
  import {
    callRpcOrThrow,
    getMediaImageUrl,
    getMediaMetadataUrl,
    publishMedia,
    registerDrop,
  } from "../lib/api";
  import {
    datetimeLocalUtcToIso,
    formatDropPriceLabel,
    getDropCostSummary,
    setCreatorToken,
  } from "../lib/drops";
  import type { GeneratedAssetPack } from "../lib/generator";
  import {
    buildLaunchQueueSteps,
    buildLocalBackupZip,
    clearLaunchSession,
    fetchChainStatus,
    loadLatestLaunchSession,
    parseNoidToMicronoid,
    retryPendingPublishes,
    RpcClientError,
    runLaunchQueue,
    saveLaunchSession,
    validateAddressIndexInput,
    wipeBytes,
    type ChainStatusInfo,
    type LaunchSessionSnapshot,
    type ListingOptions,
    type MediaAssetBytes,
    type MediaPublishRecord,
    type QueueStep,
    type SavedReceiptRecord,
    type WalletMode,
  } from "../lib/launch";
  import { getProverClient } from "../lib/prover";
  import { walletStore } from "../lib/wallet";
  import { bytesToBase64 } from "../lib/studio";
  import TxApprovalModal from "./TxApprovalModal.svelte";

  type ApprovalRow = {
    label: string;
    value: string;
    mono?: boolean;
    emphasis?: boolean;
    title?: string;
  };
  type ApprovalStep = {
    label: string;
    detail?: string;
    state?: "pending" | "active" | "done" | "error";
  };

  interface Props {
    assetPack: GeneratedAssetPack | null;
    onGoToGenerate: () => void;
    onRestoreAssetPack?: (pack: GeneratedAssetPack) => void;
  }

  let { assetPack, onGoToGenerate, onRestoreAssetPack }: Props = $props();

  // Save-first IndexedDB persistence state
  let savedSessionAvailable = $state<LaunchSessionSnapshot | null>(null);
  let activeSessionId = $state(`session-${Date.now()}`);
  let lastSavedAt = $state<string | null>(null);
  let persistenceError = $state<string | null>(null);
  let restoredAssetsByHash = $state<Record<string, MediaAssetBytes>>({});

  // Shared non-custodial wallet state (in-memory only; wiped on lock)
  let walletMode = $state<WalletMode>("master");
  let addressIndexInput = $state(0);
  let rawSecretHex = $state("");
  let wallet = $derived(
    walletStore.unlocked && walletStore.address
      ? { address: walletStore.address, mode: walletStore.mode, addressIndex: walletStore.addressIndex }
      : null,
  );
  let walletBusy = $state(false);
  let walletError = $state<string | null>(null);
  let walletNotice = $state<string | null>(null);

  // Live chain status state
  let chainStatus = $state<ChainStatusInfo | null>(null);
  let chainLoading = $state(false);
  let rpcErrorInfo = $state<{
    kind: string;
    label: string;
    httpStatus: number;
    code: number | null;
    message: string;
  } | null>(null);

  // Launch queue settings & live progress
  let batchSize = $state(NFT_BATCH_LIMIT);
  let listEnabled = $state(false);
  let listPriceNoid = $state("1.0");
  let listExpiryOffset = $state(20_000);
  let listSelection = $state<"all" | "first">("first");

  // Launchpad Drops publishing settings (disabled by default to preserve existing flow)
  let dropsEnabled = $state(false);
  let dropsPriceNoid = $state("1.0");
  let dropsStartAtLocal = $state("");
  let dropsEndAtLocal = $state("");
  let dropsStartHeight = $state<string | number | null>("");
  let dropsEndHeight = $state<string | number | null>("");
  let dropsMaxPerAddress = $state<string | number | null>("");
  let dropsMaxPerTx = $state<string | number | null>("");
  let dropsAllowlistEnabled = $state(false);
  let dropsAllowlistStartAtLocal = $state("");
  let dropsAllowlistPriceNoid = $state("");
  let dropsAllowlistText = $state("");
  let dropsListingStrategy = $state<DropListingStrategy>("list_now");
  let dropsPublishState = $state<"idle" | "publishing" | "published" | "failed">("idle");
  let dropsPublishError = $state<string | null>(null);
  let dropsRegisteredId = $state<string | null>(null);
  let dropsCreatorAddress = $state<string | null>(null);

  let dropsAllowlistPreview = $derived(parseAllowlistText(dropsAllowlistText));
  let dropsParsedPriceMicronoid = $derived.by(() => {
    try {
      return parseNoidToMicronoid(dropsPriceNoid);
    } catch {
      return null;
    }
  });
  let dropsCostPreview = $derived(
    dropsParsedPriceMicronoid ? getDropCostSummary(dropsParsedPriceMicronoid, 1) : null,
  );
  let dropsHasFutureStartAt = $derived.by(() => {
    const iso = datetimeLocalUtcToIso(dropsStartAtLocal);
    if (!iso) return false;
    return Date.parse(iso) > Date.now();
  });
  let dropsHasFutureStartHeight = $derived.by(() => {
    const raw =
      dropsStartHeight === null || dropsStartHeight === undefined
        ? ""
        : String(dropsStartHeight).trim();
    if (!raw) return false;
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed <= 0) return false;
    if (chainStatus && Number.isFinite(chainStatus.height)) {
      return parsed > chainStatus.height;
    }
    return true;
  });
  let showListNowWarning = $derived(
    dropsEnabled &&
      dropsListingStrategy === "list_now" &&
      (dropsHasFutureStartAt || dropsHasFutureStartHeight || dropsAllowlistEnabled),
  );

  let queueSteps = $state<QueueStep[]>([]);
  let receipts = $state<SavedReceiptRecord[]>([]);
  let publishQueue = $state<MediaPublishRecord[]>([]);
  let capturedCollectionId = $state<string | null>(null);
  let isLaunching = $state(false);
  let isRetryingPublishes = $state(false);
  let launchError = $state<string | null>(null);
  let backupNotice = $state<string | null>(null);
  let copiedKey = $state<string | null>(null);

  // Explicit transaction approval modal state
  let launchModalOpen = $state(false);
  let launchModalResume = $state(false);
  let launchModalDone = $state(false);
  let launchModalError = $state<string | null>(null);

  let collectionMetadataHash = $derived.by(() => {
    if (!assetPack) return null;
    return (
      assetPack.collectionMetadataHash ??
      assetPack.summary.collection.metadataHash ??
      assetPack.editions[0]?.metadataHash ??
      null
    );
  });

  let mediaAssetsByHash = $derived.by<Record<string, MediaAssetBytes>>(() => {
    const map: Record<string, MediaAssetBytes> = { ...restoredAssetsByHash };
    if (assetPack) {
      if (assetPack.collectionManifestBytes && collectionMetadataHash) {
        map[collectionMetadataHash] = {
          manifestBytes: assetPack.collectionManifestBytes,
          imageBytes: assetPack.collectionImageBytes,
          imageHash: assetPack.collectionManifest?.image?.hash,
        };
      }
      for (const ed of assetPack.editions) {
        map[ed.metadataHash] = {
          manifestBytes: ed.manifestBytes,
          imageBytes: ed.imageBytes,
          imageHash: ed.imageHash,
          editionId: ed.edition,
        };
      }
    }
    return map;
  });

  let receiptByTxid = $derived.by(() => {
    const map = new Map<string, SavedReceiptRecord>();
    for (const r of receipts) {
      map.set(r.txid, r);
    }
    return map;
  });

  let publishedCount = $derived(
    publishQueue.filter((item) => item.status === "published").length,
  );
  let pendingOrFailedPublishCount = $derived(
    publishQueue.filter((item) => item.status === "pending" || item.status === "failed").length,
  );
  let publishedPreviewCards = $derived(
    publishQueue
      .filter((item) => item.status === "published" && Boolean(item.imageHash))
      .map((item) => ({
        item,
        caption: formatPreviewCaption(item),
      })),
  );

  let hasResumableSteps = $derived(
    queueSteps.length > 0 &&
      queueSteps.some((step) => step.status === "failed" || step.status === "pending"),
  );

  let launchComplete = $derived.by(() => {
    if (queueSteps.length === 0) return false;
    const createStep = queueSteps.find((s) => s.kind === "create_collection");
    const mintSteps = queueSteps.filter((s) => s.kind === "mint_nfts");
    return (
      Boolean(createStep && createStep.status === "confirmed") &&
      mintSteps.length > 0 &&
      mintSteps.every((s) => s.status === "confirmed")
    );
  });

  let confirmedTxids = $derived(
    queueSteps
      .filter((s) => Boolean(s.txid))
      .map((s) => ({ label: s.label, kind: s.kind, txid: s.txid! })),
  );

  let persistenceCounts = $derived({
    images: assetPack
      ? assetPack.editions.length + (assetPack.collectionImageBytes ? 1 : 0)
      : savedSessionAvailable
        ? savedSessionAvailable.editions.length + (savedSessionAvailable.collectionImageBytes ? 1 : 0)
        : 0,
    manifests: assetPack
      ? assetPack.editions.length + (assetPack.collectionManifestBytes ? 1 : 0)
      : savedSessionAvailable
        ? savedSessionAvailable.editions.length + (savedSessionAvailable.collectionManifestBytes ? 1 : 0)
        : 0,
    receipts: receipts.length,
    pendingPublishes: pendingOrFailedPublishCount,
  });

  function classifyErrorBanner(err: unknown): {
    kind: string;
    label: string;
    httpStatus: number;
    code: number | null;
    message: string;
  } {
    if (err instanceof RpcClientError) {
      const c: ClassifiedRpcError = err.classified;
      if (c.kind === "pylon_gateway") {
        return {
          kind: c.kind,
          label: `Pylon Gateway Error (${c.pylonErrorKey ?? c.code})`,
          httpStatus: c.httpStatus,
          code: c.code,
          message: c.message,
        };
      }
      if (c.kind === "tip_changed") {
        return {
          kind: c.kind,
          label: "Chain Tip Changed (-32041)",
          httpStatus: c.httpStatus,
          code: c.code,
          message: c.message,
        };
      }
      if (c.kind === "upstream_rpc") {
        return {
          kind: c.kind,
          label: "Upstream noid_rpc Error (HTTP 200)",
          httpStatus: c.httpStatus,
          code: c.code,
          message: c.message,
        };
      }
      return {
        kind: c.kind,
        label: `HTTP Error (${c.httpStatus})`,
        httpStatus: c.httpStatus,
        code: c.code,
        message: c.message,
      };
    }

    return {
      kind: "network",
      label: "RPC Request Failed",
      httpStatus: 0,
      code: null,
      message: err instanceof Error ? err.message : "Unable to reach /api/rpc",
    };
  }

  function buildSessionSnapshot(state: {
    collectionId?: string;
    steps: QueueStep[];
    receipts: SavedReceiptRecord[];
    publishQueue: MediaPublishRecord[];
  }): LaunchSessionSnapshot {
    const now = new Date().toISOString();
    const editions = assetPack
      ? assetPack.editions.map((ed) => ({
          edition: ed.edition,
          name: ed.name,
          metadataHash: ed.metadataHash,
          imageHash: ed.imageHash,
          manifestBytes: new Uint8Array(ed.manifestBytes),
          imageBytes: new Uint8Array(ed.imageBytes),
        }))
      : Object.entries(restoredAssetsByHash)
          .filter(([, asset]) => asset.editionId !== undefined && asset.imageBytes && asset.imageHash)
          .map(([metadataHash, asset]) => ({
            edition: asset.editionId!,
            name: `Edition #${asset.editionId!}`,
            metadataHash,
            imageHash: asset.imageHash!,
            manifestBytes: new Uint8Array(asset.manifestBytes),
            imageBytes: new Uint8Array(asset.imageBytes!),
          }));

    return {
      id: activeSessionId,
      collectionName:
        assetPack?.summary.collection.name ??
        savedSessionAvailable?.collectionName ??
        "Untitled Collection",
      ...(collectionMetadataHash ? { collectionMetadataHash } : {}),
      ...(assetPack?.collectionManifestBytes
        ? { collectionManifestBytes: new Uint8Array(assetPack.collectionManifestBytes) }
        : {}),
      ...(assetPack?.collectionImageBytes
        ? { collectionImageBytes: new Uint8Array(assetPack.collectionImageBytes) }
        : {}),
      ...(state.collectionId ? { collectionId: state.collectionId } : {}),
      editions,
      steps: state.steps.map((s) => ({ ...s })),
      receipts: state.receipts.map((r) => ({ ...r, metadataHashes: [...r.metadataHashes] })),
      publishQueue: state.publishQueue.map((p) => ({ ...p })),
      savedAt: lastSavedAt ?? now,
      updatedAt: now,
    };
  }

  async function persistSnapshot(state: {
    collectionId?: string;
    steps: QueueStep[];
    receipts: SavedReceiptRecord[];
    publishQueue: MediaPublishRecord[];
  }): Promise<void> {
    persistenceError = null;
    try {
      const snapshot = buildSessionSnapshot(state);
      // Strictly never includes WalletCredentials or any secret field.
      await saveLaunchSession(snapshot);
      lastSavedAt = snapshot.updatedAt;
      savedSessionAvailable = snapshot;
    } catch (err: unknown) {
      persistenceError =
        err instanceof Error ? err.message : "Could not persist launch session to IndexedDB.";
    }
  }

  async function handleResumeSavedSession(): Promise<void> {
    const saved = savedSessionAvailable;
    if (!saved) return;
    persistenceError = null;
    backupNotice = null;

    activeSessionId = saved.id;
    capturedCollectionId = saved.collectionId ?? null;
    queueSteps = saved.steps.map((s) => ({ ...s }));
    receipts = saved.receipts.map((r) => ({ ...r, metadataHashes: [...r.metadataHashes] }));
    publishQueue = saved.publishQueue.map((p) => ({ ...p }));
    lastSavedAt = saved.updatedAt || saved.savedAt;

    const restoredMap: Record<string, MediaAssetBytes> = {};
    if (saved.collectionManifestBytes && saved.collectionMetadataHash) {
      restoredMap[saved.collectionMetadataHash] = {
        manifestBytes: new Uint8Array(saved.collectionManifestBytes),
        imageBytes: saved.collectionImageBytes
          ? new Uint8Array(saved.collectionImageBytes)
          : undefined,
      };
    }
    for (const ed of saved.editions) {
      restoredMap[ed.metadataHash] = {
        manifestBytes: new Uint8Array(ed.manifestBytes),
        imageBytes: new Uint8Array(ed.imageBytes),
        imageHash: ed.imageHash,
        editionId: ed.edition,
      };
    }
    restoredAssetsByHash = restoredMap;

    if (!assetPack && onRestoreAssetPack) {
      const decoder = new TextDecoder();
      const restoredEditions = saved.editions.map((ed) => {
        const parsedManifest = JSON.parse(decoder.decode(ed.manifestBytes));
        return {
          edition: ed.edition,
          name: ed.name,
          imagePath: `images/${ed.edition}.png`,
          manifestPath: `manifests/${ed.edition}.json`,
          imageBytes: new Uint8Array(ed.imageBytes),
          imageWidth: parsedManifest?.image?.width ?? 512,
          imageHeight: parsedManifest?.image?.height ?? 512,
          imageHash: ed.imageHash,
          manifest: parsedManifest,
          manifestBytes: new Uint8Array(ed.manifestBytes),
          metadataHash: ed.metadataHash,
          traitSelection: {},
          dataUrl: `data:image/png;base64,${bytesToBase64(ed.imageBytes)}`,
        };
      });
      const collectionManifest = saved.collectionManifestBytes
        ? JSON.parse(decoder.decode(saved.collectionManifestBytes))
        : undefined;
      onRestoreAssetPack({
        summary: {
          format: "pylon-asset-pack",
          version: 1,
          protocolVersion: PARANO1D_PROTOCOL_VERSION,
          collection: {
            name: saved.collectionName,
            supply: restoredEditions.length,
            seed: "restored",
            mode: "freehand",
            width: restoredEditions[0]?.imageWidth ?? 512,
            height: restoredEditions[0]?.imageHeight ?? 512,
            ...(saved.collectionMetadataHash ? { metadataHash: saved.collectionMetadataHash } : {}),
            ...(saved.collectionManifestBytes ? { manifestPath: "collection-manifest.json" } : {}),
          },
          editions: restoredEditions.map((ed) => ({
            edition: ed.edition,
            name: ed.name,
            imagePath: ed.imagePath,
            manifestPath: ed.manifestPath,
            imageHash: ed.imageHash,
            metadataHash: ed.metadataHash,
            width: ed.imageWidth,
            height: ed.imageHeight,
            bytes: ed.imageBytes.byteLength,
            attributes: ed.traitSelection,
          })),
          rarity: [],
        },
        collectionManifest,
        collectionManifestBytes: saved.collectionManifestBytes
          ? new Uint8Array(saved.collectionManifestBytes)
          : undefined,
        collectionMetadataHash: saved.collectionMetadataHash,
        collectionImageBytes: saved.collectionImageBytes
          ? new Uint8Array(saved.collectionImageBytes)
          : undefined,
        editions: restoredEditions,
      });
    }

    backupNotice = `Restored saved session (${saved.steps.length} steps, ${saved.receipts.length} receipts, ${saved.publishQueue.length} media records).`;
  }

  async function handleClearSavedSession(): Promise<void> {
    persistenceError = null;
    try {
      await clearLaunchSession();
      savedSessionAvailable = null;
      lastSavedAt = null;
      backupNotice = "Cleared saved IndexedDB session.";
    } catch (err: unknown) {
      persistenceError =
        err instanceof Error ? err.message : "Failed to clear saved session.";
    }
  }

  function handleDownloadBackup(): void {
    if (!assetPack) return;
    backupNotice = null;
    try {
      const zipBytes = buildLocalBackupZip({
        pack: assetPack,
        collectionId: capturedCollectionId ?? undefined,
        receipts,
        publishQueue,
      });
      const blob = new Blob([new Uint8Array(zipBytes)], { type: "application/zip" });
      const url = URL.createObjectURL(blob);
      const slug =
        assetPack.summary.collection.name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "") || "collection";
      const link = document.createElement("a");
      link.href = url;
      link.download = `${slug}-launch-backup.zip`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      backupNotice = `Downloaded "${link.download}" (${receipts.length} receipts, ${publishQueue.length} queue records).`;
    } catch (err: unknown) {
      persistenceError =
        err instanceof Error ? err.message : "Failed to generate backup ZIP.";
    }
  }

  async function handleUnlockWallet(): Promise<void> {
    walletError = null;
    walletNotice = null;
    walletBusy = true;

    const rawCopy = rawSecretHex;
    // Immediately clear text input so the hex string does not linger in DOM state.
    rawSecretHex = "";

    try {
      const validIndex =
        walletMode === "master" ? validateAddressIndexInput(Number(addressIndexInput)) : 0;
      await walletStore.unlockWithSecret(rawCopy, walletMode, validIndex);
      void walletStore.refreshBalance();
      walletNotice = `Unlocked in Web Worker memory (${walletMode === "master" ? `index ${validIndex}` : "direct spend"}).`;
    } catch (err: unknown) {
      walletError = err instanceof Error ? err.message : "Failed to unlock wallet.";
    } finally {
      walletBusy = false;
    }
  }

  async function handleGenerateDisposableWallet(): Promise<void> {
    walletError = null;
    walletNotice = null;
    walletBusy = true;
    rawSecretHex = "";

    try {
      const validIndex =
        walletMode === "master" ? validateAddressIndexInput(Number(addressIndexInput)) : 0;
      // Generated key is kept inside shared memory only; raw hex is discarded here.
      await walletStore.generateWallet(walletMode, validIndex);
      void walletStore.refreshBalance();
      walletNotice = "Disposable local test wallet generated inside Web Worker (in-memory only).";
    } catch (err: unknown) {
      walletError = err instanceof Error ? err.message : "Could not generate disposable wallet.";
    } finally {
      walletBusy = false;
    }
  }

  function handleLockAndWipe(): void {
    rawSecretHex = "";
    walletError = null;
    walletStore.lockAndWipe();
    walletNotice = "Secret buffer zeroed and prover Worker terminated.";
  }

  async function handleRefreshChain(): Promise<void> {
    chainLoading = true;
    rpcErrorInfo = null;
    try {
      chainStatus = await fetchChainStatus((method, params) => callRpcOrThrow(method, params));
    } catch (err: unknown) {
      rpcErrorInfo = classifyErrorBanner(err);
    } finally {
      chainLoading = false;
    }
  }

  function validateAndBuildListingOptions(): ListingOptions | undefined {
    if (!listEnabled) return undefined;
    if (dropsEnabled && dropsListingStrategy === "list_when_live") {
      return undefined;
    }
    const priceSource = dropsEnabled ? dropsPriceNoid : listPriceNoid;
    parseNoidToMicronoid(priceSource);
    const offset = Math.max(1, Math.floor(Number(listExpiryOffset) || 20_000));
    return {
      enabled: true,
      priceNoid: priceSource.trim(),
      expiryOffsetBlocks: offset,
      editions: listSelection,
    };
  }

  function applyFreeMintPreset(): void {
    dropsPriceNoid = "0.000001";
    listPriceNoid = "0.000001";
  }

  function buildValidatedDropPayloadInput(): {
    payloadBase: Omit<
      RegisterDropPayload,
      | "collectionId"
      | "creatorAddress"
      | "name"
      | "collectionMetadataHash"
      | "totalSupply"
      | "mintedCount"
      | "proofReceiptHex"
      | "editions"
    >;
  } {
    let mintPriceMicronoid: string;
    const rawPriceTrimmed = dropsPriceNoid.trim();
    if (rawPriceTrimmed === "0" || rawPriceTrimmed === "0.0" || rawPriceTrimmed === "0.000000") {
      mintPriceMicronoid = "0";
    } else {
      mintPriceMicronoid = parseNoidToMicronoid(rawPriceTrimmed);
    }

    let allowlistPriceMicronoid: string | null = null;
    if (dropsAllowlistEnabled && dropsAllowlistPriceNoid.trim() !== "") {
      const alTrim = dropsAllowlistPriceNoid.trim();
      allowlistPriceMicronoid =
        alTrim === "0" || alTrim === "0.0" ? "0" : parseNoidToMicronoid(alTrim);
    }

    const startAt = datetimeLocalUtcToIso(dropsStartAtLocal);
    const endAt = datetimeLocalUtcToIso(dropsEndAtLocal);
    const allowlistStartAt = dropsAllowlistEnabled
      ? datetimeLocalUtcToIso(dropsAllowlistStartAtLocal)
      : null;

    if (dropsStartAtLocal.trim() && !startAt) {
      throw new Error("Start Time (UTC) is not a valid date/time.");
    }
    if (dropsEndAtLocal.trim() && !endAt) {
      throw new Error("End Time (UTC) is not a valid date/time.");
    }
    if (dropsAllowlistEnabled && dropsAllowlistStartAtLocal.trim() && !allowlistStartAt) {
      throw new Error("Allowlist Start Time (UTC) is not a valid date/time.");
    }

    const optText = (val: string | number | null | undefined): string | null => {
      if (val === null || val === undefined) return null;
      const s = String(val).trim();
      return s === "" ? null : s;
    };

    const validated = validateDropConfig({
      mintPriceMicronoid,
      maxPerAddress: optText(dropsMaxPerAddress),
      maxPerTx: optText(dropsMaxPerTx),
      startAt,
      endAt,
      startHeight: optText(dropsStartHeight),
      endHeight: optText(dropsEndHeight),
      allowlistEnabled: dropsAllowlistEnabled,
      allowlistStartAt,
      allowlistPriceMicronoid,
      listingStrategy: dropsListingStrategy,
    });
    if (!validated.ok) {
      throw new Error(validated.error);
    }

    const allowlistParsed = parseAllowlistText(dropsAllowlistText);
    if (dropsAllowlistEnabled && allowlistParsed.invalidLines.length > 0) {
      const first = allowlistParsed.invalidLines[0]!;
      throw new Error(`Invalid allowlist line ${first.line}: ${first.error}`);
    }

    return {
      payloadBase: {
        ...validated.value,
        allowlist:
          dropsAllowlistEnabled && allowlistParsed.entries.length > 0
            ? allowlistParsed.entries
            : undefined,
      },
    };
  }

  async function publishDropToRegistry(params: {
    collectionId: string;
    creatorAddress: string;
    steps: QueueStep[];
    savedReceipts: SavedReceiptRecord[];
  }): Promise<void> {
    if (!assetPack || !collectionMetadataHash) return;
    dropsPublishState = "publishing";
    dropsPublishError = null;
    try {
      const { payloadBase } = buildValidatedDropPayloadInput();
      const createStep = params.steps.find((s) => s.kind === "create_collection");
      const createReceipt =
        (createStep?.txid
          ? params.savedReceipts.find((r) => r.txid === createStep.txid)
          : undefined) ?? params.savedReceipts[0];
      if (!createReceipt?.receiptHex) {
        throw new Error("Confirmed create_collection receipt is required to publish drop.");
      }

      const listedStepBySerial = new Map<number, QueueStep>();
      for (const s of params.steps) {
        if (s.kind === "list_nft" && s.status === "confirmed" && s.serials?.[0]) {
          listedStepBySerial.set(s.serials[0], s);
        }
      }

      const mintedCount = params.steps
        .filter((s) => s.kind === "mint_nfts" && s.status === "confirmed")
        .reduce((sum, s) => sum + (s.serials?.length ?? s.metadataHashes?.length ?? 0), 0);

      const editions: RegisterDropEditionInput[] = assetPack.editions.map((ed) => {
        const attrs: DropAttribute[] = Object.entries(ed.traitSelection ?? {}).map(
          ([trait_type, value]) => ({ trait_type, value }),
        );
        const listStep = listedStepBySerial.get(ed.edition);
        return {
          serial: ed.edition,
          name: ed.name,
          metadataHash: ed.metadataHash,
          imageHash: ed.imageHash,
          attributes: attrs,
          status: listStep ? "listed" : "unlisted",
          askMicronoid: listStep?.askMicronoid ?? null,
          listingExpiryHeight: listStep?.expiryHeight ?? null,
          listedTxid: listStep?.txid ?? null,
        };
      });

      const payload: RegisterDropPayload = {
        ...payloadBase,
        collectionId: params.collectionId,
        creatorAddress: params.creatorAddress,
        name: assetPack.summary.collection.name,
        description: assetPack.summary.collection.description ?? null,
        website: assetPack.summary.collection.website ?? null,
        coverImageHash:
          assetPack.collectionManifest?.image?.hash ??
          assetPack.editions[0]?.imageHash ??
          null,
        collectionMetadataHash,
        totalSupply: assetPack.editions.length,
        mintedCount: mintedCount || assetPack.editions.length,
        proofReceiptHex: createReceipt.receiptHex,
        published: true,
        editions,
      };

      const res = await registerDrop(payload);
      // Stores ONLY the server-issued creator management token — never wallet secrets!
      setCreatorToken(params.collectionId, res.creatorToken);
      dropsRegisteredId = res.drop.collectionId;
      dropsPublishState = "published";
    } catch (err: unknown) {
      dropsPublishState = "failed";
      dropsPublishError =
        err instanceof Error ? err.message : "Failed to register drop on /api/drops.";
    }
  }

  async function callPublishMedia(
    payload: Parameters<typeof publishMedia>[0],
  ): Promise<{
    status: number;
    ok: boolean;
    body?: Record<string, unknown> | string;
    deduplicated?: boolean;
    retryable?: boolean;
    error?: string;
  }> {
    try {
      const res = await publishMedia(payload);
      return {
        status: res.status,
        ok: res.ok,
        body: res.body ?? undefined,
        deduplicated: res.deduplicated,
      };
    } catch (err: unknown) {
      const status =
        typeof err === "object" && err !== null && "status" in err
          ? Number((err as { status: unknown }).status)
          : 0;
      const retryable =
        typeof err === "object" && err !== null && "retryable" in err
          ? Boolean((err as { retryable: unknown }).retryable)
          : true;
      return {
        status,
        ok: false,
        retryable,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async function executeQueue(resumeExisting: boolean): Promise<void> {
    if (!assetPack || !wallet) return;
    launchError = null;
    rpcErrorInfo = null;
    backupNotice = null;

    let stepsToRun: QueueStep[];
    try {
      if (resumeExisting && queueSteps.length > 0) {
        stepsToRun = queueSteps.map((s) => ({ ...s }));
      } else {
        const colMetaHash = collectionMetadataHash;
        if (!colMetaHash) {
          launchError = "Missing collection metadataHash. Re-generate your asset pack first.";
          return;
        }
        const listing = validateAndBuildListingOptions();
        if (dropsEnabled) {
          buildValidatedDropPayloadInput();
        }
        const clampedBatch = Math.max(
          1,
          Math.min(NFT_BATCH_LIMIT, Math.floor(Number(batchSize) || NFT_BATCH_LIMIT)),
        );
        batchSize = clampedBatch;

        activeSessionId = `session-${Date.now()}`;
        receipts = [];
        publishQueue = [];
        dropsPublishState = "idle";
        dropsPublishError = null;
        dropsRegisteredId = null;
        dropsCreatorAddress = wallet.address;
        stepsToRun = buildLaunchQueueSteps({
          collectionName: assetPack.summary.collection.name,
          collectionMetadataHash: colMetaHash,
          editionMetadataHashes: assetPack.editions.map((ed) => ed.metadataHash),
          totalSupply: assetPack.editions.length,
          batchSize: clampedBatch,
          collectionId: capturedCollectionId ?? undefined,
          listing,
          currentHeight: chainStatus?.height,
        });
        queueSteps = stepsToRun.map((s) => ({ ...s }));
      }
    } catch (err: unknown) {
      launchError = err instanceof Error ? err.message : "Invalid launch configuration.";
      return;
    }

    const auth = walletStore.getWalletAuthParams();
    if (!auth) {
      launchError = "Unlock your wallet first.";
      return;
    }
    isLaunching = true;
    try {
      const prover = await getProverClient();
      const result = await walletStore.withProving("Proving launch queue…", () =>
        runLaunchQueue({
          steps: stepsToRun,
          prover,
          wallet: auth,
          callRpcFn: (method, params) => callRpcOrThrow(method, params),
          publishFn: callPublishMedia,
          mediaAssetsByHash,
          initialReceipts: receipts,
          initialPublishQueue: publishQueue,
          initialCollectionId: capturedCollectionId ?? undefined,
          onPersistSession: async (state) => {
            await persistSnapshot(state);
          },
          onUpdate: (updated) => {
            queueSteps = updated.map((s) => ({ ...s }));
            const foundCol = updated.find((s) => s.collectionId)?.collectionId;
            if (foundCol) capturedCollectionId = foundCol;
          },
          onReceiptSaved: (nextReceipts) => {
            receipts = nextReceipts.map((r) => ({ ...r, metadataHashes: [...r.metadataHashes] }));
          },
          onPublishUpdate: (nextQueue) => {
            publishQueue = nextQueue.map((p) => ({ ...p }));
          },
          maxTipRetries: 3,
          pollIntervalMs: 1500,
          maxPollAttempts: 20,
          publishMaxRetries: 3,
          publishBaseDelayMs: 300,
        }),
      );

      queueSteps = result.steps.map((s) => ({ ...s }));
      receipts = result.receipts.map((r) => ({ ...r, metadataHashes: [...r.metadataHashes] }));
      publishQueue = result.publishQueue.map((p) => ({ ...p }));
      if (result.collectionId) {
        capturedCollectionId = result.collectionId;
      }

      if (result.ok && dropsEnabled && result.collectionId) {
        await publishDropToRegistry({
          collectionId: result.collectionId,
          creatorAddress: dropsCreatorAddress ?? wallet.address,
          steps: result.steps,
          savedReceipts: result.receipts,
        });
      }

      if (!result.ok) {
        const failed = result.steps.find((s) => s.id === result.failedStepId);
        launchError = failed?.error ?? "Launch queue paused with an error.";
        if (failed?.errorKind === "pylon_gateway" || failed?.errorKind === "tip_changed") {
          rpcErrorInfo = {
            kind: failed.errorKind,
            label:
              failed.errorKind === "pylon_gateway"
                ? `Pylon Gateway Error (${failed.lastErrorCode ?? "HTTP >= 400"})`
                : "Chain Tip Changed (-32041)",
            httpStatus: failed.errorKind === "pylon_gateway" ? 403 : 200,
            code: failed.lastErrorCode ?? null,
            message: failed.error ?? "RPC error during launch.",
          };
        }
      }
    } catch (err: unknown) {
      rpcErrorInfo = classifyErrorBanner(err);
      launchError = err instanceof Error ? err.message : "Launch execution failed.";
    } finally {
      wipeBytes(auth.secret);
      isLaunching = false;
    }
  }

  let launchModalConfirmLabel = $derived(
    launchModalResume ? "Prove & Resume" : "Prove & Launch",
  );

  let launchModalRows = $derived.by<ApprovalRow[]>(() => {
    if (!assetPack) return [];
    const rows: ApprovalRow[] = [
      {
        label: "Collection",
        value: assetPack.summary.collection.name,
      },
      {
        label: "Supply",
        value: `${assetPack.editions.length} edition${assetPack.editions.length === 1 ? "" : "s"}`,
        mono: true,
      },
    ];

    if (wallet) {
      rows.push({
        label: "Creator wallet",
        value: walletStore.shortAddress || shortHex(wallet.address, 8, 6),
        mono: true,
        title: wallet.address,
      });
    }

    if (walletStore.balanceLoading) {
      rows.push({
        label: "Spendable balance",
        value: "Loading…",
        mono: true,
      });
    } else if (walletStore.lastRefreshedAt !== null || walletStore.spendableBalanceMicronoid > 0n) {
      rows.push({
        label: "Spendable balance",
        value: `${walletStore.spendableBalanceFormatted} NOID`,
        mono: true,
      });
    }

    if (launchModalResume && capturedCollectionId) {
      rows.push({
        label: "Collection ID",
        value: shortHex(capturedCollectionId, 10, 6),
        mono: true,
        title: capturedCollectionId,
      });
    }

    rows.push({
      label: "Network fee",
      value: "Paid on-chain (calculated on prove)",
    });

    return rows;
  });

  function mapQueueStepState(status: QueueStep["status"]): "pending" | "active" | "done" | "error" {
    if (status === "confirmed") return "done";
    if (status === "failed") return "error";
    if (status === "pending") return "pending";
    return "active";
  }

  function formatQueueStepDetail(step: QueueStep): string {
    if (step.status === "confirmed") {
      const parts = ["Confirmed"];
      if (step.provingMs !== undefined) parts.push(`${Math.round(step.provingMs)} ms prove`);
      if (step.txid) parts.push(shortHex(step.txid, 8, 6));
      return parts.join(" · ");
    }
    if (step.status === "failed") {
      return step.error ? step.error : "Failed";
    }
    if (step.status === "retrying") {
      return `Retrying tip (${step.retries})`;
    }
    if (step.status === "preparing") return "Preparing…";
    if (step.status === "proving") return "Proving in browser…";
    if (step.status === "submitting") return "Broadcasting…";
    if (step.status === "confirming") return "Waiting for confirmation…";
    return "Pending";
  }

  let launchModalSteps = $derived.by<ApprovalStep[]>(() => {
    if (!assetPack) return [];
    const steps: ApprovalStep[] = [];
    const totalSupply = assetPack.editions.length;
    const useLiveSteps =
      queueSteps.length > 0 &&
      (launchModalResume || isLaunching || launchModalDone || launchModalError !== null);

    if (useLiveSteps) {
      for (const step of queueSteps) {
        steps.push({
          label: step.label,
          detail: formatQueueStepDetail(step),
          state: mapQueueStepState(step.status),
        });
      }
    } else {
      steps.push({
        label: `Create collection "${assetPack.summary.collection.name}"`,
        detail: `${totalSupply} max edition${totalSupply === 1 ? "" : "s"}`,
        state: "pending",
      });

      const clampedBatch = Math.max(
        1,
        Math.min(NFT_BATCH_LIMIT, Math.floor(Number(batchSize) || NFT_BATCH_LIMIT)),
      );
      if (totalSupply > 0) {
        const batchCount = Math.ceil(totalSupply / clampedBatch);
        if (batchCount <= 6) {
          let remaining = totalSupply;
          for (let i = 1; i <= batchCount; i++) {
            const count = Math.min(clampedBatch, remaining);
            remaining -= count;
            steps.push({
              label: `Mint batch ${i} (${count} NFT${count === 1 ? "" : "s"})`,
              detail: "mint_nfts",
              state: "pending",
            });
          }
        } else {
          steps.push({
            label: `Mint ${totalSupply} NFTs`,
            detail: `${batchCount} batches of up to ${clampedBatch}`,
            state: "pending",
          });
        }
      }

      if (listEnabled && !(dropsEnabled && dropsListingStrategy === "list_when_live")) {
        const listCount = listSelection === "all" ? totalSupply : Math.min(1, totalSupply);
        const priceSource = (dropsEnabled ? dropsPriceNoid : listPriceNoid).trim() || "—";
        const expiryOffset = Math.max(1, Math.floor(Number(listExpiryOffset) || 20_000));
        steps.push({
          label: `List ${listCount} NFT${listCount === 1 ? "" : "s"}`,
          detail: `${priceSource} NOID · expiry +${expiryOffset} blocks`,
          state: "pending",
        });
      }
    }

    const mediaTotal = totalSupply + (assetPack.collectionManifestBytes ? 1 : 0);
    if (useLiveSteps && publishQueue.length > 0) {
      const hasPublishing = publishQueue.some((p) => p.status === "publishing");
      const failedCount = publishQueue.filter((p) => p.status === "failed").length;
      const allPublished = publishQueue.every((p) => p.status === "published");
      steps.push({
        label: "Publish manifests & PNGs",
        detail:
          failedCount > 0
            ? `${publishedCount} / ${publishQueue.length} published · ${failedCount} failed`
            : `${publishedCount} / ${publishQueue.length} published`,
        state: hasPublishing ? "active" : failedCount > 0 ? "error" : allPublished ? "done" : "pending",
      });
    } else {
      steps.push({
        label: `Publish ${mediaTotal} manifest${mediaTotal === 1 ? "" : "s"} & PNG${mediaTotal === 1 ? "" : "s"}`,
        detail: "parano1d-media",
        state: "pending",
      });
    }

    if (dropsEnabled) {
      const priceLabel =
        dropsParsedPriceMicronoid !== null
          ? formatDropPriceLabel(dropsParsedPriceMicronoid)
          : dropsPriceNoid.trim() === "0" || dropsPriceNoid.trim() === "0.0"
            ? "Free (0 NOID)"
            : `${dropsPriceNoid.trim() || "—"} NOID`;
      const modeLabel =
        dropsListingStrategy === "list_now" ? "list_now" : "list_when_live";
      const planParts = [modeLabel, priceLabel];
      if (dropsAllowlistEnabled) planParts.push("allowlist");

      const dropState: ApprovalStep["state"] =
        useLiveSteps && dropsPublishState === "published"
          ? "done"
          : useLiveSteps && dropsPublishState === "publishing"
            ? "active"
            : useLiveSteps && dropsPublishState === "failed"
              ? "error"
              : "pending";
      const dropDetail =
        dropState === "done"
          ? "Published to Launchpad Drops"
          : dropState === "active"
            ? "Registering drop…"
            : dropState === "error"
              ? dropsPublishError ?? "Publish failed"
              : planParts.join(" · ");

      steps.push({
        label: "Publish to Launchpad Drops",
        detail: dropDetail,
        state: dropState,
      });
    }

    return steps;
  });

  let launchModalStatusText = $derived.by<string | null>(() => {
    if (!isLaunching) return null;
    if (dropsPublishState === "publishing") {
      return "Registering collection on Launchpad Drops…";
    }
    const active = queueSteps.find(
      (s) => s.status !== "pending" && s.status !== "confirmed" && s.status !== "failed",
    );
    if (active) {
      const verb =
        active.status === "preparing"
          ? "Preparing"
          : active.status === "proving"
            ? "Proving"
            : active.status === "submitting"
              ? "Broadcasting"
              : active.status === "confirming"
                ? "Confirming"
                : "Retrying";
      return `${verb}: ${active.label}…`;
    }
    const publishing = publishQueue.find((p) => p.status === "publishing");
    if (publishing) {
      return `Publishing media (${publishedCount} / ${publishQueue.length})…`;
    }
    return "Proving & launching collection…";
  });

  let launchModalProgressLines = $derived.by<string[]>(() => {
    if (!isLaunching && !launchModalError) return [];
    const lines: string[] = [];
    const confirmedSteps = queueSteps.filter((s) => s.status === "confirmed").length;
    if (queueSteps.length > 0) {
      lines.push(`On-chain steps confirmed: ${confirmedSteps} / ${queueSteps.length}`);
    }
    const active = queueSteps.find(
      (s) => s.status !== "pending" && s.status !== "confirmed" && s.status !== "failed",
    );
    if (active) {
      lines.push(
        `${active.label} (${active.status}${active.retries > 0 ? `, retry ×${active.retries}` : ""})`,
      );
    }
    if (capturedCollectionId) {
      lines.push(`Collection ID: ${shortHex(capturedCollectionId, 10, 6)}`);
    }
    if (publishQueue.length > 0) {
      lines.push(`Media published: ${publishedCount} / ${publishQueue.length}`);
    }
    if (dropsEnabled && dropsPublishState !== "idle") {
      lines.push(`Drops status: ${dropsPublishState}`);
    }
    return lines;
  });

  let launchModalDoneLines = $derived.by<string[]>(() => {
    if (!launchModalDone) return [];
    const lines: string[] = [];
    if (capturedCollectionId) {
      lines.push(`Collection ID: ${shortHex(capturedCollectionId, 12, 8)}`);
    }
    const confirmedCount = queueSteps.filter((s) => s.status === "confirmed").length;
    lines.push(`Confirmed transactions: ${confirmedCount}`);
    if (publishQueue.length > 0) {
      lines.push(`Media published: ${publishedCount} / ${publishQueue.length}`);
    }
    if (dropsEnabled) {
      if (dropsPublishState === "published") {
        lines.push("Drops: Published to Launchpad Drops");
      } else if (dropsPublishState === "failed") {
        lines.push("Drops: Publish failed — retry in the handoff card");
      } else {
        lines.push(`Drops: ${dropsPublishState}`);
      }
    }
    return lines;
  });

  function openLaunchModal(resume: boolean): void {
    if (!assetPack || !wallet || isLaunching) return;
    if (resume && !hasResumableSteps) return;
    launchModalResume = resume;
    launchModalDone = false;
    launchModalError = null;
    launchModalOpen = true;
  }

  function handleCancelLaunchModal(): void {
    if (isLaunching) return;
    launchModalOpen = false;
    launchModalDone = false;
    launchModalError = null;
  }

  async function handleConfirmLaunch(): Promise<void> {
    if (isLaunching) return;
    if (!assetPack || !wallet) {
      launchModalError = !wallet ? "Unlock your wallet first." : "Load an asset pack first.";
      return;
    }
    const shouldResume = launchModalResume || (launchModalError !== null && hasResumableSteps);
    launchModalError = null;
    launchModalDone = false;
    await executeQueue(shouldResume);
    if (launchError) {
      launchModalError = launchError;
      launchModalDone = false;
    } else if (launchComplete) {
      launchModalDone = true;
    }
  }

  async function handleRetryPendingPublishes(): Promise<void> {
    if (publishQueue.length === 0) return;
    isRetryingPublishes = true;
    persistenceError = null;
    try {
      const updated = await retryPendingPublishes({
        records: publishQueue,
        assetsByHash: mediaAssetsByHash,
        publishFn: callPublishMedia,
        onRecordUpdate: async (nextQueue) => {
          publishQueue = nextQueue.map((p) => ({ ...p }));
          await persistSnapshot({
            collectionId: capturedCollectionId ?? undefined,
            steps: queueSteps,
            receipts,
            publishQueue: nextQueue,
          });
        },
        maxRetries: 3,
        baseDelayMs: 300,
      });
      publishQueue = updated.map((p) => ({ ...p }));
    } finally {
      isRetryingPublishes = false;
    }
  }

  function formatPreviewCaption(item: MediaPublishRecord): { label: string; title: string } {
    if (item.kind === "collection") {
      return { label: "collection.png", title: "images/collection.png" };
    }
    const id = item.editionId ?? 0;
    const filename = id > 0 ? `${id}.png` : `${item.metadataHash.slice(0, 8)}.png`;
    return { label: filename, title: `images/${filename}` };
  }

  function shortHex(hex: string, head = 10, tail = 6): string {
    return hex.length > head + tail + 2 ? `${hex.slice(0, head)}…${hex.slice(-tail)}` : hex;
  }

  function stepStatusClass(status: QueueStep["status"]): string {
    if (status === "confirmed") return "pill pill-ok";
    if (status === "failed") return "pill pill-err";
    if (status === "retrying") return "pill pill-warn";
    if (status === "pending") return "pill";
    return "pill pill-accent";
  }

  function publishStatusClass(status: MediaPublishRecord["status"]): string {
    if (status === "published") return "pill pill-ok";
    if (status === "failed") return "pill pill-err";
    if (status === "publishing") return "pill pill-accent";
    return "pill";
  }

  async function copyValue(key: string, value: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(value);
      copiedKey = key;
      setTimeout(() => {
        if (copiedKey === key) copiedKey = null;
      }, 1400);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  }

  onMount(() => {
    void loadLatestLaunchSession()
      .then((found) => {
        if (found) {
          savedSessionAvailable = found;
          lastSavedAt = found.updatedAt || found.savedAt;
        }
      })
      .catch(() => {
        // IndexedDB may be disabled in strict private browsing.
      });
  });

  onDestroy(() => {
    // Shared wallet remains unlocked across stage switches; only Lock & Wipe clears it.
  });
</script>

<div class="launch-root">
  <!-- 1. Save-First Persistence (IndexedDB + Backup ZIP) -->
  <section class="launch-card" aria-label="Save-first local persistence">
    <div class="card-head">
      <div>
        <h2 class="card-title">1 · Save-First Local Recovery</h2>
        <p class="card-sub">
          Collection PNGs, canonical manifests, confirmed receipts, and media publish status are
          saved to browser IndexedDB <strong>before</strong> broadcasting — never storing wallet
          secrets.
        </p>
      </div>
      <div class="head-actions">
        <span
          class={lastSavedAt ? "pill pill-ok" : "pill"}
          data-testid="persistence-status"
        >
          {lastSavedAt
            ? `Saved locally (IndexedDB) · ${new Date(lastSavedAt).toLocaleTimeString()}`
            : "Not saved yet"}
        </span>
      </div>
    </div>

    <div class="summary-strip">
      <div class="summary-cell">
        <span class="cell-label">Images Saved</span>
        <span class="cell-val mono">{persistenceCounts.images}</span>
      </div>
      <div class="summary-cell">
        <span class="cell-label">Manifests Saved</span>
        <span class="cell-val mono">{persistenceCounts.manifests}</span>
      </div>
      <div class="summary-cell">
        <span class="cell-label">Verified Receipts</span>
        <span class="cell-val mono">{persistenceCounts.receipts}</span>
      </div>
      <div class="summary-cell">
        <span class="cell-label">Pending Publishes</span>
        <span class="cell-val mono">{persistenceCounts.pendingPublishes}</span>
      </div>
    </div>

    <div class="btn-row">
      {#if savedSessionAvailable}
        <button
          type="button"
          class="btn btn-primary btn-sm"
          data-testid="btn-resume-session"
          disabled={isLaunching || isRetryingPublishes}
          onclick={() => void handleResumeSavedSession()}
        >
          Resume Saved Session
        </button>
      {/if}

      <button
        type="button"
        class="btn btn-ghost btn-sm"
        data-testid="btn-download-backup"
        disabled={!assetPack}
        onclick={handleDownloadBackup}
      >
        Download Backup &amp; Receipts (.zip)
      </button>

      {#if savedSessionAvailable}
        <button
          type="button"
          class="btn btn-danger-ghost btn-sm"
          disabled={isLaunching || isRetryingPublishes}
          onclick={() => void handleClearSavedSession()}
        >
          Clear Saved Session
        </button>
      {/if}
    </div>

    {#if backupNotice}
      <p class="wallet-note">{backupNotice}</p>
    {/if}

    {#if persistenceError}
      <div class="inline-alert" role="alert">
        <p class="alert-body">{persistenceError}</p>
      </div>
    {/if}
  </section>

  <!-- 2. Asset Pack Readiness -->
  <section class="launch-card" aria-label="Asset pack summary">
    <div class="card-head">
      <div>
        <h2 class="card-title">2 · Asset Pack Readiness</h2>
        <p class="card-sub">
          Verified PNG images and canonical Parano1d v{PARANO1D_PROTOCOL_VERSION} manifests from
          Stage 2 (Generate). Published natively to <span class="mono">parano1d-media</span>.
        </p>
      </div>
      {#if assetPack}
        <span class="pill pill-ok mono">{assetPack.editions.length} editions ready</span>
      {:else}
        <span class="pill pill-warn">No asset pack loaded</span>
      {/if}
    </div>

    {#if !assetPack}
      <div class="empty-pack">
        <p class="empty-copy">
          Generate a collection or import an asset pack ZIP/folder in Stage 2, or resume a saved
          IndexedDB session above.
        </p>
        <button type="button" class="btn btn-primary" onclick={onGoToGenerate}>
          Go to 2 · Generate
        </button>
      </div>
    {:else}
      <div class="summary-strip">
        <div class="summary-cell">
          <span class="cell-label">Collection</span>
          <span class="cell-val">{assetPack.summary.collection.name}</span>
        </div>
        <div class="summary-cell">
          <span class="cell-label">Editions</span>
          <span class="cell-val mono">{assetPack.editions.length}</span>
        </div>
        <div class="summary-cell">
          <span class="cell-label">Resolution</span>
          <span class="cell-val mono">
            {assetPack.summary.collection.width} × {assetPack.summary.collection.height} px
          </span>
        </div>
        <div class="summary-cell">
          <span class="cell-label">Collection metadataHash</span>
          <span class="cell-val mono" title={collectionMetadataHash ?? ""}>
            {collectionMetadataHash ? shortHex(collectionMetadataHash, 10, 8) : "—"}
          </span>
        </div>
      </div>
    {/if}
  </section>

  <!-- 3 & 4. Wallet Unlock + Live Chain Status -->
  <div class="two-col">
    <section class="launch-card" aria-label="Non-custodial wallet unlock">
      <div class="card-head">
        <div>
          <h2 class="card-title">3 · Non-Custodial Wallet Unlock</h2>
          <p class="card-sub">Browser Web Worker only — zero server custody.</p>
        </div>
        {#if wallet}
          <span class="pill pill-ok">Unlocked</span>
        {:else}
          <span class="pill">Locked</span>
        {/if}
      </div>

      <div class="security-banner">
        Secrets stay strictly inside this browser's Web Worker memory — never sent to any server or
        saved to browser storage or IndexedDB.
      </div>

      <div class="wallet-form">
        <div class="wallet-row">
          <label class="field">
            <span>Key Mode</span>
            <select
              class="field-input"
              bind:value={walletMode}
              data-testid="launch-wallet-mode"
              disabled={walletBusy}
            >
              <option value="master">Master Secret (HD index)</option>
              <option value="spend">Direct Spend Secret</option>
            </select>
          </label>

          {#if walletMode === "master"}
            <label class="field">
              <span>Address Index</span>
              <input
                type="number"
                class="field-input mono"
                min="0"
                max="99999"
                step="1"
                bind:value={addressIndexInput}
                data-testid="launch-address-index"
                disabled={walletBusy}
              />
            </label>
          {/if}
        </div>

        <label class="field">
          <span>32-byte Secret Hex (64 hex chars, cleared on unlock)</span>
          <input
            type="password"
            class="field-input mono"
            autocomplete="off"
            spellcheck="false"
            placeholder="0x… or 64 hexadecimal characters"
            bind:value={rawSecretHex}
            data-testid="launch-secret-input"
            disabled={walletBusy}
          />
        </label>

        <div class="btn-row">
          <button
            type="button"
            class="btn btn-primary btn-sm"
            data-testid="launch-unlock-btn"
            disabled={walletBusy || !rawSecretHex.trim()}
            onclick={() => void handleUnlockWallet()}
          >
            {walletBusy ? "Deriving…" : "Unlock Wallet"}
          </button>

          <button
            type="button"
            class="btn btn-ghost btn-sm"
            data-testid="launch-generate-wallet-btn"
            disabled={walletBusy}
            onclick={() => void handleGenerateDisposableWallet()}
          >
            Generate Disposable
          </button>

          {#if wallet}
            <button
              type="button"
              class="btn btn-danger-ghost btn-sm"
              data-testid="launch-lock-btn"
              disabled={isLaunching || walletStore.isProving}
              onclick={handleLockAndWipe}
            >
              Lock &amp; Wipe
            </button>
          {/if}
        </div>
      </div>

      {#if walletError}
        <div class="inline-alert" role="alert">
          <p class="alert-body">{walletError}</p>
        </div>
      {/if}

      {#if walletNotice}
        <p class="wallet-note">{walletNotice}</p>
      {/if}

      {#if wallet}
        <div class="address-box">
          <span class="cell-label">Derived Parano1d Address ({wallet.mode})</span>
          <code class="address-val mono" data-testid="launch-derived-address">
            {wallet.address}
          </code>
        </div>
      {/if}
    </section>

    <section class="launch-card" aria-label="Live chain and protocol status">
      <div class="card-head">
        <div>
          <h2 class="card-title">4 · Live Chain Status</h2>
          <p class="card-sub">Query block height, protocol readiness, and batch limits.</p>
        </div>
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          data-testid="launch-refresh-chain"
          disabled={chainLoading}
          onclick={() => void handleRefreshChain()}
        >
          {chainLoading ? "Refreshing…" : "Refresh Chain"}
        </button>
      </div>

      {#if rpcErrorInfo}
        <div class="inline-alert" role="alert" data-testid="launch-rpc-error">
          <span class="alert-title">
            {rpcErrorInfo.label}
            {#if rpcErrorInfo.httpStatus > 0}
              <span class="mono"> · HTTP {rpcErrorInfo.httpStatus}</span>
            {/if}
            {#if rpcErrorInfo.code !== null}
              <span class="mono"> · code {rpcErrorInfo.code}</span>
            {/if}
          </span>
          <p class="alert-body">{rpcErrorInfo.message}</p>
        </div>
      {/if}

      <div class="chain-panel" data-testid="launch-chain-status">
        {#if !chainStatus}
          <p class="card-note">
            Click <strong>Refresh Chain</strong> to query block height, native protocol activation,
            and <span class="mono">nft_batch_limit</span> through the Pylon RPC proxy.
          </p>
        {:else}
          <dl class="kv-list">
            <div class="kv-row">
              <dt>Block height</dt>
              <dd class="mono">{chainStatus.height.toLocaleString("en-US")}</dd>
            </div>
            <div class="kv-row">
              <dt>Best hash</dt>
              <dd class="mono" title={chainStatus.bestHash}>{shortHex(chainStatus.bestHash, 10, 8)}</dd>
            </div>
            <div class="kv-row">
              <dt>Peers</dt>
              <dd class="mono">{chainStatus.peerCount ?? "—"}</dd>
            </div>
            <div class="kv-row">
              <dt>Native protocol</dt>
              <dd class={chainStatus.activeAtNextBlock && chainStatus.runtimeAvailable ? "ok-text" : "warn-text"}>
                {chainStatus.activeAtNextBlock && chainStatus.runtimeAvailable
                  ? "Active & ready"
                  : "Pending / unavailable"}
              </dd>
            </div>
            <div class="kv-row">
              <dt>nft_batch_limit</dt>
              <dd class="mono">{chainStatus.nftBatchLimit}</dd>
            </div>
          </dl>
        {/if}
      </div>
    </section>
  </div>

  <!-- 5. Resilient Launch Queue -->
  <section class="launch-card" aria-label="On-chain launch queue">
    <div class="card-head">
      <div>
        <h2 class="card-title">5 · On-Chain Launch Queue</h2>
        <p class="card-sub">
          Saves state first, proves intents in Web Worker, auto-retries <span class="mono">-32041</span>
          TipChanged, builds verified native receipts, and publishes straight to
          <span class="mono">parano1d-media</span>.
        </p>
      </div>
    </div>

    <div class="queue-controls">
      <label class="field">
        <span>Mint Batch Size (1–{NFT_BATCH_LIMIT})</span>
        <input
          type="number"
          class="field-input mono"
          min="1"
          max={NFT_BATCH_LIMIT}
          step="1"
          bind:value={batchSize}
          data-testid="launch-batch-size"
          disabled={isLaunching}
        />
      </label>

      <label class="checkbox-field">
        <input
          type="checkbox"
          bind:checked={listEnabled}
          data-testid="launch-list-enabled"
          disabled={isLaunching}
        />
        <span>Create initial listing after mint</span>
      </label>

      {#if listEnabled}
        <label class="field">
          <span>Listing Price (NOID)</span>
          <input
            type="text"
            class="field-input mono"
            bind:value={listPriceNoid}
            placeholder="1.0"
            data-testid="launch-list-price"
            disabled={isLaunching}
          />
        </label>

        <label class="field">
          <span>Expiry Offset (blocks)</span>
          <input
            type="number"
            class="field-input mono"
            min="10"
            step="100"
            bind:value={listExpiryOffset}
            disabled={isLaunching}
          />
        </label>

        <label class="field">
          <span>Editions to List</span>
          <select class="field-input" bind:value={listSelection} disabled={isLaunching}>
            <option value="first">First edition (#1)</option>
            <option value="all">All editions</option>
          </select>
        </label>
      {/if}
    </div>

    <!-- Optional Launchpad Drops Directory & Schedule Settings -->
    <div class="drops-config-box">
      <label class="checkbox-field drops-toggle-row">
        <input
          type="checkbox"
          bind:checked={dropsEnabled}
          data-testid="launch-drops-enabled"
          disabled={isLaunching}
        />
        <span>Publish to Launchpad Drops (non-custodial schedule, caps &amp; allowlist)</span>
      </label>

      {#if dropsEnabled}
        <div class="drops-grid">
          <div class="field">
            <span>Drop Price (NOID)</span>
            <div class="price-input-row">
              <input
                type="text"
                class="field-input mono"
                bind:value={dropsPriceNoid}
                placeholder="1.0"
                data-testid="launch-drops-price"
                disabled={isLaunching}
              />
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                data-testid="launch-drops-free-mint-btn"
                disabled={isLaunching}
                onclick={applyFreeMintPreset}
              >
                Free Mint (0.000001 min)
              </button>
            </div>
            <span class="field-hint">
              parano1d v2.1.0 rejects 0 NOID listings. Minimum ask is 0.000001 NOID (1 micronoid);
              buyers also pay <strong>+{formatNoidCompact(NFT_FEE_CREDIT_MICRONOID)} NOID</strong>
              fee credit to seller + tx fee.
            </span>
            {#if dropsCostPreview}
              <span class="field-hint mono" data-testid="launch-drops-cost-preview">
                {formatDropPriceLabel(dropsCostPreview.askMicronoid)} +
                {formatNoidCompact(dropsCostPreview.feeCreditMicronoid)} NOID fee credit =
                <strong>{formatNoidCompact(dropsCostPreview.grandTotalMicronoid)} NOID</strong> / NFT
              </span>
            {/if}
          </div>

          <label class="field">
            <span>Listing Strategy</span>
            <select
              class="field-input"
              bind:value={dropsListingStrategy}
              data-testid="launch-drops-listing-strategy"
              disabled={isLaunching}
            >
              <option value="list_now">List now (UI-gated until live)</option>
              <option value="list_when_live">List when live (strict; list later in Manager)</option>
            </select>
            <span class="field-hint">
              {dropsListingStrategy === "list_now"
                ? "Initial listings are created immediately after mint and gated in the Launchpad UI until start time."
                : "Editions stay unlisted after mint until you click List in Creator Manager at launch time."}
            </span>
          </label>

          <label class="field">
            <span>Start Time (UTC, optional)</span>
            <input
              type="datetime-local"
              class="field-input mono"
              bind:value={dropsStartAtLocal}
              data-testid="launch-drops-start-at"
              disabled={isLaunching}
            />
            <span class="field-hint">Blank = live immediately</span>
          </label>

          <label class="field">
            <span>End Time (UTC, optional)</span>
            <input
              type="datetime-local"
              class="field-input mono"
              bind:value={dropsEndAtLocal}
              data-testid="launch-drops-end-at"
              disabled={isLaunching}
            />
            <span class="field-hint">Blank = no scheduled end</span>
          </label>

          <label class="field">
            <span>Start Block Height (optional)</span>
            <input
              type="number"
              class="field-input mono"
              min="1"
              step="1"
              placeholder="e.g. 280500"
              bind:value={dropsStartHeight}
              data-testid="launch-drops-start-height"
              disabled={isLaunching}
            />
          </label>

          <label class="field">
            <span>End Block Height (optional)</span>
            <input
              type="number"
              class="field-input mono"
              min="1"
              step="1"
              placeholder="e.g. 290000"
              bind:value={dropsEndHeight}
              data-testid="launch-drops-end-height"
              disabled={isLaunching}
            />
          </label>

          <label class="field">
            <span>Max per Address (optional)</span>
            <input
              type="number"
              class="field-input mono"
              min="1"
              step="1"
              placeholder="Unlimited"
              bind:value={dropsMaxPerAddress}
              data-testid="launch-drops-max-per-address"
              disabled={isLaunching}
            />
            <span class="field-hint">Blank = unlimited (one wallet can collect all)</span>
          </label>

          <label class="field">
            <span>Max per Transaction (optional)</span>
            <input
              type="number"
              class="field-input mono"
              min="1"
              max={NFT_BATCH_LIMIT}
              step="1"
              placeholder={String(NFT_BATCH_LIMIT)}
              bind:value={dropsMaxPerTx}
              data-testid="launch-drops-max-per-tx"
              disabled={isLaunching}
            />
            <span class="field-hint">Blank = {NFT_BATCH_LIMIT} (protocol cap)</span>
          </label>
        </div>

        <div class="allowlist-box">
          <label class="checkbox-field drops-toggle-row">
            <input
              type="checkbox"
              bind:checked={dropsAllowlistEnabled}
              data-testid="launch-drops-allowlist-enabled"
              disabled={isLaunching}
            />
            <span>Enable Allowlist / Whitelist Phase</span>
          </label>

          {#if dropsAllowlistEnabled}
            <div class="drops-grid">
              <label class="field">
                <span>Allowlist Start Time (UTC)</span>
                <input
                  type="datetime-local"
                  class="field-input mono"
                  bind:value={dropsAllowlistStartAtLocal}
                  data-testid="launch-drops-allowlist-start-at"
                  disabled={isLaunching}
                />
              </label>

              <label class="field">
                <span>Allowlist Price (NOID, optional)</span>
                <input
                  type="text"
                  class="field-input mono"
                  placeholder="Same as drop price"
                  bind:value={dropsAllowlistPriceNoid}
                  data-testid="launch-drops-allowlist-price"
                  disabled={isLaunching}
                />
              </label>
            </div>

            <label class="field">
              <span>Allowlist Addresses (CSV or newline: o1... or o1...,maxAllocation)</span>
              <textarea
                rows="3"
                class="field-input mono"
                placeholder="o1exampleaddress1,2&#10;o1exampleaddress2"
                bind:value={dropsAllowlistText}
                data-testid="launch-drops-allowlist-text"
                disabled={isLaunching}
              ></textarea>
              <span class="field-hint">
                {dropsAllowlistPreview.entries.length} valid address{dropsAllowlistPreview.entries.length === 1 ? "" : "es"}
                {#if dropsAllowlistPreview.invalidLines.length > 0}
                  · <span class="err-inline">{dropsAllowlistPreview.invalidLines.length} invalid line(s)</span>
                {/if}
              </span>
            </label>
          {/if}
        </div>

        {#if showListNowWarning}
          <div class="warn-banner" role="status" data-testid="launch-list-now-warning">
            <strong class="warn-banner-title">
              Early-purchase warning: <span class="mono">list_now</span> publishes on-chain immediately
            </strong>
            <p class="warn-banner-body">
              <span class="mono">list_nft</span> publishes immediately to Parano1d's public L1
              orderbook, so collectors on Noidium or direct RPC can buy before the countdown ends or
              outside your allowlist. Use <span class="mono">list_when_live</span> to keep editions
              unlisted until launch time and prevent early sniping.
            </p>
          </div>
        {/if}

        <p class="field-hint enforcement-note" data-testid="launch-caps-note">
          Allowlist rules and per-address / per-tx caps are enforced by the Launchpad checkout flow.
          Once a <span class="mono">list_nft</span> listing is live on-chain, the L1 orderbook
          itself is permissionless.
        </p>
      {/if}
    </div>

    <div class="btn-row">
      <button
        type="button"
        class="btn btn-primary"
        data-testid="launch-start-btn"
        disabled={!assetPack || !wallet || isLaunching}
        onclick={() => openLaunchModal(false)}
      >
        {isLaunching ? "Launching…" : "Launch Collection"}
      </button>

      {#if hasResumableSteps}
        <button
          type="button"
          class="btn btn-ghost"
          data-testid="launch-resume-btn"
          disabled={!assetPack || !wallet || isLaunching}
          onclick={() => openLaunchModal(true)}
        >
          Resume Queue
        </button>
      {/if}
    </div>

    {#if launchError}
      <div class="inline-alert" role="alert">
        <span class="alert-title">Launch Queue Paused</span>
        <p class="alert-body">{launchError}</p>
      </div>
    {/if}

    <div class="queue-list" data-testid="launch-queue-list">
      {#if queueSteps.length === 0}
        <p class="card-note">
          Unlock your wallet and click <strong>Launch Collection</strong> to prepare, save, prove,
          and submit <span class="mono">create_collection</span>, batched
          <span class="mono">mint_nfts</span>, and optional <span class="mono">list_nft</span>
          intents.
        </p>
      {:else}
        {#each queueSteps as step (step.id)}
          <article
            class="step-row"
            data-testid="launch-step-item"
            data-step-kind={step.kind}
            data-step-status={step.status}
          >
            <div class="step-main">
              <div class="step-title-row">
                <span class="step-label">{step.label}</span>
                <span class={stepStatusClass(step.status)}>{step.status}</span>
                {#if step.retries > 0}
                  <span class="pill pill-warn mono">-32041 retry ×{step.retries}</span>
                {/if}
                {#if step.provingMs !== undefined}
                  <span class="pill mono">{Math.round(step.provingMs)} ms prove</span>
                {/if}
                {#if step.txid && receiptByTxid.get(step.txid)?.verified}
                  <span class="pill pill-ok mono">
                    verified · height #{receiptByTxid.get(step.txid)?.checkedHeight}
                  </span>
                {/if}
              </div>

              {#if step.txid}
                <div class="step-meta mono">
                  txid: <span title={step.txid}>{shortHex(step.txid, 14, 10)}</span>
                  {#if step.collectionId}
                    · collection:
                    <span title={step.collectionId}>{shortHex(step.collectionId, 10, 6)}</span>
                  {/if}
                </div>
              {/if}

              {#if step.error}
                <div class="step-error">{step.error}</div>
              {/if}
            </div>
          </article>
        {/each}
      {/if}
    </div>
  </section>

  <!-- 6. Native parano1d-media Publication Queue & Previews -->
  <section class="launch-card" aria-label="parano1d-media publication queue">
    <div class="card-head">
      <div>
        <h2 class="card-title">6 · Native <span class="mono">parano1d-media</span> Publishing</h2>
        <p class="card-sub">
          Publishes canonical manifests and PNGs authenticated by confirmed batch receipts. Safe to
          retry anytime without wallet secrets or re-minting.
        </p>
      </div>
      <div class="head-actions">
        {#if publishQueue.length > 0}
          <span class="pill mono">{publishedCount} / {publishQueue.length} published</span>
        {/if}
        {#if pendingOrFailedPublishCount > 0}
          <button
            type="button"
            class="btn btn-primary btn-sm"
            data-testid="btn-retry-publishes"
            disabled={isRetryingPublishes || isLaunching}
            onclick={() => void handleRetryPendingPublishes()}
          >
            {isRetryingPublishes ? "Retrying…" : `Retry Pending Publishes (${pendingOrFailedPublishCount})`}
          </button>
        {/if}
      </div>
    </div>

    {#if publishQueue.length === 0}
      <p class="card-note">
        Media publication items appear automatically after <span class="mono">create_collection</span>
        and each <span class="mono">mint_nfts</span> batch confirms and its receipt is verified.
      </p>
    {:else}
      <div class="pub-list" data-testid="media-publish-queue">
        {#each publishQueue as item (item.id)}
          <article
            class="pub-row"
            data-testid="media-publish-item"
            data-publish-status={item.status}
          >
            <div class="step-title-row">
              <span class="step-label">
                {item.kind === "collection"
                  ? "Collection Cover & Manifest"
                  : `Edition #${item.editionId ?? "?"}`}
              </span>
              <span class={publishStatusClass(item.status)}>{item.status}</span>
              {#if item.deduplicated}
                <span class="pill pill-accent mono">deduplicated</span>
              {/if}
              <span class="pill mono">attempts: {item.attempts}</span>
            </div>

            <div class="step-meta mono">
              meta: <span title={item.metadataHash}>{shortHex(item.metadataHash, 10, 8)}</span>
              · tx: <span title={item.txid}>{shortHex(item.txid, 10, 6)}</span>
              {#if item.status === "published"}
                ·
                <a
                  href={getMediaMetadataUrl(item.metadataHash)}
                  target="_blank"
                  rel="noopener noreferrer"
                  class="gateway-link"
                >
                  manifest.json ↗
                </a>
              {/if}
            </div>

            {#if item.lastError && item.status !== "published"}
              <div class="step-error">{item.lastError}</div>
            {/if}
          </article>
        {/each}
      </div>

      {#if publishedPreviewCards.length > 0}
        <div class="preview-strip">
          {#each publishedPreviewCards as { item, caption } (item.id)}
            <a
              class="preview-tile"
              href={getMediaMetadataUrl(item.metadataHash)}
              target="_blank"
              rel="noopener noreferrer"
              title={caption.title}
            >
              <img
                src={getMediaImageUrl(item.imageHash!)}
                alt={`Published ${caption.label}`}
                data-testid="published-preview-img"
                loading="lazy"
              />
              <span class="preview-path mono" title={caption.title}>{caption.label}</span>
            </a>
          {/each}
        </div>
      {/if}
    {/if}
  </section>

  <!-- 7. Post-Launch Noidium Handoff -->
  {#if launchComplete}
    <section class="handoff-card" data-testid="launch-handoff" aria-label="Post-launch handoff">
      <div class="handoff-head">
        <div>
          <span class="pill pill-ok">Collection Launched</span>
          <h2 class="handoff-title">Ready on Parano1d v{PARANO1D_PROTOCOL_VERSION}</h2>
          <p class="handoff-sub">
            Inspect holdings, verify receipts, and trade editions directly on Noidium.
          </p>
        </div>
        <div class="head-actions">
          <button
            type="button"
            class="btn btn-ghost"
            disabled={!assetPack}
            onclick={handleDownloadBackup}
          >
            Download Backup &amp; Receipts (.zip)
          </button>
          <a
            href={NOIDIUM_NFTS_URL}
            target="_blank"
            rel="noopener noreferrer"
            class="btn btn-primary"
            data-testid="launch-noidium-link"
          >
            Trade on Noidium ↗
          </a>
        </div>
      </div>

      <div class="summary-strip">
        <div class="summary-cell summary-wide">
          <span class="cell-label">Collection ID</span>
          <div class="copy-inline">
            <code class="cell-val mono" data-testid="launch-collection-id">
              {capturedCollectionId ?? "Confirmed"}
            </code>
            {#if capturedCollectionId}
              <button
                type="button"
                class="btn btn-ghost btn-xs"
                onclick={() => void copyValue("collectionId", capturedCollectionId!)}
              >
                {copiedKey === "collectionId" ? "Copied" : "Copy"}
              </button>
            {/if}
          </div>
        </div>
        <div class="summary-cell">
          <span class="cell-label">Verified Receipts</span>
          <span class="cell-val mono">{receipts.length}</span>
        </div>
        <div class="summary-cell">
          <span class="cell-label">Published Media</span>
          <span class="cell-val mono">{publishedCount} / {publishQueue.length}</span>
        </div>
      </div>

      {#if dropsEnabled || dropsPublishState !== "idle"}
        <div class="drops-status-box" data-testid="launch-drops-status">
          {#if dropsPublishState === "publishing"}
            <span class="pill pill-accent">Publishing to Launchpad Drops…</span>
          {:else if dropsPublishState === "published" && dropsRegisteredId}
            <span class="pill pill-ok">Published to Launchpad Drops</span>
            <a
              href={formatLaunchpadHash({ stage: "drops", collectionId: dropsRegisteredId })}
              class="btn btn-primary btn-sm"
              data-testid="launch-view-drop-link"
            >
              View Drop &amp; Manage ↗
            </a>
          {:else if dropsPublishState === "failed"}
            <span class="pill pill-err">Drops publish failed</span>
            <span class="field-hint err-inline">{dropsPublishError}</span>
            {#if capturedCollectionId}
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                data-testid="launch-drops-retry-btn"
                onclick={() =>
                  void publishDropToRegistry({
                    collectionId: capturedCollectionId!,
                    creatorAddress: dropsCreatorAddress ?? wallet?.address ?? "",
                    steps: queueSteps,
                    savedReceipts: receipts,
                  })}
              >
                Retry Drops Publish
              </button>
            {/if}
          {/if}
        </div>
      {/if}

      {#if confirmedTxids.length > 0}
        <div class="txid-list">
          {#each confirmedTxids as item, i (`${item.txid}-${i}`)}
            <div class="txid-row">
              <span class="txid-label">{item.label}</span>
              <code class="txid-val mono">{item.txid}</code>
            </div>
          {/each}
        </div>
      {/if}
    </section>
  {/if}

  <TxApprovalModal
    open={launchModalOpen}
    badge="Review Launch"
    title="Confirm Collection Launch"
    rows={launchModalRows}
    steps={launchModalSteps}
    note="Your wallet secret stays in browser memory. Keep this tab open until proving and publishing finish."
    confirmLabel={launchModalConfirmLabel}
    busy={isLaunching}
    statusText={launchModalStatusText}
    progressLines={launchModalProgressLines}
    error={launchModalError}
    errorActionLabel="Retry"
    done={launchModalDone}
    doneTitle="Collection launched!"
    doneLines={launchModalDoneLines}
    testId="launch-approval-modal"
    confirmTestId="launch-approve-confirm-btn"
    cancelTestId="launch-approve-cancel-btn"
    onConfirm={handleConfirmLaunch}
    onCancel={handleCancelLaunchModal}
  />
</div>

<style>
  .launch-root {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    min-width: 0;
    max-width: 100%;
    font-family: var(--font-sans, "Plus Jakarta Sans", "Nunito", ui-rounded, system-ui, sans-serif);
    color: #18181b;
  }

  .mono {
    font-family: var(--font-mono, "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace);
  }

  /* Local button & pill styling matching Sunny Pixel Studio */
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.4rem;
    min-height: 2.35rem;
    padding: 0 1rem;
    border-radius: 10px;
    border: 2px solid #18181b;
    font-family: var(--font-sans, "Plus Jakarta Sans", "Nunito", ui-rounded, system-ui, sans-serif);
    font-size: 0.86rem;
    font-weight: 700;
    line-height: 1;
    cursor: pointer;
    text-decoration: none;
    white-space: nowrap;
    transition: transform 110ms ease, box-shadow 110ms ease, background-color 110ms ease;
    box-shadow: 3px 3px 0 #18181b;
  }

  .btn:hover:not(:disabled) {
    transform: translate(-1px, -1px);
    box-shadow: 4px 4px 0 #18181b;
  }

  .btn:active:not(:disabled) {
    transform: translate(2px, 2px);
    box-shadow: 1px 1px 0 #18181b;
  }

  .btn:focus-visible {
    outline: 3px solid #0284c7;
    outline-offset: 2px;
  }

  .btn:disabled {
    opacity: 0.52;
    cursor: not-allowed;
    box-shadow: none;
    transform: none;
  }

  .btn-primary {
    background: #ff5a5f;
    color: #ffffff;
  }

  .btn-primary:hover:not(:disabled) {
    background: #e6484d;
    color: #ffffff;
  }

  .btn-ghost {
    background: #ffffff;
    color: #18181b;
  }

  .btn-ghost:hover:not(:disabled) {
    background: #fff8e7;
    color: #18181b;
  }

  .btn-xs {
    min-height: 1.65rem;
    padding: 0 0.52rem;
    font-size: 0.72rem;
    box-shadow: 2px 2px 0 #18181b;
    flex: none;
  }

  .btn-sm {
    min-height: 2rem;
    padding: 0 0.74rem;
    font-size: 0.8rem;
    box-shadow: 2px 2px 0 #18181b;
  }

  .btn-sm:hover:not(:disabled),
  .btn-xs:hover:not(:disabled) {
    box-shadow: 3px 3px 0 #18181b;
  }

  .btn-danger-ghost {
    background: #ffffff;
    border-color: #dc2626;
    color: #991b1b;
    box-shadow: 2px 2px 0 #991b1b;
  }

  .btn-danger-ghost:hover:not(:disabled) {
    background: #fee2e2;
    border-color: #991b1b;
    color: #7f1d1d;
  }

  .pill {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    padding: 0.22rem 0.58rem;
    border-radius: 999px;
    border: 2px solid #18181b;
    background: #fff8e7;
    color: #18181b;
    font-size: 0.72rem;
    font-weight: 700;
    line-height: 1.2;
    white-space: nowrap;
  }

  .pill-ok {
    background: #dcfce7;
    color: #14532d;
    border-color: #15803d;
  }

  .pill-warn {
    background: #facc15;
    color: #18181b;
    border-color: #18181b;
  }

  .pill-err {
    background: #fee2e2;
    color: #991b1b;
    border-color: #dc2626;
  }

  .pill-accent {
    background: #b026ff;
    color: #ffffff;
    border-color: #18181b;
  }

  .launch-card {
    background: #ffffff;
    border: 2px solid #18181b;
    border-radius: 16px;
    padding: 1.15rem 1.2rem;
    box-shadow: 3px 3px 0 #18181b;
    display: flex;
    flex-direction: column;
    gap: 0.88rem;
    min-width: 0;
  }

  .card-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 0.75rem;
    flex-wrap: wrap;
    min-width: 0;
  }

  .head-actions {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
  }

  .card-title {
    margin: 0;
    font-size: 1.05rem;
    font-weight: 800;
    letter-spacing: -0.02em;
    color: #18181b;
  }

  .card-sub,
  .card-note,
  .empty-copy {
    margin: 0.18rem 0 0;
    font-size: 0.83rem;
    color: #52525b;
    line-height: 1.48;
  }

  .empty-pack {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    flex-wrap: wrap;
    padding: 0.9rem 1rem;
    border-radius: 12px;
    background: #fff8e7;
    border: 2px dashed #18181b;
  }

  .summary-strip {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 0.65rem;
    min-width: 0;
  }

  .summary-cell {
    background: #fffdf7;
    border: 2px solid #18181b;
    border-radius: 12px;
    padding: 0.68rem 0.82rem;
    display: flex;
    flex-direction: column;
    gap: 0.22rem;
    min-width: 0;
  }

  .summary-wide {
    grid-column: span 2;
  }

  .copy-inline {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    min-width: 0;
    flex-wrap: wrap;
  }

  .cell-label {
    font-size: 0.7rem;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: #52525b;
  }

  .cell-val {
    font-size: 0.88rem;
    font-weight: 700;
    color: #18181b;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .gateway-link {
    font-size: 0.76rem;
    font-weight: 700;
    color: #0369a1;
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  .gateway-link:hover {
    color: #0284c7;
  }

  .preview-strip {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 112px), 1fr));
    gap: 0.65rem;
  }

  .preview-tile {
    display: flex;
    flex-direction: column;
    border-radius: 10px;
    border: 2px solid #18181b;
    background: #fffdf7;
    box-shadow: 2px 2px 0 #18181b;
    overflow: hidden;
    text-decoration: none;
    transition: transform 110ms ease, box-shadow 110ms ease;
  }

  .preview-tile:hover {
    transform: translate(-1px, -1px);
    box-shadow: 3px 3px 0 #18181b;
  }

  .preview-tile img {
    width: 100%;
    aspect-ratio: 1 / 1;
    object-fit: cover;
    display: block;
    background: #fff8e7;
    border-bottom: 2px solid #18181b;
  }

  .preview-path {
    padding: 0.28rem 0.42rem;
    font-size: 0.69rem;
    font-weight: 700;
    color: #18181b;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .two-col {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 1rem;
    min-width: 0;
  }

  .security-banner {
    padding: 0.62rem 0.82rem;
    border-radius: 10px;
    background: #e0f2fe;
    border: 2px solid #0284c7;
    font-size: 0.81rem;
    font-weight: 600;
    color: #0c4a6e;
    line-height: 1.45;
  }

  .warn-banner {
    padding: 0.68rem 0.85rem;
    border-radius: 10px;
    background: #fef9c3;
    border: 2px solid #ca8a04;
    display: flex;
    flex-direction: column;
    gap: 0.24rem;
  }

  .warn-banner-title {
    font-size: 0.82rem;
    font-weight: 800;
    color: #713f12;
    line-height: 1.35;
  }

  .warn-banner-body {
    margin: 0;
    font-size: 0.79rem;
    font-weight: 500;
    color: #18181b;
    line-height: 1.45;
  }

  .enforcement-note {
    margin: 0;
  }

  .wallet-form {
    display: flex;
    flex-direction: column;
    gap: 0.7rem;
    min-width: 0;
  }

  .wallet-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 128px;
    gap: 0.65rem;
    min-width: 0;
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: 0.28rem;
    font-size: 0.8rem;
    font-weight: 700;
    color: #18181b;
    min-width: 0;
  }

  .field-input {
    width: 100%;
    min-width: 0;
    min-height: 2.28rem;
    padding: 0.38rem 0.66rem;
    border-radius: 10px;
    border: 2px solid #18181b;
    background: #fffdf7;
    color: #18181b;
    font-family: var(--font-sans, "Plus Jakarta Sans", "Nunito", ui-rounded, system-ui, sans-serif);
    font-size: 0.85rem;
    font-weight: 600;
    transition: border-color 110ms ease, box-shadow 110ms ease;
  }

  .field-input.mono {
    font-family: var(--font-mono, "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace);
  }

  .field-input::placeholder {
    color: #71717a;
    font-weight: 500;
  }

  .field-input:focus {
    outline: none;
    border-color: #0284c7;
    box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.35);
    background: #ffffff;
  }

  .checkbox-field {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.84rem;
    font-weight: 700;
    color: #18181b;
    cursor: pointer;
    padding-top: 1.15rem;
  }

  .checkbox-field input[type="checkbox"] {
    width: 1rem;
    height: 1rem;
    accent-color: #ff5a5f;
    flex: none;
  }

  .btn-row {
    display: flex;
    align-items: center;
    gap: 0.55rem;
    flex-wrap: wrap;
  }

  .wallet-note {
    margin: 0;
    font-size: 0.8rem;
    font-weight: 600;
    color: #52525b;
  }

  .address-box {
    background: #dcfce7;
    border: 2px solid #15803d;
    border-radius: 10px;
    padding: 0.68rem 0.82rem;
    display: flex;
    flex-direction: column;
    gap: 0.22rem;
  }

  .address-val {
    font-size: 0.8rem;
    font-weight: 700;
    color: #14532d;
    word-break: break-all;
  }

  .inline-alert {
    padding: 0.68rem 0.85rem;
    border-radius: 10px;
    background: #fee2e2;
    border: 2px solid #dc2626;
  }

  .alert-title {
    display: block;
    font-size: 0.83rem;
    font-weight: 800;
    color: #7f1d1d;
    margin-bottom: 0.16rem;
  }

  .alert-body {
    margin: 0;
    font-size: 0.81rem;
    font-weight: 600;
    color: #991b1b;
    word-break: break-word;
  }

  .chain-panel {
    background: #fffdf7;
    border: 2px solid #18181b;
    border-radius: 12px;
    padding: 0.88rem;
    flex: 1;
    min-width: 0;
  }

  .kv-list {
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 0.48rem;
  }

  .kv-row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 1rem;
    padding-bottom: 0.44rem;
    border-bottom: 1.5px solid #e4e4e7;
    font-size: 0.83rem;
  }

  .kv-row:last-child {
    border-bottom: 0;
    padding-bottom: 0;
  }

  .kv-row dt {
    color: #52525b;
    font-weight: 600;
    flex: none;
  }

  .kv-row dd {
    margin: 0;
    color: #18181b;
    font-weight: 700;
    text-align: right;
    word-break: break-all;
  }

  .ok-text {
    color: #15803d;
    font-weight: 800;
  }

  .warn-text {
    color: #a16207;
    font-weight: 800;
  }

  .queue-controls {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 180px), 1fr));
    gap: 0.75rem;
    align-items: start;
  }

  .queue-list,
  .pub-list {
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
  }

  .step-row,
  .pub-row {
    background: #fffdf7;
    border: 2px solid #18181b;
    border-radius: 12px;
    padding: 0.78rem 0.92rem;
    min-width: 0;
  }

  .step-main,
  .pub-row {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    min-width: 0;
  }

  .step-title-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
    min-width: 0;
  }

  .step-label {
    font-size: 0.9rem;
    font-weight: 800;
    color: #18181b;
    margin-right: auto;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .step-meta {
    font-size: 0.75rem;
    font-weight: 600;
    color: #52525b;
    word-break: break-all;
  }

  .step-error {
    font-size: 0.8rem;
    font-weight: 600;
    color: #991b1b;
  }

  .handoff-card {
    background: #fff8e7;
    border: 2px solid #18181b;
    border-radius: 16px;
    padding: 1.25rem;
    box-shadow: 4px 4px 0 #18181b;
    display: flex;
    flex-direction: column;
    gap: 0.95rem;
    min-width: 0;
  }

  .handoff-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 1rem;
    flex-wrap: wrap;
  }

  .handoff-title {
    margin: 0.45rem 0 0.2rem;
    font-size: 1.24rem;
    font-weight: 800;
    color: #18181b;
  }

  .handoff-sub {
    margin: 0;
    font-size: 0.87rem;
    color: #52525b;
  }

  .txid-list {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
  }

  .txid-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    flex-wrap: wrap;
    padding: 0.46rem 0.72rem;
    border-radius: 10px;
    background: #ffffff;
    border: 2px solid #18181b;
    font-size: 0.79rem;
  }

  .txid-label {
    color: #52525b;
    font-weight: 700;
  }

  .txid-val {
    color: #0369a1;
    font-weight: 700;
    word-break: break-all;
  }

  .drops-config-box {
    border: 2px solid #18181b;
    border-radius: 12px;
    background: #fff8e7;
    padding: 0.84rem 0.95rem;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    min-width: 0;
  }

  .drops-toggle-row {
    padding-top: 0;
  }

  .drops-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.68rem 0.85rem;
    min-width: 0;
  }

  .price-input-row {
    display: flex;
    gap: 0.45rem;
    align-items: center;
    flex-wrap: wrap;
    min-width: 0;
  }

  .price-input-row .field-input {
    flex: 1 1 120px;
    min-width: 0;
  }

  .field-hint {
    font-size: 0.74rem;
    font-weight: 500;
    color: #52525b;
    line-height: 1.4;
  }

  .err-inline {
    color: #991b1b;
    font-weight: 700;
  }

  .allowlist-box {
    border-top: 2px solid #e4e4e7;
    padding-top: 0.68rem;
    display: flex;
    flex-direction: column;
    gap: 0.58rem;
  }

  .drops-status-box {
    display: flex;
    align-items: center;
    gap: 0.65rem;
    flex-wrap: wrap;
    padding: 0.65rem 0.82rem;
    border-radius: 10px;
    background: #ffffff;
    border: 2px solid #18181b;
  }

  @media (max-width: 900px) {
    .two-col,
    .drops-grid {
      grid-template-columns: 1fr;
    }

    .summary-strip {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }

    .summary-wide {
      grid-column: span 2;
    }

    .wallet-row {
      grid-template-columns: 1fr;
    }

    .checkbox-field {
      padding-top: 0;
    }
  }

  @media (max-width: 640px) {
    .launch-card,
    .handoff-card {
      padding: 0.95rem;
    }

    .summary-strip {
      grid-template-columns: 1fr;
    }

    .summary-wide {
      grid-column: auto;
    }

    .step-label {
      margin-right: 0;
      flex: 1 1 100%;
    }
  }
</style>
