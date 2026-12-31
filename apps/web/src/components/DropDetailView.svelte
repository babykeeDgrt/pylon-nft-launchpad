<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import {
    deriveDropPhase,
    ESTIMATED_BLOCK_TIME_SECONDS,
    formatLaunchpadHash,
    formatNoidCompact,
    NFT_BATCH_LIMIT,
    NOIDIUM_NFTS_URL,
    parseAllowlistText,
    validateDropConfig,
    validateDropMetadata,
    type DropBuyerEligibility,
    type DropDetailResponse,
    type DropEditionRecord,
    type DropEditionStatus,
    type DropListingStrategy,
    type DropPhase,
    type ReserveEditionsResponse,
    type TxInfo,
  } from "@pylon-launchpad/shared";
  import type { NativeClientPlan } from "parano1d-prover-wasm";
  import {
    callRpcOrThrow,
    confirmDropListingChange,
    confirmDropPurchase,
    DropsApiError,
    getDropAllowlist,
    getDropDetail,
    getMediaImageUrl,
    releaseDropReservation,
    reserveDropEditions,
    syncDrop,
    updateDrop,
    updateDropAllowlist,
  } from "../lib/api";
  import {
    clampBuyQuantity,
    computeClockOffsetMs,
    computeDropProgressPct,
    datetimeLocalUtcToIso,
    extractPositiveChainHeight,
    formatDropPriceLabel,
    formatDropPriceShort,
    formatShortAddress,
    getAdjustedNowMs,
    getCreatorToken,
    getDropCostSummary,
    getDropCountdownInfo,
    getDropEffectivePriceMicronoid,
    isCreatorWalletMatch,
    isFreeMintPrice,
    isoToDatetimeLocalValue,
    removeCreatorToken,
    selectBatchWaveEditions,
    setCreatorToken,
    type WaveSelectionMode,
  } from "../lib/drops";
  import {
    canonicalNativeRequest,
    constructAndVerifyReceipt,
    hexToBytes,
    parseNoidToMicronoid,
    RpcClientError,
    toProverOperationPlan,
    validateAddressIndexInput,
    wipeBytes,
    type WalletMode,
  } from "../lib/launch";
  import { getProverClient } from "../lib/prover";
  import { walletStore } from "../lib/wallet";
  import TxApprovalModal, {
    type TxApprovalRow,
    type TxApprovalStep,
  } from "./TxApprovalModal.svelte";

  interface Props {
    collectionId: string;
    onBack: () => void;
    active?: boolean;
  }

  let { collectionId, onBack, active = true }: Props = $props();

  const NOIDNT21_HEX_PREFIX = "4e4f49444e543231";
  const NOIDTO21_HEX_PREFIX = "4e4f4944544f3231";

  class PostBroadcastIntentError extends Error {
    readonly txid: string;
    constructor(message: string, txid: string) {
      super(message);
      this.name = "PostBroadcastIntentError";
      this.txid = txid;
    }
  }

  let detail = $state<DropDetailResponse | null>(null);
  let loading = $state(true);
  let syncing = $state(false);
  let errorMessage = $state<string | null>(null);
  let statusBanner = $state<{ tone: "ok" | "warn" | "err"; text: string } | null>(null);

  let clockOffsetMs = $state(0);
  let tickNowMs = $state(Date.now());
  let tickTimer: ReturnType<typeof setInterval> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  // Filters
  let statusFilter = $state<"all" | DropEditionStatus>("all");
  let selectedTraits = $state<Record<string, string>>({});
  let editionSort = $state<"serial" | "rarity" | "price">("serial");

  // Eligibility checker
  let eligibilityAddress = $state("");
  let eligibilityLoading = $state(false);
  let eligibility = $state<DropBuyerEligibility | null>(null);

  // Shared non-custodial in-memory wallet (buyer OR creator signing)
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

  // Buyer checkout state
  let buyPanelEl: HTMLElement | null = $state(null);
  let selectedSerials = $state<number[]>([]);
  let buyQuantityInput = $state(1);
  let isBuying = $state(false);
  let buyProgress = $state<string[]>([]);
  let buyError = $state<string | null>(null);
  let activeReservation = $state<ReserveEditionsResponse | null>(null);

  // Explicit buy approval modal state
  let buyModalOpen = $state(false);
  let buyModalDone = $state(false);
  let buyModalStatus = $state<string | null>(null);
  let buyDoneTitle = $state("Purchase confirmed!");
  let buyDoneLines = $state<string[]>([]);
  let buyActiveStep = $state<"idle" | "reserve" | "edition" | "done" | "error">("idle");
  let buyFailedStage = $state<"reserve" | "edition" | null>(null);
  let buyCurrentSerial = $state<number | null>(null);
  let buyPlannedSerials = $state<number[]>([]);
  let buyConfirmedSerials = $state<number[]>([]);
  let buySnapshotRows = $state<TxApprovalRow[] | null>(null);
  let buySnapshotCount = $state<number | null>(null);

  // Creator Manager state
  let creatorTokenInput = $state("");
  let creatorToken = $state<string | null>(null);
  let creatorTokenBusy = $state(false);
  let creatorTokenError = $state<string | null>(null);
  let managerOpen = $state(false);
  let managerSaving = $state(false);
  let editName = $state("");
  let editDescription = $state("");
  let editWebsite = $state("");
  let editStartAt = $state("");
  let editEndAt = $state("");
  let editStartHeight = $state<string | number | null>("");
  let editEndHeight = $state<string | number | null>("");
  let editPriceNoid = $state("");
  let editMaxPerAddress = $state<string | number | null>("");
  let editMaxPerTx = $state<string | number | null>("");
  let editAllowlistEnabled = $state(false);
  let editAllowlistStartAt = $state("");
  let editAllowlistPriceNoid = $state("");
  let editListingStrategy = $state<DropListingStrategy>("list_now");
  let editPublished = $state(true);

  let allowlistText = $state("");
  let allowlistMode = $state<"replace" | "merge">("replace");
  let allowlistLoading = $state(false);
  let listExpiryOffset = $state(20_000);
  let creatorActionBusy = $state<number | null>(null);

  // Batch Wave Listing state
  interface WaveExecutionSnapshot {
    collectionName: string;
    creatorAddress: string;
    serials: number[];
    rangeLabel: string;
    askMicronoid: string;
    expiryOffset: number;
    estimatedDuration: string;
  }

  let waveMode = $state<WaveSelectionMode>("count");
  let waveCount = $state("10");
  let waveStartSerial = $state("");
  let waveEndSerial = $state("");
  let waveIncludeCancelled = $state(false);
  let wavePriceNoid = $state("");
  let wavePriceInitializedFor = $state<string | null>(null);
  let waveActionError = $state<string | null>(null);

  let waveModalOpen = $state(false);
  let waveModalDone = $state(false);
  let waveModalStatus = $state<string | null>(null);
  let waveDoneTitle = $state("Wave listing confirmed!");
  let waveDoneLines = $state<string[]>([]);
  let waveProgress = $state<string[]>([]);
  let waveError = $state<string | null>(null);
  let waveFailedPostConfirm = $state(false);
  let waveFailedSerial = $state<number | null>(null);
  let waveActiveStage = $state<"idle" | "height" | "listing" | "done" | "stopped" | "error">("idle");
  let waveCurrentSerial = $state<number | null>(null);
  let waveConfirmedSerials = $state<number[]>([]);
  let waveResolvedExpiryHeight = $state<number | null>(null);
  let waveSnapshot = $state<WaveExecutionSnapshot | null>(null);
  let isWaveRunning = $state(false);
  let waveStopRequested = $state(false);

  let copiedShare = $state(false);
  let destroyed = false;
  let lastObservedPhase: DropPhase | null = null;

  let drop = $derived(detail?.drop ?? null);
  let adjustedNowMs = $derived(getAdjustedNowMs(clockOffsetMs, tickNowMs));
  let livePhase = $derived<DropPhase>(
    drop ? deriveDropPhase(drop, adjustedNowMs, detail?.currentHeight ?? null) : "upcoming",
  );
  let effectiveDrop = $derived(drop ? { ...drop, phase: livePhase } : null);
  let countdown = $derived(
    effectiveDrop
      ? getDropCountdownInfo(effectiveDrop, adjustedNowMs, detail?.currentHeight ?? null)
      : null,
  );
  let effectivePriceMicronoid = $derived(
    effectiveDrop ? getDropEffectivePriceMicronoid(effectiveDrop) : "1",
  );
  let isFreeMint = $derived(isFreeMintPrice(effectivePriceMicronoid));
  let listedEditions = $derived(
    (detail?.editions ?? []).filter((e) => e.status === "listed" && !isEditionReservedByOther(e)),
  );
  let maxBuyClamp = $derived(
    clampBuyQuantity({
      requested: buyQuantityInput,
      availableListed: listedEditions.length,
      maxPerTx: drop?.maxPerTx ?? NFT_BATCH_LIMIT,
      remainingAllowance: eligibility?.remainingAllowance ?? drop?.maxPerAddress ?? null,
    }),
  );
  let selectionOverLimit = $derived(
    selectedSerials.length > 0 && selectedSerials.length > maxBuyClamp.maxAllowed,
  );
  let checkoutQuantity = $derived(
    selectedSerials.length > 0
      ? selectedSerials.length
      : Math.max(1, maxBuyClamp.quantity || 1),
  );
  let unitCost = $derived(getDropCostSummary(effectivePriceMicronoid, 1));
  let totalCost = $derived(getDropCostSummary(effectivePriceMicronoid, checkoutQuantity));

  let buyPricingSummary = $derived.by(() => {
    const qty = checkoutQuantity;
    const feePerUnit = unitCost ? BigInt(unitCost.feeCreditMicronoid) : 0n;
    try {
      const asks =
        selectedSerials.length > 0
          ? selectedSerials.map((serial) => {
              const ed = detail?.editions.find((e) => e.serial === serial);
              return BigInt(ed?.askMicronoid ?? effectivePriceMicronoid);
            })
          : Array.from({ length: qty }, () => BigInt(effectivePriceMicronoid));

      const totalAsk = asks.reduce((sum, a) => sum + a, 0n);
      const firstAsk = asks[0] ?? 0n;
      const allUniform = asks.every((a) => a === firstAsk);
      const totalFeeCredit = feePerUnit * BigInt(asks.length);
      const grandTotal = totalAsk + totalFeeCredit;

      return {
        qty: asks.length,
        firstAsk,
        allUniform,
        totalAsk,
        totalFeeCredit,
        grandTotal,
      };
    } catch {
      const fallbackAsk = totalCost ? BigInt(totalCost.totalAskMicronoid) : 0n;
      const fallbackFee = totalCost ? BigInt(totalCost.totalFeeCreditMicronoid) : 0n;
      const fallbackGrand = totalCost ? BigInt(totalCost.grandTotalMicronoid) : fallbackAsk + fallbackFee;
      return {
        qty,
        firstAsk: unitCost ? BigInt(unitCost.askMicronoid) : 0n,
        allUniform: true,
        totalAsk: fallbackAsk,
        totalFeeCredit: fallbackFee,
        grandTotal: fallbackGrand,
      };
    }
  });

  let buyModalLiveRows = $derived.by<TxApprovalRow[]>(() => {
    if (!drop || !wallet) return [];
    const { qty, firstAsk, allUniform, totalAsk, totalFeeCredit, grandTotal } = buyPricingSummary;
    const editionLabel =
      selectedSerials.length > 0
        ? `#${selectedSerials.join(", #")} (${qty} NFT${qty === 1 ? "" : "s"})`
        : `${qty} NFT${qty === 1 ? "" : "s"}`;

    let itemPriceValue: string;
    if (totalAsk === 0n) {
      itemPriceValue = "Free";
    } else if (allUniform && isFreeMintPrice(firstAsk)) {
      itemPriceValue =
        qty === 1
          ? "Free (0.000001 NOID min)"
          : `${qty} × 0.000001 NOID (Free mint min)`;
    } else if (allUniform) {
      const unitStr = formatNoidCompact(firstAsk.toString());
      itemPriceValue = qty === 1 ? `${unitStr} NOID` : `${qty} × ${unitStr} NOID`;
    } else {
      itemPriceValue = `${formatNoidCompact(totalAsk.toString())} NOID`;
    }

    const rows: TxApprovalRow[] = [
      { label: "Collection", value: drop.name },
      { label: qty === 1 ? "Edition" : "Editions", value: editionLabel, mono: true },
      {
        label: "Wallet",
        value: formatShortAddress(wallet.address),
        mono: true,
        title: wallet.address,
      },
      { label: "Item price", value: itemPriceValue, mono: totalAsk > 0n },
    ];

    if (totalFeeCredit > 0n) {
      rows.push({
        label: "Protocol fee credit",
        value: `+${formatNoidCompact(totalFeeCredit.toString())} NOID`,
        mono: true,
        title: "Noidium v2.1.0 protocol fee credit paid to the seller on-chain.",
      });
    }

    rows.push({
      label: "Estimated fee",
      value: "Paid on-chain (calculated on prove)",
    });

    rows.push({
      label: "Total item cost",
      value: `${formatNoidCompact(grandTotal.toString())} NOID`,
      mono: true,
      emphasis: true,
    });

    const hasLoadedBalance =
      (walletStore.lastRefreshedAt !== null && !walletStore.balanceError) ||
      walletStore.spendableBalanceMicronoid > 0n;
    if (hasLoadedBalance) {
      const spendable = walletStore.spendableBalanceMicronoid;
      const spendableStr = formatNoidCompact(spendable.toString());
      if (spendable >= grandTotal) {
        const afterStr = formatNoidCompact((spendable - grandTotal).toString());
        rows.push({
          label: "Spendable balance",
          value: `${spendableStr} NOID (after: ${afterStr} NOID)`,
          mono: true,
          title: "Balance after item cost; on-chain network tx fee is deducted separately.",
        });
      } else {
        rows.push({
          label: "Spendable balance",
          value: `${spendableStr} NOID`,
          mono: true,
          title: "Current spendable balance before item cost and network fee.",
        });
      }
    } else if (walletStore.balanceLoading) {
      rows.push({
        label: "Spendable balance",
        value: "Refreshing…",
      });
    }

    return rows;
  });

  let buyModalRows = $derived(buySnapshotRows ?? buyModalLiveRows);

  let buyModalSteps = $derived.by<TxApprovalStep[]>(() => {
    const qty = buySnapshotCount ?? checkoutQuantity;
    const serials =
      buyPlannedSerials.length > 0 ? buyPlannedSerials : selectedSerials;
    const reserveState: TxApprovalStep["state"] =
      buyActiveStep === "idle"
        ? "pending"
        : buyActiveStep === "reserve"
          ? "active"
          : buyActiveStep === "error" && buyFailedStage === "reserve"
            ? "error"
            : "done";

    const steps: TxApprovalStep[] = [
      {
        label: `Reserve ${qty} edition${qty === 1 ? "" : "s"}`,
        detail:
          serials.length > 0
            ? `#${serials.join(", #")}`
            : "Atomic hold before proving",
        state: reserveState,
      },
    ];

    if (serials.length > 0 && serials.length <= 6) {
      for (const serial of serials) {
        const isConfirmed = buyConfirmedSerials.includes(serial);
        const isCurrent = buyCurrentSerial === serial;
        const stepState: TxApprovalStep["state"] = isConfirmed
          ? "done"
          : buyActiveStep === "error" && buyFailedStage === "edition" && isCurrent
            ? "error"
            : buyActiveStep === "edition" && isCurrent
              ? "active"
              : buyActiveStep === "done"
                ? "done"
                : "pending";
        steps.push({
          label: `Prove & confirm Edition #${serial}`,
          detail:
            isConfirmed
              ? "Confirmed on-chain"
              : buyActiveStep === "edition" && isCurrent
                ? "Generating ZK proof & waiting for confirmation…"
                : "1 buy_nft transaction",
          state: stepState,
        });
      }
    } else {
      const edState: TxApprovalStep["state"] =
        buyActiveStep === "done"
          ? "done"
          : buyActiveStep === "error" && buyFailedStage === "edition"
            ? "error"
            : buyActiveStep === "edition"
              ? "active"
              : "pending";
      steps.push({
        label:
          qty > 1
            ? `Prove & confirm ${qty} buy_nft transactions`
            : "Prove & confirm buy_nft transaction",
        detail:
          buyActiveStep === "edition" && buyCurrentSerial !== null
            ? `Currently processing Edition #${buyCurrentSerial} (${buyConfirmedSerials.length}/${qty} done)`
            : qty > 1
              ? "Sequential proving & submission in Web Worker"
              : "Generated locally in browser Web Worker",
        state: edState,
      });
    }

    return steps;
  });

  let buyModalNote = $derived(
    checkoutQuantity > 1
      ? "Zero-knowledge proofs are generated locally in your browser Web Worker. Your wallet secret never leaves this device. Multiple editions are proven and submitted sequentially (1 buy_nft transaction each). Keep this tab open until confirmation finishes."
      : "Zero-knowledge proof is generated locally in your browser Web Worker. Your wallet secret never leaves this device. Keep this tab open until confirmation finishes.",
  );

  let buyModalConfirmLabel = $derived(
    checkoutQuantity > 1 ? `Prove & Buy (${checkoutQuantity})` : "Prove & Buy",
  );
  let hasActiveFilters = $derived(
    statusFilter !== "all" || Object.values(selectedTraits).some((v) => v !== ""),
  );
  let allowlistPreview = $derived(
    allowlistText.trim() ? parseAllowlistText(allowlistText) : null,
  );

  let waveSelection = $derived(
    selectBatchWaveEditions(detail?.editions ?? [], {
      mode: waveMode,
      count: waveMode === "count" ? waveCount : null,
      startSerial: waveMode === "range" ? waveStartSerial : null,
      endSerial: waveMode === "range" ? waveEndSerial : null,
      includeCancelled: waveIncludeCancelled,
    }),
  );

  let wavePriceState = $derived.by<{ ok: true; micronoid: string } | { ok: false; error: string }>(() => {
    const trimmed = wavePriceNoid.trim();
    if (!trimmed) {
      if (drop) return { ok: true, micronoid: drop.mintPriceMicronoid };
      return { ok: false, error: "Enter a positive ask price in NOID." };
    }
    try {
      return { ok: true, micronoid: parseNoidToMicronoid(trimmed) };
    } catch (err: unknown) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "Enter a valid NOID ask price.",
      };
    }
  });

  let waveWalletMismatch = $derived(
    Boolean(wallet && drop && !isCreatorWalletMatch(wallet.address, drop.creatorAddress)),
  );

  let waveHasUnsavedSettingsPriceDiff = $derived.by(() => {
    if (!drop) return false;
    const draft = editPriceNoid.trim();
    if (!draft) return false;
    try {
      return parseNoidToMicronoid(draft) !== drop.mintPriceMicronoid;
    } catch {
      return true;
    }
  });

  let waveModalRows = $derived.by<TxApprovalRow[]>(() => {
    const snap = waveSnapshot;
    if (!snap) return [];
    const previewBaseHeight =
      detail?.currentHeight && detail.currentHeight > 0 ? detail.currentHeight : null;
    const expiryValue =
      waveResolvedExpiryHeight !== null
        ? `#${waveResolvedExpiryHeight.toLocaleString("en-US")} (+${snap.expiryOffset} blocks)`
        : previewBaseHeight !== null
          ? `~#${(previewBaseHeight + snap.expiryOffset).toLocaleString("en-US")} (+${snap.expiryOffset} blocks, refreshed on confirm)`
          : `Fetched on confirm (+${snap.expiryOffset} blocks)`;

    return [
      { label: "Collection", value: snap.collectionName },
      {
        label: "Wave target",
        value: `${snap.serials.length} edition${snap.serials.length === 1 ? "" : "s"} (${snap.rangeLabel})`,
        mono: true,
      },
      {
        label: "Ask price per edition",
        value: formatDropPriceLabel(snap.askMicronoid),
        mono: true,
      },
      {
        label: "Target expiry height",
        value: expiryValue,
        mono: true,
      },
      {
        label: "Creator wallet",
        value: formatShortAddress(snap.creatorAddress),
        mono: true,
        title: snap.creatorAddress,
      },
      {
        label: "Estimated time",
        value: `${snap.estimatedDuration} (~${ESTIMATED_BLOCK_TIME_SECONDS}s/tx)`,
        emphasis: true,
      },
    ];
  });

  let waveModalSteps = $derived.by<TxApprovalStep[]>(() => {
    const snap = waveSnapshot;
    if (!snap) return [];
    const heightState: TxApprovalStep["state"] =
      waveActiveStage === "idle"
        ? "pending"
        : waveActiveStage === "height"
          ? "active"
          : waveActiveStage === "error" && waveResolvedExpiryHeight === null
            ? "error"
            : "done";

    const steps: TxApprovalStep[] = [
      {
        label: "Fetch fresh chain height",
        detail:
          waveResolvedExpiryHeight !== null
            ? `Expiry height locked at #${waveResolvedExpiryHeight.toLocaleString("en-US")}`
            : "Validates current block height before listing",
        state: heightState,
      },
    ];

    if (snap.serials.length <= 6) {
      for (const serial of snap.serials) {
        const isConfirmed = waveConfirmedSerials.includes(serial);
        const isCurrent = waveCurrentSerial === serial;
        const isFailed = waveActiveStage === "error" && waveFailedSerial === serial;
        const state: TxApprovalStep["state"] = isConfirmed
          ? "done"
          : isFailed
            ? "error"
            : waveActiveStage === "listing" && isCurrent
              ? "active"
              : waveActiveStage === "done"
                ? "done"
                : "pending";
        steps.push({
          label: `List Edition #${serial}`,
          detail: isConfirmed
            ? "Listed & confirmed"
            : isFailed
              ? waveFailedPostConfirm
                ? "Broadcast/confirmed — Sync Chain needed"
                : "Failed before broadcast"
              : waveActiveStage === "listing" && isCurrent
                ? "Proving & confirming list_nft…"
                : waveActiveStage === "stopped"
                  ? "Skipped (wave stopped)"
                  : "1 list_nft transaction",
          state,
        });
      }
    } else {
      const batchState: TxApprovalStep["state"] =
        waveActiveStage === "done"
          ? "done"
          : waveActiveStage === "error" && waveResolvedExpiryHeight !== null
            ? "error"
            : waveActiveStage === "listing"
              ? "active"
              : "pending";
      const progressDetail =
        waveActiveStage === "listing" && waveCurrentSerial !== null
          ? `Currently Edition #${waveCurrentSerial} · ${waveConfirmedSerials.length}/${snap.serials.length} listed`
          : waveActiveStage === "error"
            ? `${waveConfirmedSerials.length}/${snap.serials.length} listed before stopping`
            : waveActiveStage === "stopped"
              ? `${waveConfirmedSerials.length}/${snap.serials.length} listed (stopped cleanly)`
              : `Sequential proving & confirmation (${waveConfirmedSerials.length}/${snap.serials.length})`;
      steps.push({
        label: `List ${snap.serials.length} editions sequentially`,
        detail: progressDetail,
        state: batchState,
      });
    }

    return steps;
  });

  let waveModalNote = $derived(
    "Each Parano1d list_nft transaction lists 1 serial sequentially. Zero-knowledge proofs run locally in your browser Web Worker. Use Stop after current tx to halt cleanly between editions.",
  );

  let waveModalConfirmLabel = $derived.by(() => {
    const snap = waveSnapshot;
    if (!snap) return "Start Wave Listing";
    if (waveError && waveConfirmedSerials.length > 0 && !waveFailedPostConfirm) {
      const remaining = snap.serials.filter((s) => !waveConfirmedSerials.includes(s)).length;
      return `Resume Remaining (${remaining})`;
    }
    return `Prove & List (${snap.serials.length})`;
  });

  let soldPct = $derived(
    drop ? computeDropProgressPct(drop.soldCount, drop.totalSupply) : 0,
  );
  let mintedPct = $derived(
    drop ? computeDropProgressPct(drop.mintedCount, drop.totalSupply) : 0,
  );

  let filteredEditions = $derived.by(() => {
    const all = detail?.editions ?? [];
    const activeTraitEntries = Object.entries(selectedTraits).filter(([, v]) => v !== "");
    const filtered = all.filter((ed) => {
      if (statusFilter !== "all" && ed.status !== statusFilter) {
        return false;
      }
      for (const [traitType, value] of activeTraitEntries) {
        if (!ed.attributes.some((a) => a.trait_type === traitType && a.value === value)) {
          return false;
        }
      }
      return true;
    });

    const sorted = [...filtered];
    sorted.sort((a, b) => {
      if (editionSort === "rarity") {
        const ra = a.rarityRank ?? Number.MAX_SAFE_INTEGER;
        const rb = b.rarityRank ?? Number.MAX_SAFE_INTEGER;
        return ra - rb || a.serial - b.serial;
      }
      if (editionSort === "price") {
        const pa = a.askMicronoid ? BigInt(a.askMicronoid) : BigInt(effectivePriceMicronoid);
        const pb = b.askMicronoid ? BigInt(b.askMicronoid) : BigInt(effectivePriceMicronoid);
        return pa < pb ? -1 : pa > pb ? 1 : a.serial - b.serial;
      }
      return a.serial - b.serial;
    });
    return sorted;
  });

  let editionCards = $derived(
    filteredEditions.map((ed) => ({
      ed,
      isSelected: selectedSerials.includes(ed.serial),
      reservedNow: isEditionReservedActive(ed),
    })),
  );

  let traitFilterGroups = $derived(
    (detail?.traits ?? []).map((trait) => ({
      traitType: trait.traitType,
      values: trait.values.map((v) => ({
        ...v,
        activeChip: selectedTraits[trait.traitType] === v.value,
        testId: `trait-filter-${trait.traitType.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${v.value.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
      })),
    })),
  );

  function isEditionReservedByOther(ed: DropEditionRecord): boolean {
    if (!ed.reservedUntil) return false;
    const untilMs = Date.parse(ed.reservedUntil);
    if (!Number.isFinite(untilMs) || untilMs <= adjustedNowMs) return false;
    if (wallet && ed.reservedBy === wallet.address) return false;
    return true;
  }

  function isEditionReservedActive(ed: DropEditionRecord): boolean {
    if (!ed.reservedUntil) return false;
    const untilMs = Date.parse(ed.reservedUntil);
    return Number.isFinite(untilMs) && untilMs > adjustedNowMs;
  }

  function hydrateManagerFields(d: DropDetailResponse["drop"]): void {
    editName = d.name;
    editDescription = d.description ?? "";
    editWebsite = d.website ?? "";
    editStartAt = isoToDatetimeLocalValue(d.startAt);
    editEndAt = isoToDatetimeLocalValue(d.endAt);
    editStartHeight = d.startHeight ? String(d.startHeight) : "";
    editEndHeight = d.endHeight ? String(d.endHeight) : "";
    editPriceNoid = formatNoidCompact(d.mintPriceMicronoid);
    editMaxPerAddress = d.maxPerAddress !== null ? String(d.maxPerAddress) : "";
    editMaxPerTx = String(d.maxPerTx);
    editAllowlistEnabled = d.allowlistEnabled;
    editAllowlistStartAt = isoToDatetimeLocalValue(d.allowlistStartAt);
    editAllowlistPriceNoid = d.allowlistPriceMicronoid
      ? formatNoidCompact(d.allowlistPriceMicronoid)
      : "";
    editListingStrategy = d.listingStrategy;
    editPublished = d.published;
  }

  function syncWavePriceFromDrop(d: DropDetailResponse["drop"], force = false): void {
    if (force || wavePriceInitializedFor !== d.collectionId) {
      wavePriceNoid = formatNoidCompact(d.mintPriceMicronoid);
      wavePriceInitializedFor = d.collectionId;
    }
  }

  function applyLocalEditionUpdate(
    updatedDrop: DropDetailResponse["drop"],
    updatedEdition: DropEditionRecord,
  ): void {
    if (!detail) return;
    detail = {
      ...detail,
      drop: updatedDrop,
      editions: detail.editions.map((ed) =>
        ed.serial === updatedEdition.serial ? updatedEdition : ed,
      ),
    };
  }

  async function fetchFreshChainHeight(): Promise<number> {
    const info = await callRpcOrThrow<Record<string, unknown>>("paranoid_getChainInfo", []);
    const height = extractPositiveChainHeight(info);
    if (height === null) {
      throw new Error(
        "Could not determine a valid chain height from paranoid_getChainInfo. Aborting to avoid an invalid listing expiry height.",
      );
    }
    return height;
  }

  function assertCreatorWalletUnlocked(): { address: string } {
    if (!creatorToken || !drop) {
      throw new Error("Unlock Creator Manager with your creator management token first.");
    }
    if (!wallet) {
      throw new Error("Unlock the creator wallet in the wallet panel first.");
    }
    if (!isCreatorWalletMatch(wallet.address, drop.creatorAddress)) {
      throw new Error(
        `Unlocked wallet (${formatShortAddress(wallet.address)}) does not match this collection's creator wallet (${formatShortAddress(drop.creatorAddress)}).`,
      );
    }
    return wallet;
  }

  async function loadDetail(checkAddr?: string, updateForm = false): Promise<void> {
    if (!detail) loading = true;
    errorMessage = null;
    try {
      const addr = (checkAddr ?? eligibilityAddress).trim() || undefined;
      const res = await getDropDetail(collectionId, addr);
      if (destroyed) return;
      detail = res;
      lastObservedPhase = res.drop.phase;
      clockOffsetMs = computeClockOffsetMs(res.serverNow);
      if (res.eligibility !== undefined) {
        eligibility = res.eligibility ?? null;
      }
      // Drop any selected serials that are no longer listed or got reserved by someone else.
      if (selectedSerials.length > 0 && !isBuying) {
        const availableSet = new Set(
          res.editions
            .filter((e) => e.status === "listed" && !isEditionReservedByOther(e))
            .map((e) => e.serial),
        );
        const filtered = selectedSerials.filter((s) => availableSet.has(s));
        if (filtered.length !== selectedSerials.length) {
          selectedSerials = filtered;
        }
      }
      if (updateForm || !managerOpen) {
        hydrateManagerFields(res.drop);
      }
      syncWavePriceFromDrop(res.drop, false);
    } catch (err: unknown) {
      if (destroyed) return;
      errorMessage = err instanceof Error ? err.message : "Failed to load drop details.";
    } finally {
      if (!destroyed) {
        loading = false;
      }
    }
  }

  async function handleCheckEligibility(): Promise<void> {
    const addr = eligibilityAddress.trim();
    if (!addr) return;
    eligibilityLoading = true;
    try {
      await loadDetail(addr);
    } finally {
      eligibilityLoading = false;
    }
  }

  async function handleSyncChain(): Promise<void> {
    syncing = true;
    statusBanner = null;
    try {
      await syncDrop(collectionId);
      await loadDetail();
      statusBanner = { tone: "ok", text: "Synced collection and listing state from chain." };
    } catch (err: unknown) {
      statusBanner = {
        tone: "err",
        text: err instanceof Error ? err.message : "Chain sync failed.",
      };
    } finally {
      syncing = false;
    }
  }

  async function handleCopyShareLink(): Promise<void> {
    const url = `${window.location.origin}${window.location.pathname}${formatLaunchpadHash({ stage: "drops", collectionId })}`;
    try {
      await navigator.clipboard.writeText(url);
      copiedShare = true;
      setTimeout(() => {
        copiedShare = false;
      }, 1500);
    } catch {
      statusBanner = { tone: "warn", text: `Share link: ${url}` };
    }
  }

  async function handleUnlockWallet(): Promise<void> {
    walletError = null;
    walletBusy = true;
    const rawCopy = rawSecretHex;
    rawSecretHex = "";
    try {
      const idx = walletMode === "master" ? validateAddressIndexInput(Number(addressIndexInput)) : 0;
      const unlocked = await walletStore.unlockWithSecret(rawCopy, walletMode, idx);
      eligibilityAddress = unlocked.address;
      void walletStore.refreshBalance();
      void loadDetail(unlocked.address);
    } catch (err: unknown) {
      walletError = err instanceof Error ? err.message : "Failed to unlock wallet.";
    } finally {
      walletBusy = false;
    }
  }

  function handleLockWallet(): void {
    rawSecretHex = "";
    walletError = null;
    walletStore.lockAndWipe();
  }

  function toggleSerialSelection(serial: number): void {
    if (selectedSerials.includes(serial)) {
      selectedSerials = selectedSerials.filter((s) => s !== serial);
    } else {
      selectedSerials = [...selectedSerials, serial].sort((a, b) => a - b);
    }
  }

  function scrollToBuyPanel(): void {
    buyPanelEl?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function resetEditionFilters(): void {
    statusFilter = "all";
    selectedTraits = {};
    editionSort = "serial";
  }

  async function submitNativeIntentWithRetry(params: {
    request: Parameters<typeof canonicalNativeRequest>[0];
    stepKind: "list_nft";
    label: string;
    onRetry?: (message: string) => void;
    onStatus?: (message: string) => void;
  }): Promise<{ txid: string; receiptHex: string }> {
    const auth = walletStore.getWalletAuthParams();
    if (!auth) throw new Error("Unlock your wallet first.");
    const prover = await getProverClient();
    const maxTipRetries = 3;
    const maxConfirmPolls = 60;
    const confirmPollIntervalMs = 1500;

    try {
      return await walletStore.withProving(`Proving ${params.label}…`, async () => {
        for (let attempt = 0; attempt <= maxTipRetries; attempt += 1) {
          let broadcastTxid: string | null = null;
          try {
            params.onStatus?.(`Preparing ${params.label}…`);
            const canonical = canonicalNativeRequest(params.request);
            const plan = await callRpcOrThrow<NativeClientPlan>("paranoid_prepareNativeIntent", [
              auth.address,
              canonical,
              null,
            ]);
            const operationPlan = toProverOperationPlan(plan);
            params.onStatus?.(`Proving ${params.label} in Web Worker…`);
            const proved =
              auth.mode === "master"
                ? await prover.proveNativeIntentFromMaster(
                    auth.secret,
                    auth.addressIndex,
                    operationPlan,
                  )
                : await prover.proveNativeIntent(auth.secret, operationPlan);

            const intentHex = proved.authorized_intent_hex;
            const lower = intentHex.trim().toLowerCase();
            if (!lower.startsWith(NOIDNT21_HEX_PREFIX) && !lower.startsWith(NOIDTO21_HEX_PREFIX)) {
              throw new Error("Prover returned invalid intent magic.");
            }

            params.onStatus?.(`Broadcasting ${params.label}…`);
            const txid = await callRpcOrThrow<string>("paranoid_submitTxIntent", [intentHex]);
            broadcastTxid = txid;

            let confirmedTx: Record<string, unknown> | null = null;
            for (let poll = 0; poll < maxConfirmPolls; poll += 1) {
              if (poll > 0) {
                await new Promise((resolve) => setTimeout(resolve, confirmPollIntervalMs));
              }
              params.onStatus?.(
                `Waiting for on-chain confirmation for ${params.label} (${poll + 1}/${maxConfirmPolls})…`,
              );
              const tx = await callRpcOrThrow<Record<string, unknown> | null>("paranoid_getTx", [txid]);
              if (
                tx &&
                (tx.confirmed === true ||
                  (typeof tx.confirmations === "number" && tx.confirmations >= 1) ||
                  (typeof tx.height === "number" && tx.height > 0) ||
                  (typeof tx.block_height === "number" && tx.block_height > 0))
              ) {
                confirmedTx = tx;
                break;
              }
            }

            if (!confirmedTx) {
              throw new PostBroadcastIntentError(
                `${params.label}: broadcast as tx ${txid}, but confirmation timed out after ${Math.round((maxConfirmPolls * confirmPollIntervalMs) / 1000)}s. Check the chain and run "Sync Chain" before retrying.`,
                txid,
              );
            }

            params.onStatus?.(`Verifying receipt for ${params.label}…`);
            let receipt;
            try {
              receipt = await constructAndVerifyReceipt({
                txid,
                stepKind: params.stepKind,
                metadataHashes: [],
                authorizedIntentBytes: hexToBytes(intentHex),
                prover: {
                  buildReceipt: prover.buildReceipt.bind(prover),
                  headerFromRpc: prover.headerFromRpc.bind(prover),
                },
                callRpcFn: (method, p) => callRpcOrThrow(method, p),
                prefetchedTx: confirmedTx as unknown as (TxInfo & { receipt_hex?: string }),
              });
            } catch (receiptErr: unknown) {
              const receiptMsg =
                receiptErr instanceof Error ? receiptErr.message : String(receiptErr);
              throw new PostBroadcastIntentError(
                `${params.label}: confirmed on-chain (tx ${txid}), but receipt verification failed: ${receiptMsg}. Run "Sync Chain" to reconcile.`,
                txid,
              );
            }

            return { txid, receiptHex: receipt.receiptHex };
          } catch (err: unknown) {
            if (err instanceof PostBroadcastIntentError) {
              throw err;
            }
            if (broadcastTxid !== null) {
              const detailMsg = err instanceof Error ? err.message : String(err);
              throw new PostBroadcastIntentError(
                `${params.label}: broadcast as tx ${broadcastTxid}, but checking confirmation failed: ${detailMsg}. Check the chain and run "Sync Chain" before retrying.`,
                broadcastTxid,
              );
            }
            const isTipChanged =
              err instanceof RpcClientError && err.classified.kind === "tip_changed";
            if (isTipChanged && attempt < maxTipRetries) {
              const msg = `${params.label}: chain tip changed (-32041), retrying…`;
              if (params.onRetry) {
                params.onRetry(msg);
              } else {
                buyProgress = [...buyProgress, msg];
              }
              continue;
            }
            throw err;
          }
        }

        throw new Error(`${params.label}: exhausted retries.`);
      });
    } finally {
      wipeBytes(auth.secret);
    }
  }

  function handleOpenBuyModal(): void {
    if (!wallet || !drop || isBuying) return;
    buyError = null;
    buyModalDone = false;
    buyDoneTitle = "Purchase confirmed!";
    buyDoneLines = [];
    buyProgress = [];
    buyModalStatus = null;
    buyActiveStep = "idle";
    buyFailedStage = null;
    buyCurrentSerial = null;
    buyPlannedSerials = [...selectedSerials];
    buyConfirmedSerials = [];
    buySnapshotRows = null;
    buySnapshotCount = null;
    buyModalOpen = true;
  }

  function handleCloseBuyModal(): void {
    if (isBuying) return;
    buyModalOpen = false;
    buyModalDone = false;
    buyError = null;
    buyModalStatus = null;
    buyActiveStep = "idle";
    buyFailedStage = null;
    buyCurrentSerial = null;
    buySnapshotRows = null;
    buySnapshotCount = null;
  }

  async function handleBuyCheckout(): Promise<void> {
    if (!wallet || !drop || isBuying) return;
    isBuying = true;
    buyError = null;
    buyModalDone = false;
    buyDoneLines = [];
    buyProgress = [];
    buyModalStatus = "Reserving edition(s) atomically…";
    buyActiveStep = "reserve";
    buyFailedStage = null;
    buyCurrentSerial = null;
    buyConfirmedSerials = [];
    buyPlannedSerials = [...selectedSerials];
    buySnapshotRows = [...buyModalLiveRows];
    buySnapshotCount = checkoutQuantity;
    statusBanner = null;
    let reservation: ReserveEditionsResponse | null = null;
    let completedCount = 0;
    const confirmedSerials: number[] = [];
    const confirmedLines: string[] = [];

    try {
      const reservePayload =
        selectedSerials.length > 0
          ? { buyerAddress: wallet.address, serials: selectedSerials }
          : { buyerAddress: wallet.address, quantity: maxBuyClamp.quantity };

      buyProgress = ["Reserving edition(s) atomically…"];
      reservation = await reserveDropEditions(collectionId, reservePayload);
      activeReservation = reservation;
      buyPlannedSerials = [...reservation.serials];
      buyProgress = [
        ...buyProgress,
        `Reserved #${reservation.serials.join(", #")} (expires ${new Date(reservation.expiresAt).toLocaleTimeString()}).`,
      ];

      buyActiveStep = "edition";
      for (const serial of reservation.serials) {
        buyCurrentSerial = serial;
        const edition = detail?.editions.find((e) => e.serial === serial);
        const askMicronoid = edition?.askMicronoid ?? reservation.cost.askMicronoid;
        buyModalStatus = `Proving buy_nft for Edition #${serial} in Web Worker…`;
        buyProgress = [...buyProgress, `Proving buy_nft for Edition #${serial} in Web Worker…`];
        const { txid, receiptHex } = await submitNativeIntentWithRetry({
          request: {
            action: "buy_nft",
            collection_id: collectionId,
            serial: String(serial),
            maximum_ask_micronoid: askMicronoid,
          },
          stepKind: "list_nft",
          label: `Buy #${serial}`,
        });

        buyModalStatus = `Confirming Edition #${serial} on Launchpad…`;
        await confirmDropPurchase(collectionId, {
          buyerAddress: wallet.address,
          serial,
          txid,
          receiptHex,
          reservationId: reservation.reservationId,
          priceMicronoid: askMicronoid,
        });
        completedCount += 1;
        confirmedSerials.push(serial);
        buyConfirmedSerials = [...confirmedSerials];
        confirmedLines.push(`Edition #${serial} · tx ${txid}`);
        buyProgress = [...buyProgress, `Confirmed Edition #${serial} (tx ${txid.slice(0, 12)}…).`];
      }

      selectedSerials = [];
      activeReservation = null;
      buyActiveStep = "done";
      buyCurrentSerial = null;
      buyModalStatus = null;
      buyDoneTitle =
        completedCount === 1
          ? "Purchase confirmed!"
          : `Purchased ${completedCount} editions!`;
      buyDoneLines = confirmedLines;
      buyModalDone = true;
      statusBanner = {
        tone: "ok",
        text: `Purchased ${completedCount} edition${completedCount === 1 ? "" : "s"} successfully.`,
      };
      await loadDetail(wallet.address);
      void walletStore.refreshBalance();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Purchase failed.";
      buyActiveStep = "error";
      buyFailedStage = reservation ? "edition" : "reserve";
      buyModalStatus = null;
      buyError =
        reservation && completedCount > 0
          ? `Confirmed ${completedCount} of ${reservation.serials.length} edition(s), then stopped: ${msg}`
          : msg;
      buyProgress = [...buyProgress, `Stopped: ${msg}`];
      statusBanner = { tone: "err", text: msg };
      if (confirmedSerials.length > 0 && selectedSerials.length > 0) {
        const boughtSet = new Set(confirmedSerials);
        selectedSerials = selectedSerials.filter((s) => !boughtSet.has(s));
      }
      if (reservation && completedCount < reservation.serials.length) {
        try {
          await releaseDropReservation(collectionId, reservation.reservationId, wallet.address);
          buyProgress = [...buyProgress, "Released unused reservation."];
        } catch {
          // Reservation expires automatically after TTL.
        }
        activeReservation = null;
      }
      await loadDetail(wallet.address);
      if (completedCount > 0) {
        void walletStore.refreshBalance();
      }
    } finally {
      isBuying = false;
    }
  }

  async function handleSaveCreatorToken(): Promise<void> {
    const token = creatorTokenInput.trim();
    if (!token) return;
    creatorTokenBusy = true;
    creatorTokenError = null;
    statusBanner = null;
    try {
      // Verify the creator token against the server before storing or unlocking.
      await getDropAllowlist(collectionId, token);
      if (destroyed) return;
      setCreatorToken(collectionId, token);
      creatorToken = token;
      creatorTokenInput = "";
      managerOpen = true;
      if (drop) hydrateManagerFields(drop);
      statusBanner = { tone: "ok", text: "Creator manage token verified and saved in this browser." };
    } catch (err: unknown) {
      if (destroyed) return;
      const msg =
        err instanceof DropsApiError && (err.status === 401 || err.status === 403)
          ? "Invalid creator management token for this collection."
          : err instanceof Error
            ? err.message
            : "Could not verify creator management token.";
      creatorTokenError = msg;
      statusBanner = { tone: "err", text: msg };
    } finally {
      if (!destroyed) {
        creatorTokenBusy = false;
      }
    }
  }

  function handleForgetCreatorToken(): void {
    removeCreatorToken(collectionId);
    creatorToken = null;
    creatorTokenError = null;
    managerOpen = false;
    statusBanner = { tone: "ok", text: "Cleared saved creator manage token." };
  }

  async function handleSaveManagerSettings(): Promise<void> {
    if (!creatorToken || !drop) return;
    managerSaving = true;
    statusBanner = null;
    try {
      const trimmedName = editName.trim();
      const trimmedDesc = editDescription.trim();
      const trimmedWeb = editWebsite.trim();
      const metaCheck = validateDropMetadata({
        name: trimmedName,
        description: trimmedDesc || null,
        website: trimmedWeb || null,
      });
      if (!metaCheck.ok) {
        throw new Error(metaCheck.error);
      }

      const optText = (v: string | number | null | undefined): string | null =>
        v === null || v === undefined ? null : String(v).trim() || null;

      const priceMicro = parseNoidToMicronoid(String(editPriceNoid ?? ""));
      const allowlistPriceText = optText(editAllowlistPriceNoid);
      const allowlistPriceMicro = allowlistPriceText
        ? parseNoidToMicronoid(allowlistPriceText)
        : null;

      const configCheck = validateDropConfig({
        mintPriceMicronoid: priceMicro,
        maxPerAddress: optText(editMaxPerAddress),
        maxPerTx: optText(editMaxPerTx),
        startAt: datetimeLocalUtcToIso(editStartAt),
        endAt: datetimeLocalUtcToIso(editEndAt),
        startHeight: optText(editStartHeight),
        endHeight: optText(editEndHeight),
        allowlistEnabled: editAllowlistEnabled,
        allowlistStartAt: datetimeLocalUtcToIso(editAllowlistStartAt),
        allowlistPriceMicronoid: allowlistPriceMicro,
        listingStrategy: editListingStrategy,
      });
      if (!configCheck.ok) {
        throw new Error(configCheck.error);
      }

      await updateDrop(
        collectionId,
        {
          name: trimmedName,
          description: trimmedDesc || null,
          website: trimmedWeb || null,
          mintPriceMicronoid: configCheck.value.mintPriceMicronoid,
          maxPerAddress: configCheck.value.maxPerAddress,
          maxPerTx: configCheck.value.maxPerTx,
          startAt: configCheck.value.startAt,
          endAt: configCheck.value.endAt,
          startHeight: configCheck.value.startHeight,
          endHeight: configCheck.value.endHeight,
          allowlistEnabled: configCheck.value.allowlistEnabled,
          allowlistStartAt: configCheck.value.allowlistStartAt,
          allowlistPriceMicronoid: configCheck.value.allowlistPriceMicronoid,
          listingStrategy: configCheck.value.listingStrategy,
          published: editPublished,
        },
        creatorToken,
      );
      await loadDetail(undefined, true);
      if (detail?.drop) {
        syncWavePriceFromDrop(detail.drop, true);
      }
      statusBanner = { tone: "ok", text: "Updated drop settings." };
    } catch (err: unknown) {
      statusBanner = {
        tone: "err",
        text: err instanceof Error ? err.message : "Failed to update drop settings.",
      };
    } finally {
      managerSaving = false;
    }
  }

  async function handleLoadAllowlist(): Promise<void> {
    if (!creatorToken) return;
    allowlistLoading = true;
    try {
      const res = await getDropAllowlist(collectionId, creatorToken);
      allowlistText = res.entries
        .map((e) => (e.maxAllocation ? `${e.address},${e.maxAllocation}` : e.address))
        .join("\n");
      statusBanner = { tone: "ok", text: `Loaded ${res.count} allowlist entr${res.count === 1 ? "y" : "ies"}.` };
    } catch (err: unknown) {
      statusBanner = {
        tone: "err",
        text: err instanceof Error ? err.message : "Failed to load allowlist.",
      };
    } finally {
      allowlistLoading = false;
    }
  }

  async function handleSaveAllowlist(): Promise<void> {
    if (!creatorToken) return;
    const parsed = parseAllowlistText(allowlistText);
    if (parsed.invalidLines.length > 0) {
      const first = parsed.invalidLines[0]!;
      statusBanner = {
        tone: "err",
        text: `Allowlist line ${first.line}: ${first.error}`,
      };
      return;
    }
    allowlistLoading = true;
    try {
      const res = await updateDropAllowlist(
        collectionId,
        { mode: allowlistMode, entries: parsed.entries },
        creatorToken,
      );
      await loadDetail();
      statusBanner = {
        tone: "ok",
        text: `Saved allowlist (${res.count} entries, mode: ${res.mode}).`,
      };
    } catch (err: unknown) {
      statusBanner = {
        tone: "err",
        text: err instanceof Error ? err.message : "Failed to save allowlist.",
      };
    } finally {
      allowlistLoading = false;
    }
  }

  function setWavePreset(preset: "10" | "25" | "50" | "all"): void {
    waveMode = "count";
    waveCount = preset;
    waveActionError = null;
  }

  function handleOpenWaveModal(): void {
    if (isWaveRunning || creatorActionBusy !== null) return;
    waveActionError = null;
    statusBanner = null;

    try {
      const creatorWallet = assertCreatorWalletUnlocked();
      if (!drop) return;
      if (waveSelection.serials.length === 0) {
        throw new Error("No eligible editions match the current wave selection.");
      }
      if (!wavePriceState.ok) {
        throw new Error(wavePriceState.error);
      }
      const offset = Math.max(10, Math.floor(Number(listExpiryOffset) || 20_000));
      waveSnapshot = {
        collectionName: drop.name,
        creatorAddress: creatorWallet.address,
        serials: [...waveSelection.serials],
        rangeLabel: waveSelection.rangeLabel,
        askMicronoid: wavePriceState.micronoid,
        expiryOffset: offset,
        estimatedDuration: waveSelection.estimatedDuration,
      };
      waveModalDone = false;
      waveDoneTitle = "Wave listing confirmed!";
      waveDoneLines = [];
      waveProgress = [];
      waveError = null;
      waveFailedPostConfirm = false;
      waveFailedSerial = null;
      waveModalStatus = null;
      waveActiveStage = "idle";
      waveCurrentSerial = null;
      waveConfirmedSerials = [];
      waveResolvedExpiryHeight = null;
      waveStopRequested = false;
      waveModalOpen = true;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Cannot start batch wave listing.";
      waveActionError = msg;
      statusBanner = { tone: "err", text: msg };
    }
  }

  function handleCloseWaveModal(): void {
    if (isWaveRunning) return;
    waveModalOpen = false;
    waveModalDone = false;
    waveError = null;
    waveFailedPostConfirm = false;
    waveFailedSerial = null;
    waveModalStatus = null;
    waveActiveStage = "idle";
    waveCurrentSerial = null;
    waveConfirmedSerials = [];
    waveResolvedExpiryHeight = null;
    waveSnapshot = null;
  }

  function handleStopWave(): void {
    if (!isWaveRunning || waveStopRequested) return;
    waveStopRequested = true;
    waveModalStatus = "Stop requested — finishing current transaction cleanly…";
    waveProgress = [...waveProgress, "Stop requested — will halt after current transaction finishes."];
  }

  async function handleExecuteWave(): Promise<void> {
    if (isWaveRunning || creatorActionBusy !== null) return;
    const snap = waveSnapshot;
    if (!snap) return;
    if (waveFailedPostConfirm) {
      waveError =
        "The previous edition was already broadcast or confirmed on-chain. Close this dialog and run \"Sync Chain\" before starting another wave.";
      return;
    }

    try {
      assertCreatorWalletUnlocked();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Creator wallet check failed.";
      waveError = msg;
      statusBanner = { tone: "err", text: msg };
      return;
    }

    if (!creatorToken) return;

    const alreadyConfirmedSet = new Set(waveConfirmedSerials);
    const pendingSerials = snap.serials.filter((s) => !alreadyConfirmedSet.has(s));
    if (pendingSerials.length === 0) return;

    isWaveRunning = true;
    waveStopRequested = false;
    waveError = null;
    waveFailedPostConfirm = false;
    waveFailedSerial = null;
    waveModalDone = false;
    waveActiveStage = "height";
    waveModalStatus = "Fetching fresh chain height…";
    if (waveConfirmedSerials.length === 0) {
      waveProgress = ["Fetching fresh chain height from paranoid_getChainInfo…"];
    } else {
      waveProgress = [
        ...waveProgress,
        `Resuming wave with ${pendingSerials.length} remaining edition(s)…`,
      ];
    }
    statusBanner = null;

    let attemptedAny = false;
    let stoppedEarly = false;
    const confirmedLines = [...waveDoneLines];
    const totalCount = snap.serials.length;

    try {
      const freshHeight = await fetchFreshChainHeight();
      const expiryHeight = freshHeight + snap.expiryOffset;
      waveResolvedExpiryHeight = expiryHeight;
      waveProgress = [
        ...waveProgress,
        `Fresh height #${freshHeight.toLocaleString("en-US")} → expiry height #${expiryHeight.toLocaleString("en-US")}.`,
      ];

      waveActiveStage = "listing";
      for (let i = 0; i < pendingSerials.length; i += 1) {
        if (waveStopRequested) {
          stoppedEarly = true;
          break;
        }
        const serial = pendingSerials[i]!;
        const overallIdx = waveConfirmedSerials.length + 1;
        waveCurrentSerial = serial;
        waveModalStatus = `Listing Edition #${serial} (${overallIdx}/${totalCount})…`;
        waveProgress = [
          ...waveProgress,
          `Listing Edition #${serial} (${overallIdx}/${totalCount})…`,
        ];
        attemptedAny = true;

        let txid: string;
        let receiptHex: string;
        try {
          const submitted = await submitNativeIntentWithRetry({
            request: {
              action: "list_nft",
              collection_id: collectionId,
              serial: String(serial),
              ask_micronoid: snap.askMicronoid,
              expiry_height: expiryHeight,
            },
            stepKind: "list_nft",
            label: `List #${serial}`,
            onRetry: (msg) => {
              waveProgress = [...waveProgress, msg];
              waveModalStatus = msg;
            },
            onStatus: (msg) => {
              if (!waveStopRequested) {
                waveModalStatus = msg;
              }
            },
          });
          txid = submitted.txid;
          receiptHex = submitted.receiptHex;
        } catch (submitErr: unknown) {
          waveFailedSerial = serial;
          waveFailedPostConfirm = submitErr instanceof PostBroadcastIntentError;
          throw submitErr;
        }

        waveModalStatus = `Confirming Edition #${serial} on Launchpad…`;
        let confirmRes: { drop: DropDetailResponse["drop"]; edition: DropEditionRecord };
        try {
          confirmRes = await confirmDropListingChange(
            collectionId,
            {
              action: "list",
              serial,
              txid,
              receiptHex,
              askMicronoid: snap.askMicronoid,
              expiryHeight,
            },
            creatorToken,
          );
        } catch (confirmErr: unknown) {
          const confirmMsg = confirmErr instanceof Error ? confirmErr.message : String(confirmErr);
          waveFailedSerial = serial;
          waveFailedPostConfirm = true;
          throw new Error(
            `Edition #${serial} confirmed on-chain (tx ${txid}), but Launchpad confirm-listing is pending: ${confirmMsg}. Run "Sync Chain" to reconcile.`,
          );
        }

        applyLocalEditionUpdate(confirmRes.drop, confirmRes.edition);
        waveConfirmedSerials = [...waveConfirmedSerials, serial];
        confirmedLines.push(`Edition #${serial} · tx ${txid}`);
        waveDoneLines = [...confirmedLines];
        waveProgress = [
          ...waveProgress,
          `Listed Edition #${serial} (${waveConfirmedSerials.length}/${totalCount}, tx ${txid.slice(0, 12)}…).`,
        ];

        if (waveStopRequested && i < pendingSerials.length - 1) {
          stoppedEarly = true;
          break;
        }
      }

      if (destroyed) return;
      waveCurrentSerial = null;
      waveModalStatus = null;
      const doneCount = waveConfirmedSerials.length;
      if (stoppedEarly) {
        const remaining = totalCount - doneCount;
        waveActiveStage = "stopped";
        waveDoneTitle = `Wave stopped (${doneCount}/${totalCount} listed)`;
        waveDoneLines = [
          ...confirmedLines,
          `Stopped cleanly after current tx (${remaining} remaining).`,
        ];
        waveModalDone = true;
        statusBanner = {
          tone: "warn",
          text: `Wave stopped cleanly after ${doneCount} of ${totalCount} edition(s).`,
        };
      } else {
        waveActiveStage = "done";
        waveDoneTitle =
          doneCount === 1 ? "Listed 1 edition!" : `Listed ${doneCount} editions!`;
        waveDoneLines = confirmedLines;
        waveModalDone = true;
        statusBanner = {
          tone: "ok",
          text: `Listed ${doneCount} edition${doneCount === 1 ? "" : "s"} in batch wave.`,
        };
      }
    } catch (err: unknown) {
      if (destroyed) return;
      const msg = err instanceof Error ? err.message : "Batch wave listing failed.";
      const doneCount = waveConfirmedSerials.length;
      waveActiveStage = "error";
      waveModalStatus = null;
      waveError =
        doneCount > 0 ? `Listed ${doneCount} of ${totalCount} edition(s), then stopped: ${msg}` : msg;
      waveProgress = [...waveProgress, `Stopped: ${msg}`];
      statusBanner = { tone: "err", text: msg };
    } finally {
      isWaveRunning = false;
      waveCurrentSerial = null;
      waveStopRequested = false;
      if (attemptedAny && !destroyed) {
        await loadDetail();
      }
    }
  }

  async function handleCreatorListEdition(edition: DropEditionRecord): Promise<void> {
    if (isWaveRunning) return;
    statusBanner = null;
    try {
      assertCreatorWalletUnlocked();
    } catch (err: unknown) {
      statusBanner = {
        tone: "err",
        text: err instanceof Error ? err.message : "Unlock the creator wallet first.",
      };
      return;
    }
    if (!creatorToken || !drop) return;

    creatorActionBusy = edition.serial;
    try {
      // Always default single-edition listing price to saved drop price, not unsaved Settings drafts.
      const askMicronoid = drop.mintPriceMicronoid;
      const offset = Math.max(10, Math.floor(Number(listExpiryOffset) || 20_000));
      const freshHeight = await fetchFreshChainHeight();
      const expiryHeight = freshHeight + offset;

      const { txid, receiptHex } = await submitNativeIntentWithRetry({
        request: {
          action: "list_nft",
          collection_id: collectionId,
          serial: String(edition.serial),
          ask_micronoid: askMicronoid,
          expiry_height: expiryHeight,
        },
        stepKind: "list_nft",
        label: `List #${edition.serial}`,
        onRetry: (msg) => {
          statusBanner = { tone: "warn", text: msg };
        },
      });

      try {
        await confirmDropListingChange(
          collectionId,
          {
            action: "list",
            serial: edition.serial,
            txid,
            receiptHex,
            askMicronoid,
            expiryHeight,
          },
          creatorToken,
        );
      } catch (confirmErr: unknown) {
        const confirmMsg = confirmErr instanceof Error ? confirmErr.message : String(confirmErr);
        throw new Error(
          `Edition #${edition.serial} confirmed on-chain (tx ${txid}), but Launchpad confirm-listing is pending: ${confirmMsg}. Run "Sync Chain" to reconcile.`,
        );
      }
      await loadDetail();
      statusBanner = { tone: "ok", text: `Listed Edition #${edition.serial}.` };
    } catch (err: unknown) {
      statusBanner = {
        tone: "err",
        text: err instanceof Error ? err.message : `Failed to list #${edition.serial}.`,
      };
    } finally {
      creatorActionBusy = null;
    }
  }

  async function handleCreatorCancelListing(edition: DropEditionRecord): Promise<void> {
    if (isWaveRunning) return;
    statusBanner = null;
    try {
      assertCreatorWalletUnlocked();
    } catch (err: unknown) {
      statusBanner = {
        tone: "err",
        text: err instanceof Error ? err.message : "Unlock the creator wallet first.",
      };
      return;
    }
    if (!creatorToken) return;

    creatorActionBusy = edition.serial;
    try {
      const { txid, receiptHex } = await submitNativeIntentWithRetry({
        request: {
          action: "cancel_listing",
          collection_id: collectionId,
          serial: String(edition.serial),
        },
        stepKind: "list_nft",
        label: `Cancel #${edition.serial}`,
        onRetry: (msg) => {
          statusBanner = { tone: "warn", text: msg };
        },
      });

      try {
        await confirmDropListingChange(
          collectionId,
          {
            action: "cancel",
            serial: edition.serial,
            txid,
            receiptHex,
          },
          creatorToken,
        );
      } catch (confirmErr: unknown) {
        const confirmMsg = confirmErr instanceof Error ? confirmErr.message : String(confirmErr);
        throw new Error(
          `Edition #${edition.serial} cancel confirmed on-chain (tx ${txid}), but Launchpad confirm-listing is pending: ${confirmMsg}. Run "Sync Chain" to reconcile.`,
        );
      }
      await loadDetail();
      statusBanner = { tone: "ok", text: `Cancelled listing for Edition #${edition.serial}.` };
    } catch (err: unknown) {
      statusBanner = {
        tone: "err",
        text: err instanceof Error ? err.message : `Failed to cancel #${edition.serial}.`,
      };
    } finally {
      creatorActionBusy = null;
    }
  }

  function phaseClass(phase: DropPhase): string {
    if (phase === "live") return "badge badge-live";
    if (phase === "allowlist") return "badge badge-allowlist";
    if (phase === "upcoming") return "badge badge-upcoming";
    if (phase === "ended") return "badge badge-ended";
    return "badge badge-completed";
  }

  function editionStatusClass(status: DropEditionStatus): string {
    if (status === "listed") return "badge badge-live";
    if (status === "sold") return "badge badge-allowlist";
    if (status === "cancelled") return "badge badge-ended";
    return "badge badge-completed";
  }

  function toggleTraitFilter(traitType: string, value: string): void {
    if (selectedTraits[traitType] === value) {
      const next = { ...selectedTraits };
      delete next[traitType];
      selectedTraits = next;
    } else {
      selectedTraits = { ...selectedTraits, [traitType]: value };
    }
  }

  function formatActivityLabel(type: string): string {
    return type.replaceAll("_", " ");
  }

  function stopTimers(): void {
    if (tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  $effect(() => {
    const id = collectionId;
    creatorToken = getCreatorToken(id);
    if (creatorToken) {
      managerOpen = true;
    }
    if (wavePriceInitializedFor && wavePriceInitializedFor !== id) {
      wavePriceInitializedFor = null;
      waveActionError = null;
    }
  });

  $effect(() => {
    if (!wallet && buyModalOpen && !isBuying && !buyModalDone) {
      buyModalOpen = false;
      buyError = null;
      buyModalStatus = null;
      buyActiveStep = "idle";
      buySnapshotRows = null;
      buySnapshotCount = null;
    }
    if (!wallet && waveModalOpen && !isWaveRunning && !waveModalDone) {
      handleCloseWaveModal();
    }
  });

  $effect(() => {
    const observed = livePhase;
    if (
      lastObservedPhase !== null &&
      observed !== lastObservedPhase &&
      !isBuying &&
      !isWaveRunning &&
      active
    ) {
      lastObservedPhase = observed;
      void loadDetail();
    }
  });

  onMount(() => {
    void loadDetail(undefined, true);
    tickTimer = setInterval(() => {
      tickNowMs = Date.now();
    }, 1000);
    pollTimer = setInterval(() => {
      if (
        active &&
        !isWaveRunning &&
        typeof document !== "undefined" &&
        document.visibilityState === "visible"
      ) {
        void loadDetail();
      }
    }, 20_000);
    return () => stopTimers();
  });

  onDestroy(() => {
    destroyed = true;
    waveStopRequested = true;
    stopTimers();
    if (activeReservation && !isBuying && wallet) {
      void releaseDropReservation(
        collectionId,
        activeReservation.reservationId,
        wallet.address,
      ).catch(() => undefined);
    }
  });
</script>

<div class="detail-root" data-testid="drop-detail-view">
  <div class="detail-nav">
    <button
      type="button"
      class="dd-btn dd-btn-secondary dd-btn-sm"
      data-testid="drop-back-btn"
      onclick={onBack}
    >
      ← All Drops
    </button>

    <div class="nav-actions">
      <button
        type="button"
        class="dd-btn dd-btn-secondary dd-btn-sm"
        data-testid="drop-copy-share-btn"
        onclick={() => void handleCopyShareLink()}
      >
        {copiedShare ? "Copied!" : "Copy Share Link"}
      </button>
      <button
        type="button"
        class="dd-btn dd-btn-secondary dd-btn-sm"
        data-testid="drop-sync-btn"
        disabled={syncing}
        onclick={() => void handleSyncChain()}
      >
        {syncing ? "Syncing…" : "Sync Chain"}
      </button>
      <a
        href={NOIDIUM_NFTS_URL}
        target="_blank"
        rel="noopener noreferrer"
        class="dd-btn dd-btn-secondary dd-btn-sm"
        data-testid="drop-noidium-link"
      >
        Trade on Noidium ↗
      </a>
    </div>
  </div>

  {#if statusBanner}
    <div
      class={`status-bar tone-${statusBanner.tone}`}
      role={statusBanner.tone === "err" ? "alert" : "status"}
      data-testid="drop-status-banner"
    >
      {statusBanner.text}
    </div>
  {/if}

  {#if loading && !drop}
    <div class="panel-card">Loading drop details…</div>
  {:else if errorMessage && !drop}
    <div class="panel-card error-panel" role="alert">
      <p>{errorMessage}</p>
    </div>
  {:else if drop && detail}
    <!-- Hero -->
    <section class="hero-card">
      <div class="hero-media">
        {#if drop.coverImageHash}
          <img
            src={getMediaImageUrl(drop.coverImageHash)}
            alt={drop.name}
            class="hero-img"
          />
        {:else}
          <div class="hero-placeholder" aria-hidden="true">
            <svg viewBox="0 0 64 64" width="68" height="68" fill="none">
              <rect
                x="2"
                y="2"
                width="60"
                height="60"
                rx="12"
                fill="#FFF8E7"
                stroke="#18181B"
                stroke-width="3"
              />
              <path
                d="M32 14L48 46H40L32 29L24 46H16L32 14Z"
                fill="#FF5A5F"
                stroke="#18181B"
                stroke-width="2.5"
                stroke-linejoin="round"
              />
            </svg>
          </div>
        {/if}
      </div>

      <div class="hero-copy">
        <div class="hero-badges">
          <span class={phaseClass(livePhase)} data-testid="drop-detail-phase">
            <span class="badge-dot" aria-hidden="true"></span>
            {livePhase}
          </span>
          {#if isFreeMint}
            <span class="badge badge-zk mono">Free Mint (min)</span>
          {/if}
          {#if drop.allowlistEnabled}
            <span class="badge badge-completed">Allowlist Enabled</span>
          {/if}
          {#if detail.currentHeight !== null}
            <span class="badge badge-completed mono">Block #{detail.currentHeight.toLocaleString("en-US")}</span>
          {/if}
        </div>

        <h2 class="hero-title" data-testid="drop-detail-name">{drop.name}</h2>

        {#if drop.description}
          <p class="hero-desc">{drop.description}</p>
        {/if}

        <div class="hero-meta mono">
          <span>ID: {formatShortAddress(drop.collectionId, 10, 8)}</span>
          <span>Creator: {formatShortAddress(drop.creatorAddress, 8, 6)}</span>
          {#if drop.website}
            <a href={drop.website} target="_blank" rel="noopener noreferrer">Website ↗</a>
          {/if}
        </div>

        <div class="progress-block">
          <div class="progress-meta mono">
            <span data-testid="drop-detail-progress-text">
              {drop.soldCount.toLocaleString("en-US")} / {drop.totalSupply.toLocaleString("en-US")} sold
              · {drop.remainingSupply.toLocaleString("en-US")} left
            </span>
            <span>{soldPct.toFixed(1)}%</span>
          </div>
          <div
            class="progress-track"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={drop.totalSupply}
            aria-valuenow={drop.soldCount}
          >
            <div class="progress-minted" style:width={`${mintedPct}%`}></div>
            <div
              class={["progress-sold", { done: drop.phase === "completed" }]}
              style:width={`${soldPct}%`}
            ></div>
          </div>
          <div class="progress-sub mono">
            <span>{drop.mintedCount} minted</span>
            <span>{drop.listedCount} listed</span>
            <span>
              {drop.maxPerAddress === null ? "Unlimited / wallet" : `Max ${drop.maxPerAddress} / wallet`}
            </span>
            <span>Max {drop.maxPerTx} / tx</span>
          </div>
        </div>

        {#if countdown}
          <div class="countdown-box" data-testid="drop-detail-countdown">
            <span>{countdown.label}</span>
            <strong class="mono">{countdown.formatted}</strong>
          </div>
        {/if}

        {#if unitCost}
          <div class="cost-card" data-testid="drop-cost-breakdown">
            <div class="cost-row">
              <span>Listing price (ask)</span>
              <span class="mono">{formatDropPriceLabel(unitCost.askMicronoid)}</span>
            </div>
            <div class="cost-row">
              <span>Protocol fee credit (v2.1.0, paid to seller)</span>
              <span class="mono">+{formatNoidCompact(unitCost.feeCreditMicronoid)} NOID</span>
            </div>
            <div class="cost-row total">
              <span>Total per NFT (plus network tx fee)</span>
              <span class="mono">{formatNoidCompact(unitCost.totalSellerPaymentMicronoid)} NOID</span>
            </div>
          </div>
        {/if}

        <div class="hero-cta-row">
          <button
            type="button"
            class="dd-btn dd-btn-primary"
            data-testid="drop-open-buy-btn"
            onclick={scrollToBuyPanel}
            disabled={livePhase === "completed" || livePhase === "ended"}
          >
            {livePhase === "upcoming"
              ? "Prepare Wallet"
              : livePhase === "completed"
                ? "Sold Out"
                : `Buy / Mint (${formatDropPriceShort(effectivePriceMicronoid)})`}
          </button>
          <span class="soft-cap-note">
            1 <span class="mono">buy_nft</span> tx per serial · Launchpad caps are app-layer enforced.
          </span>
        </div>
      </div>
    </section>

    <!-- Wallet + Buy Drawer + Eligibility -->
    <div class="two-col">
      <section bind:this={buyPanelEl} class="panel-card" aria-label="Non-custodial buyer checkout" data-testid="drop-buy-panel">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">Non-Custodial Checkout</h3>
            <p class="panel-sub">
              Unlock inside the browser Web Worker only — zero secrets leave your device.
            </p>
          </div>
          <span class={wallet ? "badge badge-live" : "badge badge-completed"}>{wallet ? "Unlocked" : "Locked"}</span>
        </div>

        <div class="wallet-fields">
          <div class="field-row">
            <label class="field">
              <span>Key Mode</span>
              <select
                class="field-input"
                bind:value={walletMode}
                data-testid="drop-wallet-mode"
                disabled={walletBusy || isBuying}
              >
                <option value="master">Master Secret (HD)</option>
                <option value="spend">Direct Spend Secret</option>
              </select>
            </label>

            {#if walletMode === "master"}
              <label class="field">
                <span>Index</span>
                <input
                  type="number"
                  class="field-input mono"
                  min="0"
                  max="99999"
                  bind:value={addressIndexInput}
                  disabled={walletBusy || isBuying}
                />
              </label>
            {/if}
          </div>

          <label class="field">
            <span>32-byte Secret Hex (cleared on unlock)</span>
            <input
              type="password"
              class="field-input mono"
              autocomplete="off"
              spellcheck="false"
              placeholder="0x… or 64 hex chars"
              bind:value={rawSecretHex}
              data-testid="drop-secret-input"
              disabled={walletBusy || isBuying}
            />
          </label>

          <div class="btn-row">
            <button
              type="button"
              class="dd-btn dd-btn-primary dd-btn-sm"
              data-testid="drop-unlock-btn"
              disabled={walletBusy || !rawSecretHex.trim() || isBuying}
              onclick={() => void handleUnlockWallet()}
            >
              {walletBusy ? "Deriving…" : "Unlock Wallet"}
            </button>
            {#if wallet}
              <button
                type="button"
                class="dd-btn dd-btn-danger dd-btn-sm"
                data-testid="drop-lock-btn"
                disabled={isBuying || walletStore.isProving}
                onclick={handleLockWallet}
              >
                Lock &amp; Wipe
              </button>
            {/if}
          </div>

          {#if walletError}
            <p class="inline-err" role="alert">{walletError}</p>
          {/if}

          {#if wallet}
            <div class="addr-pill mono" data-testid="drop-wallet-address">
              {wallet.address}
            </div>
          {/if}
        </div>

        <div class="divider"></div>

        <div class="checkout-fields">
          {#if selectedSerials.length > 0}
            <div class="selected-row">
              <span class="mono">Selected: #{selectedSerials.join(", #")}</span>
              <button
                type="button"
                class="dd-btn dd-btn-secondary dd-btn-xs"
                onclick={() => (selectedSerials = [])}
              >
                Clear
              </button>
            </div>
          {:else}
            <label class="field">
              <span>Quantity (max {maxBuyClamp.maxAllowed})</span>
              <input
                type="number"
                class="field-input mono"
                min="1"
                max={Math.max(1, maxBuyClamp.maxAllowed)}
                bind:value={buyQuantityInput}
                data-testid="drop-buy-quantity"
                disabled={isBuying || maxBuyClamp.maxAllowed === 0}
              />
            </label>
          {/if}

          {#if totalCost}
            <div class="checkout-total mono" data-testid="drop-checkout-total">
              <span>Total ({totalCost.quantity} NFT{totalCost.quantity === 1 ? "" : "s"}):</span>
              <strong>{formatNoidCompact(totalCost.grandTotalMicronoid)} NOID</strong>
            </div>
          {/if}

          {#if selectionOverLimit}
            <p class="inline-err" role="alert" data-testid="drop-selection-limit-error">
              Selected {selectedSerials.length} editions, exceeding allowed limit ({maxBuyClamp.maxAllowed}).
            </p>
          {/if}

          <button
            type="button"
            class="dd-btn dd-btn-primary"
            data-testid="drop-buy-submit-btn"
            disabled={!wallet ||
              isBuying ||
              listedEditions.length === 0 ||
              selectionOverLimit ||
              maxBuyClamp.maxAllowed === 0 ||
              (livePhase !== "live" && livePhase !== "allowlist") ||
              (eligibility !== null && !eligibility.canBuyNow)}
            onclick={handleOpenBuyModal}
          >
            {isBuying
              ? "Purchasing…"
              : livePhase === "upcoming"
                ? "Not Started Yet"
                : livePhase === "completed"
                  ? "Sold Out"
                  : livePhase === "ended"
                    ? "Drop Ended"
                    : `Confirm Buy (${checkoutQuantity})`}
          </button>

          {#if activeReservation}
            <p class="reserve-note mono">
              Active reservation #{activeReservation.serials.join(", #")} until
              {new Date(activeReservation.expiresAt).toLocaleTimeString()}
            </p>
          {/if}

          {#if buyProgress.length > 0}
            <ul class="progress-log mono" data-testid="drop-buy-progress">
              {#each buyProgress as line, i (i)}
                <li>{line}</li>
              {/each}
            </ul>
          {/if}
        </div>
      </section>

      <section class="panel-card" aria-label="Allowlist and wallet eligibility">
        <div class="panel-head">
          <div>
            <h3 class="panel-title">Eligibility &amp; Allowlist Check</h3>
            <p class="panel-sub">
              {detail.allowlistCount > 0
                ? `${detail.allowlistCount} address${detail.allowlistCount === 1 ? "" : "es"} on allowlist.`
                : "Public drop — no allowlist restrictions."}
            </p>
          </div>
        </div>

        <div class="elig-row">
          <input
            type="text"
            class="field-input mono"
            placeholder="o1… wallet address"
            bind:value={eligibilityAddress}
            data-testid="drop-eligibility-input"
          />
          <button
            type="button"
            class="dd-btn dd-btn-secondary dd-btn-sm"
            data-testid="drop-eligibility-btn"
            disabled={eligibilityLoading || !eligibilityAddress.trim()}
            onclick={() => void handleCheckEligibility()}
          >
            {eligibilityLoading ? "Checking…" : "Check"}
          </button>
        </div>

        {#if eligibility}
          <div class="elig-card" data-testid="drop-eligibility-result">
            <div class="elig-head">
              <span class={eligibility.canBuyNow ? "badge badge-live" : "badge badge-ended"}>
                {eligibility.canBuyNow ? "Eligible to Buy" : "Cannot Buy Now"}
              </span>
              {#if eligibility.isAllowlisted}
                <span class="badge badge-zk">Allowlisted</span>
              {/if}
            </div>
            <dl class="kv-list">
              <div class="kv-row">
                <dt>Purchased</dt>
                <dd class="mono">{eligibility.purchasedCount}</dd>
              </div>
              <div class="kv-row">
                <dt>Remaining allowance</dt>
                <dd class="mono">
                  {eligibility.remainingAllowance === null
                    ? "Unlimited"
                    : eligibility.remainingAllowance}
                </dd>
              </div>
              <div class="kv-row">
                <dt>Effective price</dt>
                <dd class="mono">{formatDropPriceLabel(eligibility.effectivePriceMicronoid)}</dd>
              </div>
            </dl>
            {#if eligibility.reason}
              <p class="elig-reason">{eligibility.reason}</p>
            {/if}
          </div>
        {/if}

        <div class="divider"></div>

        <h3 class="panel-title">Recent Activity</h3>
        {#if detail.activity.length === 0}
          <p class="panel-sub">No activity recorded yet.</p>
        {:else}
          <ul class="activity-list" data-testid="drop-activity-list">
            {#each detail.activity.slice(0, 12) as item (item.id)}
              <li class="activity-row">
                <span class="activity-type">{formatActivityLabel(item.type)}</span>
                {#if item.serial}
                  <span class="mono">#{item.serial}</span>
                {/if}
                {#if item.priceMicronoid}
                  <span class="mono accent">{formatNoidCompact(item.priceMicronoid)} NOID</span>
                {/if}
                <span class="activity-time mono">
                  {new Date(item.createdAt).toLocaleTimeString()}
                </span>
              </li>
            {/each}
          </ul>
        {/if}
      </section>
    </div>

    <!-- Creator Manager -->
    <section class="panel-card" aria-label="Creator manager" data-testid="drop-creator-manager">
      <div class="panel-head">
        <div>
          <h3 class="panel-title">Creator Manager</h3>
          <p class="panel-sub">
            Manage settings, allowlist, and listings with your collection creator token.
          </p>
        </div>
        <div class="btn-row">
          {#if creatorToken}
            <button
              type="button"
              class="dd-btn dd-btn-secondary dd-btn-sm"
              onclick={() => (managerOpen = !managerOpen)}
            >
              {managerOpen ? "Collapse" : "Open Manager"}
            </button>
            <button
              type="button"
              class="dd-btn dd-btn-danger dd-btn-sm"
              onclick={handleForgetCreatorToken}
            >
              Forget Token
            </button>
          {/if}
        </div>
      </div>

      {#if !creatorToken}
        <div class="token-row">
          <input
            type="password"
            class="field-input mono"
            placeholder="Paste creator management token"
            bind:value={creatorTokenInput}
            data-testid="drop-creator-token-input"
            disabled={creatorTokenBusy}
          />
          <button
            type="button"
            class="dd-btn dd-btn-secondary dd-btn-sm"
            data-testid="drop-creator-token-save-btn"
            disabled={creatorTokenBusy || !creatorTokenInput.trim()}
            onclick={() => void handleSaveCreatorToken()}
          >
            {creatorTokenBusy ? "Verifying…" : "Unlock Manager"}
          </button>
        </div>
        {#if creatorTokenError}
          <p class="inline-err" role="alert" data-testid="drop-creator-token-error">
            {creatorTokenError}
          </p>
        {/if}
      {:else if managerOpen}
        <div class="manager-grid">
          <label class="field">
            <span>Collection Name</span>
            <input type="text" class="field-input" bind:value={editName} data-testid="drop-manager-name" />
          </label>
          <label class="field">
            <span>Website (HTTPS, optional)</span>
            <input type="url" class="field-input mono" bind:value={editWebsite} data-testid="drop-manager-website" />
          </label>
          <label class="field field-span-full">
            <span>Description (optional)</span>
            <textarea class="field-input" rows="2" bind:value={editDescription} data-testid="drop-manager-description"></textarea>
          </label>
          <label class="field">
            <span>Mint Price (NOID, min 0.000001)</span>
            <input type="text" class="field-input mono" bind:value={editPriceNoid} data-testid="drop-manager-price" />
          </label>
          <label class="field">
            <span>Listing Strategy</span>
            <select class="field-input" bind:value={editListingStrategy}>
              <option value="list_now">List Now (UI-gated)</option>
              <option value="list_when_live">List When Live (strict)</option>
            </select>
          </label>
          <label class="field">
            <span>Start Time (UTC)</span>
            <input type="datetime-local" class="field-input mono" bind:value={editStartAt} />
          </label>
          <label class="field">
            <span>End Time (UTC)</span>
            <input type="datetime-local" class="field-input mono" bind:value={editEndAt} />
          </label>
          <label class="field">
            <span>Max per Address (blank = unlimited)</span>
            <input type="number" class="field-input mono" min="1" bind:value={editMaxPerAddress} />
          </label>
          <label class="field">
            <span>Max per Tx (1–128)</span>
            <input type="number" class="field-input mono" min="1" max="128" bind:value={editMaxPerTx} />
          </label>
          <label class="field">
            <span>Start Height (optional)</span>
            <input type="number" class="field-input mono" min="1" bind:value={editStartHeight} />
          </label>
          <label class="field">
            <span>End Height (optional)</span>
            <input type="number" class="field-input mono" min="1" bind:value={editEndHeight} />
          </label>
          <label class="checkbox-field">
            <input type="checkbox" bind:checked={editAllowlistEnabled} />
            <span>Enable Allowlist phase</span>
          </label>
          <label class="checkbox-field">
            <input type="checkbox" bind:checked={editPublished} />
            <span>Published in Drops directory</span>
          </label>
          {#if editAllowlistEnabled}
            <label class="field">
              <span>Allowlist Start (UTC)</span>
              <input type="datetime-local" class="field-input mono" bind:value={editAllowlistStartAt} />
            </label>
            <label class="field">
              <span>Allowlist Price (NOID, optional)</span>
              <input type="text" class="field-input mono" bind:value={editAllowlistPriceNoid} />
            </label>
          {/if}
        </div>

        <div class="btn-row">
          <button
            type="button"
            class="dd-btn dd-btn-primary dd-btn-sm"
            data-testid="drop-manager-save-btn"
            disabled={managerSaving}
            onclick={() => void handleSaveManagerSettings()}
          >
            {managerSaving ? "Saving…" : "Save Settings"}
          </button>
          <label class="inline-offset">
            <span class="mono">List expiry +blocks:</span>
            <input
              type="number"
              class="field-input mono tiny-input"
              min="10"
              data-testid="drop-list-expiry-offset"
              bind:value={listExpiryOffset}
            />
          </label>
        </div>

        <p class="enforcement-note" data-testid="drop-manager-caps-note">
          Allowlist rules and per-address / per-tx caps are enforced by the Launchpad checkout flow.
          Once a <span class="mono">list_nft</span> listing is live on-chain, the L1 orderbook
          itself is permissionless.
        </p>

        <div class="divider"></div>

        <fieldset class="wave-panel" data-testid="drop-wave-section">
          <legend class="wave-legend">Batch Wave Listing</legend>
          <div class="wave-head">
            <p class="panel-sub">
              List multiple editions sequentially (1 <span class="mono">list_nft</span> tx per serial).
            </p>
            <span class="badge badge-completed mono">
              {waveSelection.eligibleCount} eligible
            </span>
          </div>

          <div class="wave-controls">
            <label class="field">
              <span>Selection Mode</span>
              <select class="field-input" bind:value={waveMode} data-testid="drop-wave-mode">
                <option value="count">Next N eligible</option>
                <option value="range">Serial range</option>
              </select>
            </label>

            {#if waveMode === "count"}
              <label class="field">
                <span>Wave Count (blank = all)</span>
                <input
                  type="text"
                  inputmode="numeric"
                  class="field-input mono"
                  placeholder="All"
                  bind:value={waveCount}
                  data-testid="drop-wave-count"
                />
              </label>
            {:else}
              <label class="field">
                <span>Start Serial</span>
                <input
                  type="number"
                  min="1"
                  class="field-input mono"
                  placeholder="1"
                  bind:value={waveStartSerial}
                  data-testid="drop-wave-start-serial"
                />
              </label>
              <label class="field">
                <span>End Serial</span>
                <input
                  type="number"
                  min="1"
                  class="field-input mono"
                  placeholder={String(drop.totalSupply)}
                  bind:value={waveEndSerial}
                  data-testid="drop-wave-end-serial"
                />
              </label>
            {/if}

            <label class="field">
              <span>Ask Price (NOID)</span>
              <input
                type="text"
                class="field-input mono"
                bind:value={wavePriceNoid}
                data-testid="drop-wave-price"
              />
            </label>
          </div>

          <div class="wave-preset-row">
            <div class="btn-row" role="group" aria-label="Wave count presets">
              <button
                type="button"
                class={["dd-btn dd-btn-xs", waveMode === "count" && waveCount === "10" ? "dd-btn-primary" : "dd-btn-secondary"]}
                data-testid="drop-wave-preset-10"
                onclick={() => setWavePreset("10")}
              >
                10
              </button>
              <button
                type="button"
                class={["dd-btn dd-btn-xs", waveMode === "count" && waveCount === "25" ? "dd-btn-primary" : "dd-btn-secondary"]}
                data-testid="drop-wave-preset-25"
                onclick={() => setWavePreset("25")}
              >
                25
              </button>
              <button
                type="button"
                class={["dd-btn dd-btn-xs", waveMode === "count" && waveCount === "50" ? "dd-btn-primary" : "dd-btn-secondary"]}
                data-testid="drop-wave-preset-50"
                onclick={() => setWavePreset("50")}
              >
                50
              </button>
              <button
                type="button"
                class={["dd-btn dd-btn-xs", waveMode === "count" && waveCount === "all" ? "dd-btn-primary" : "dd-btn-secondary"]}
                data-testid="drop-wave-preset-all"
                onclick={() => setWavePreset("all")}
              >
                All
              </button>
            </div>

            <label class="checkbox-field">
              <input
                type="checkbox"
                bind:checked={waveIncludeCancelled}
                data-testid="drop-wave-include-cancelled"
              />
              <span>Include cancelled</span>
            </label>
          </div>

          {#if waveHasUnsavedSettingsPriceDiff}
            <p class="wave-hint">
              Using explicit wave ask price (defaults to saved drop price
              <span class="mono">{formatNoidCompact(drop.mintPriceMicronoid)} NOID</span>,
              not unsaved Settings edits).
            </p>
          {/if}

          <div class="wave-preview" data-testid="drop-wave-preview">
            <div class="wave-preview-stats mono">
              <span>
                <strong>{waveSelection.serials.length}</strong> edition{waveSelection.serials.length === 1 ? "" : "s"}
              </span>
              <span data-testid="drop-wave-range-preview">{waveSelection.rangeLabel}</span>
              <span data-testid="drop-wave-eta">ETA {waveSelection.estimatedDuration}</span>
              <span>Expiry +{Math.max(10, Math.floor(Number(listExpiryOffset) || 20_000))} blocks</span>
            </div>
            <button
              type="button"
              class="dd-btn dd-btn-primary dd-btn-sm"
              data-testid="drop-wave-open-btn"
              disabled={!wallet || isWaveRunning || creatorActionBusy !== null || waveSelection.serials.length === 0 || !wavePriceState.ok}
              onclick={handleOpenWaveModal}
            >
              {isWaveRunning
                ? "Wave Running…"
                : `Review Wave Listing (${waveSelection.serials.length})`}
            </button>
          </div>

          {#if !wavePriceState.ok}
            <p class="inline-err" role="alert" data-testid="drop-wave-error">
              {wavePriceState.error}
            </p>
          {:else if waveActionError}
            <p class="inline-err" role="alert" data-testid="drop-wave-error">
              {waveActionError}
            </p>
          {:else if waveWalletMismatch && wallet}
            <p class="wave-warn">
              Unlocked wallet (<span class="mono">{formatShortAddress(wallet.address)}</span>)
              does not match creator (<span class="mono">{formatShortAddress(drop.creatorAddress)}</span>).
            </p>
          {/if}
        </fieldset>

        <div class="divider"></div>

        <div class="allowlist-editor">
          <div class="panel-head">
            <span class="panel-sub">Allowlist CSV (`o1...` or `o1...,maxAllocation`)</span>
            <div class="btn-row">
              <select class="field-input tiny-select" bind:value={allowlistMode}>
                <option value="replace">Replace</option>
                <option value="merge">Merge</option>
              </select>
              <button
                type="button"
                class="dd-btn dd-btn-secondary dd-btn-sm"
                disabled={allowlistLoading}
                onclick={() => void handleLoadAllowlist()}
              >
                Load Current
              </button>
              <button
                type="button"
                class="dd-btn dd-btn-primary dd-btn-sm"
                disabled={allowlistLoading}
                onclick={() => void handleSaveAllowlist()}
              >
                Save Allowlist
              </button>
            </div>
          </div>
          <textarea
            class="field-input mono allowlist-textarea"
            rows="3"
            placeholder="o1alice...,2"
            bind:value={allowlistText}
            data-testid="drop-manager-allowlist-textarea"
          ></textarea>
          {#if allowlistPreview}
            <p class="panel-sub mono">
              {allowlistPreview.entries.length} valid
              {#if allowlistPreview.duplicateCount > 0}
                · {allowlistPreview.duplicateCount} dup skipped
              {/if}
              {#if allowlistPreview.invalidLines.length > 0}
                · <span class="err-inline">{allowlistPreview.invalidLines.length} invalid (line {allowlistPreview.invalidLines[0]?.line})</span>
              {/if}
            </p>
          {/if}
        </div>
      {/if}
    </section>

    <!-- Trait Filters & Editions Grid -->
    <section class="panel-card" aria-label="Collection editions">
      <div class="panel-head">
        <div>
          <h3 class="panel-title">Editions ({filteredEditions.length} / {detail.editions.length})</h3>
          <p class="panel-sub">Filter by status or trait rarity. Select listed items to buy.</p>
        </div>
        <div class="btn-row">
          <select class="field-input tiny-select" bind:value={statusFilter} data-testid="drop-edition-status-filter">
            <option value="all">All Status</option>
            <option value="listed">Listed</option>
            <option value="sold">Sold</option>
            <option value="unlisted">Unlisted</option>
            <option value="cancelled">Cancelled</option>
          </select>
          <select class="field-input tiny-select" bind:value={editionSort} data-testid="drop-edition-sort">
            <option value="serial">Sort: Serial</option>
            <option value="rarity">Sort: Rarity Rank</option>
            <option value="price">Sort: Price</option>
          </select>
          {#if hasActiveFilters}
            <button
              type="button"
              class="dd-btn dd-btn-secondary dd-btn-sm"
              data-testid="drop-reset-filters-btn"
              onclick={resetEditionFilters}
            >
              Reset Filters
            </button>
          {/if}
        </div>
      </div>

      {#if traitFilterGroups.length > 0}
        <div class="trait-filters" data-testid="drop-trait-filters">
          {#each traitFilterGroups as trait (trait.traitType)}
            <div class="trait-group">
              <span class="trait-type">{trait.traitType}</span>
              <div class="trait-chips">
                {#each trait.values as v (v.value)}
                  <button
                    type="button"
                    class={["trait-chip", { active: v.activeChip }]}
                    aria-pressed={v.activeChip}
                    data-testid={v.testId}
                    onclick={() => toggleTraitFilter(trait.traitType, v.value)}
                  >
                    <span>{v.value}</span>
                    <span class="mono chip-pct">{v.percent.toFixed(0)}%</span>
                  </button>
                {/each}
              </div>
            </div>
          {/each}
        </div>
      {/if}

      {#if filteredEditions.length === 0}
        <p class="panel-sub">No editions match the active filters.</p>
      {:else}
        <div class="editions-grid" data-testid="drop-editions-grid">
          {#each editionCards as { ed, isSelected, reservedNow } (ed.serial)}
            <article
              class={["edition-card", { selected: isSelected }]}
              data-testid="drop-edition-card"
              data-serial={ed.serial}
              data-edition-status={ed.status}
            >
              <div class="edition-media">
                {#if ed.imageHash}
                  <img
                    src={getMediaImageUrl(ed.imageHash)}
                    alt={ed.name ?? `Edition #${ed.serial}`}
                    loading="lazy"
                  />
                {:else}
                  <div class="edition-placeholder mono">#{ed.serial}</div>
                {/if}
                <span class="serial-badge mono">#{ed.serial}</span>
                {#if ed.rarityRank}
                  <span class="rank-badge mono">Rank #{ed.rarityRank}</span>
                {/if}
              </div>

              <div class="edition-body">
                <div class="edition-head">
                  <span class="edition-name">{ed.name ?? `${drop.name} #${ed.serial}`}</span>
                  <span class={reservedNow && ed.status === "listed" ? "badge badge-upcoming" : editionStatusClass(ed.status)}>
                    {reservedNow && ed.status === "listed" ? "reserved" : ed.status}
                  </span>
                </div>

                {#if ed.attributes.length > 0}
                  <div class="ed-traits">
                    {#each ed.attributes as attr (attr.trait_type)}
                      <span class="ed-trait-tag" title={`${attr.trait_type}: ${attr.value}`}>
                        {attr.value}
                      </span>
                    {/each}
                  </div>
                {/if}

                <div class="edition-price mono">
                  {ed.status === "sold" && ed.soldPriceMicronoid
                    ? `Sold ${formatNoidCompact(ed.soldPriceMicronoid)} NOID`
                    : ed.askMicronoid
                      ? formatDropPriceShort(ed.askMicronoid)
                      : formatDropPriceShort(effectivePriceMicronoid)}
                </div>

                <div class="edition-actions">
                  {#if ed.status === "listed" && !isEditionReservedByOther(ed)}
                    <button
                      type="button"
                      class={["dd-btn dd-btn-xs", isSelected ? "dd-btn-primary" : "dd-btn-secondary"]}
                      data-testid={`drop-select-edition-${ed.serial}`}
                      onclick={() => toggleSerialSelection(ed.serial)}
                    >
                      {isSelected ? "Selected" : "Select"}
                    </button>
                  {/if}

                  {#if creatorToken && (ed.status === "unlisted" || ed.status === "cancelled")}
                    <button
                      type="button"
                      class="dd-btn dd-btn-xs dd-btn-secondary"
                      data-testid={`drop-creator-list-${ed.serial}`}
                      disabled={!wallet || isWaveRunning || creatorActionBusy === ed.serial}
                      onclick={() => void handleCreatorListEdition(ed)}
                    >
                      {creatorActionBusy === ed.serial ? "Listing…" : "List"}
                    </button>
                  {/if}

                  {#if creatorToken && ed.status === "listed"}
                    <button
                      type="button"
                      class="dd-btn dd-btn-xs dd-btn-danger"
                      data-testid={`drop-creator-cancel-${ed.serial}`}
                      disabled={!wallet || isWaveRunning || creatorActionBusy === ed.serial}
                      onclick={() => void handleCreatorCancelListing(ed)}
                    >
                      {creatorActionBusy === ed.serial ? "Cancelling…" : "Cancel"}
                    </button>
                  {/if}
                </div>
              </div>
            </article>
          {/each}
        </div>
      {/if}
    </section>
  {/if}

  <TxApprovalModal
    open={buyModalOpen}
    badge="Review Purchase"
    title="Confirm Drop Purchase"
    rows={buyModalRows}
    steps={buyModalSteps}
    note={buyModalNote}
    confirmLabel={buyModalConfirmLabel}
    cancelLabel="Cancel"
    busy={isBuying}
    statusText={buyModalStatus}
    progressLines={buyProgress}
    error={buyError}
    errorActionLabel="Retry"
    done={buyModalDone}
    doneTitle={buyDoneTitle}
    doneLines={buyDoneLines}
    testId="drop-buy-approval-modal"
    confirmTestId="drop-buy-approve-confirm-btn"
    cancelTestId="drop-buy-approve-cancel-btn"
    onConfirm={() => void handleBuyCheckout()}
    onCancel={handleCloseBuyModal}
  />

  <TxApprovalModal
    open={waveModalOpen}
    badge="Batch Wave Listing"
    title="Review Wave Listing"
    rows={waveModalRows}
    steps={waveModalSteps}
    note={waveModalNote}
    confirmLabel={waveModalConfirmLabel}
    cancelLabel="Cancel"
    busy={isWaveRunning}
    statusText={waveModalStatus}
    progressLines={waveProgress}
    error={waveError}
    errorActionLabel={waveFailedPostConfirm ? "Close & Sync Chain" : undefined}
    done={waveModalDone}
    doneTitle={waveDoneTitle}
    doneLines={waveDoneLines}
    testId="drop-wave-approval-modal"
    confirmTestId="drop-wave-confirm-btn"
    cancelTestId="drop-wave-cancel-btn"
    stopLabel={waveStopRequested ? "Stopping after current tx…" : "Stop after current tx"}
    stopDisabled={waveStopRequested}
    stopTestId="drop-wave-stop-btn"
    onStop={handleStopWave}
    onConfirm={() => {
      if (waveFailedPostConfirm) {
        handleCloseWaveModal();
        void handleSyncChain();
      } else {
        void handleExecuteWave();
      }
    }}
    onCancel={handleCloseWaveModal}
  />
</div>

<style>
  .detail-root {
    display: flex;
    flex-direction: column;
    gap: 1.05rem;
    min-width: 0;
    color: #18181b;
  }

  .detail-nav {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.7rem;
    flex-wrap: wrap;
    min-width: 0;
  }

  .nav-actions,
  .btn-row {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    flex-wrap: wrap;
    min-width: 0;
  }

  /* Sunny Pixel Studio badges */
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.2rem 0.6rem;
    border-radius: 999px;
    border: 2px solid #18181b;
    font-size: 0.72rem;
    font-weight: 700;
    line-height: 1.2;
    white-space: nowrap;
  }

  .badge-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: currentColor;
    flex: none;
  }

  .badge-live {
    background: #facc15;
    color: #18181b;
  }

  .badge-allowlist,
  .badge-zk {
    background: #b026ff;
    color: #ffffff;
  }

  .badge-upcoming {
    background: #38bdf8;
    color: #18181b;
  }

  .badge-completed {
    background: #ffffff;
    color: #18181b;
  }

  .badge-ended {
    background: #ffe4e6;
    color: #9f1239;
  }

  /* Sunny Pixel Studio buttons */
  .dd-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.4rem;
    min-height: 2.35rem;
    padding: 0 0.95rem;
    border-radius: 10px;
    border: 2px solid #18181b;
    font-size: 0.85rem;
    font-weight: 700;
    cursor: pointer;
    box-shadow: 2px 2px 0 #18181b;
    text-decoration: none;
    transition: transform 110ms ease, box-shadow 110ms ease, background-color 120ms ease;
    white-space: nowrap;
  }

  .dd-btn:hover:not(:disabled) {
    transform: translate(-1px, -1px);
    box-shadow: 3px 3px 0 #18181b;
    text-decoration: none;
  }

  .dd-btn:active:not(:disabled) {
    transform: translate(1px, 1px);
    box-shadow: 1px 1px 0 #18181b;
  }

  .dd-btn:disabled {
    opacity: 0.55;
    cursor: not-allowed;
    box-shadow: none;
  }

  .dd-btn-sm {
    min-height: 2.05rem;
    padding: 0 0.78rem;
    font-size: 0.8rem;
  }

  .dd-btn-xs {
    min-height: 1.72rem;
    padding: 0 0.56rem;
    font-size: 0.72rem;
    border-radius: 8px;
  }

  .dd-btn-primary {
    background: #ff5a5f;
    color: #ffffff;
  }

  .dd-btn-primary:hover:not(:disabled) {
    background: #e6484d;
  }

  .dd-btn-secondary {
    background: #ffffff;
    color: #18181b;
  }

  .dd-btn-secondary:hover:not(:disabled) {
    background: #fff8e7;
  }

  .dd-btn-danger {
    background: #fef2f2;
    color: #991b1b;
  }

  .dd-btn-danger:hover:not(:disabled) {
    background: #fee2e2;
  }

  /* Status banners */
  .status-bar {
    padding: 0.65rem 0.9rem;
    border-radius: 12px;
    border: 2px solid #18181b;
    box-shadow: 2px 2px 0 #18181b;
    background: #fff8e7;
    font-size: 0.84rem;
    font-weight: 600;
    color: #18181b;
    overflow-wrap: anywhere;
  }

  .status-bar.tone-ok {
    background: #dcfce7;
    color: #14532d;
  }

  .status-bar.tone-warn {
    background: #fef9c3;
    color: #713f12;
  }

  .status-bar.tone-err {
    background: #fef2f2;
    color: #991b1b;
  }

  /* Hero card */
  .hero-card {
    display: grid;
    grid-template-columns: minmax(220px, 320px) minmax(0, 1fr);
    gap: 1.35rem;
    padding: 1.3rem;
    background-color: #fff8e7;
    background-image: radial-gradient(rgba(24, 24, 27, 0.08) 1px, transparent 1px);
    background-size: 16px 16px;
    border: 2px solid #18181b;
    border-radius: 16px;
    box-shadow: 3px 3px 0 #18181b;
    min-width: 0;
  }

  .hero-media {
    aspect-ratio: 1 / 1;
    border-radius: 14px;
    border: 2px solid #18181b;
    box-shadow: 3px 3px 0 #18181b;
    overflow: hidden;
    background: #ffffff;
  }

  .hero-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
    image-rendering: pixelated;
  }

  .hero-placeholder {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    background: #fffdf7;
  }

  .hero-copy {
    display: flex;
    flex-direction: column;
    gap: 0.72rem;
    min-width: 0;
  }

  .hero-badges {
    display: flex;
    align-items: center;
    gap: 0.42rem;
    flex-wrap: wrap;
  }

  .hero-title {
    margin: 0;
    font-size: clamp(1.35rem, 2.5vw, 1.75rem);
    font-weight: 800;
    letter-spacing: -0.025em;
    color: #18181b;
  }

  .hero-desc {
    margin: 0;
    font-size: 0.9rem;
    color: #52525b;
    line-height: 1.5;
  }

  .hero-meta {
    display: flex;
    gap: 0.4rem 0.9rem;
    flex-wrap: wrap;
    font-size: 0.75rem;
    color: #52525b;
    overflow-wrap: anywhere;
  }

  .hero-meta a {
    color: #0284c7;
    font-weight: 700;
  }

  .progress-block {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
  }

  .progress-meta,
  .progress-sub {
    display: flex;
    justify-content: space-between;
    gap: 0.6rem;
    flex-wrap: wrap;
    font-size: 0.76rem;
    font-weight: 600;
    color: #18181b;
  }

  .progress-sub {
    justify-content: flex-start;
    gap: 0.25rem 0.75rem;
    font-size: 0.72rem;
    font-weight: 500;
    color: #52525b;
  }

  .progress-sub span {
    white-space: nowrap;
  }

  .progress-track {
    position: relative;
    height: 12px;
    border-radius: 999px;
    background: #ffffff;
    border: 2px solid #18181b;
    overflow: hidden;
  }

  .progress-minted {
    position: absolute;
    inset: 0 auto 0 0;
    background: #bae6fd;
  }

  .progress-sold {
    position: absolute;
    inset: 0 auto 0 0;
    background: #ff5a5f;
    border-radius: 999px;
  }

  .progress-sold.done {
    background: #0284c7;
  }

  .countdown-box {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.52rem 0.8rem;
    border-radius: 10px;
    background: #e0f2fe;
    border: 2px solid #18181b;
    font-size: 0.84rem;
    font-weight: 600;
    color: #18181b;
  }

  .countdown-box strong {
    color: #0369a1;
  }

  .cost-card {
    display: flex;
    flex-direction: column;
    gap: 0.34rem;
    padding: 0.72rem 0.85rem;
    border-radius: 10px;
    background: #ffffff;
    border: 2px solid #18181b;
    font-size: 0.81rem;
  }

  .cost-row {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.2rem 0.75rem;
    color: #52525b;
  }

  .cost-row .mono {
    white-space: nowrap;
    margin-left: auto;
    color: #18181b;
    font-weight: 600;
  }

  .cost-row.total {
    padding-top: 0.36rem;
    border-top: 2px dashed #d4d4d8;
    color: #18181b;
    font-weight: 800;
  }

  .hero-cta-row {
    display: flex;
    align-items: center;
    gap: 0.8rem;
    flex-wrap: wrap;
    margin-top: auto;
  }

  .soft-cap-note {
    font-size: 0.75rem;
    color: #52525b;
  }

  .enforcement-note {
    margin: 0;
    font-size: 0.75rem;
    color: #52525b;
    line-height: 1.45;
  }

  /* Two-column layout */
  .two-col {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 1.05rem;
    min-width: 0;
  }

  .panel-card {
    display: flex;
    flex-direction: column;
    gap: 0.82rem;
    padding: 1.15rem;
    background: #ffffff;
    border: 2px solid #18181b;
    border-radius: 16px;
    box-shadow: 3px 3px 0 #18181b;
    min-width: 0;
  }

  .error-panel {
    background: #fef2f2;
    color: #991b1b;
    font-weight: 600;
  }

  .panel-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 0.75rem;
    flex-wrap: wrap;
    min-width: 0;
  }

  .panel-title {
    margin: 0;
    font-size: 1.02rem;
    font-weight: 800;
    color: #18181b;
  }

  .panel-sub {
    margin: 0.16rem 0 0;
    font-size: 0.82rem;
    color: #52525b;
  }

  .wallet-fields,
  .checkout-fields {
    display: flex;
    flex-direction: column;
    gap: 0.58rem;
  }

  .field-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 100px;
    gap: 0.5rem;
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    font-size: 0.78rem;
    font-weight: 700;
    color: #18181b;
    min-width: 0;
  }

  .field-input {
    width: 100%;
    min-height: 2.15rem;
    padding: 0.35rem 0.65rem;
    border-radius: 10px;
    border: 2px solid #18181b;
    background: #fffdf7;
    color: #18181b;
    font-size: 0.83rem;
    font-weight: 500;
    min-width: 0;
  }

  .field-input::placeholder {
    color: #52525b;
  }

  .tiny-select {
    width: auto;
    min-height: 2.05rem;
  }

  .tiny-input {
    width: 92px;
    min-height: 1.95rem;
  }

  .inline-offset {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    font-size: 0.75rem;
    font-weight: 600;
    color: #52525b;
  }

  .inline-err {
    margin: 0;
    font-size: 0.8rem;
    font-weight: 600;
    color: #991b1b;
  }

  .addr-pill {
    padding: 0.42rem 0.65rem;
    border-radius: 10px;
    background: #fff8e7;
    border: 2px solid #18181b;
    font-size: 0.73rem;
    font-weight: 600;
    color: #18181b;
    word-break: break-all;
  }

  .divider {
    height: 2px;
    background: #f4f4f5;
    border-radius: 999px;
  }

  .selected-row,
  .checkout-total {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    font-size: 0.84rem;
    color: #18181b;
  }

  .reserve-note {
    margin: 0;
    font-size: 0.74rem;
    font-weight: 600;
    color: #0369a1;
  }

  .progress-log {
    margin: 0;
    padding: 0.6rem 0.75rem 0.6rem 1.45rem;
    border-radius: 10px;
    background: #fff8e7;
    border: 2px solid #18181b;
    font-size: 0.73rem;
    color: #18181b;
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    overflow-wrap: anywhere;
  }

  .elig-row,
  .token-row {
    display: flex;
    gap: 0.5rem;
    align-items: center;
    flex-wrap: wrap;
    min-width: 0;
  }

  .elig-row .field-input,
  .token-row .field-input {
    flex: 1;
    min-width: 0;
  }

  .field-span-full {
    grid-column: 1 / -1;
  }

  .err-inline {
    color: #991b1b;
    font-weight: 700;
  }

  .elig-card {
    padding: 0.75rem;
    border-radius: 12px;
    background: #fff8e7;
    border: 2px solid #18181b;
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .elig-head {
    display: flex;
    gap: 0.4rem;
    flex-wrap: wrap;
  }

  .kv-list {
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
  }

  .kv-row {
    display: flex;
    justify-content: space-between;
    gap: 0.5rem;
    font-size: 0.8rem;
  }

  .kv-row dt {
    color: #52525b;
    font-weight: 600;
  }

  .kv-row dd {
    margin: 0;
    color: #18181b;
    font-weight: 700;
  }

  .elig-reason {
    margin: 0;
    font-size: 0.76rem;
    font-weight: 600;
    color: #713f12;
  }

  .activity-list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 0.38rem;
  }

  .activity-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.45rem;
    font-size: 0.78rem;
    color: #52525b;
    padding: 0.4rem 0.6rem;
    border-radius: 8px;
    background: #fff8e7;
    border: 1.5px solid #18181b;
  }

  .activity-type {
    text-transform: capitalize;
    font-weight: 700;
    color: #18181b;
  }

  .accent {
    color: #0369a1;
    font-weight: 700;
  }

  .activity-time {
    margin-left: auto;
    font-size: 0.71rem;
    color: #52525b;
  }

  .manager-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 190px), 1fr));
    gap: 0.65rem;
  }

  .checkbox-field {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    font-size: 0.82rem;
    font-weight: 600;
    color: #18181b;
  }

  .allowlist-editor {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .allowlist-textarea {
    resize: vertical;
  }

  .wave-panel {
    margin: 0;
    padding: 0.85rem;
    border-radius: 12px;
    border: 2px solid #18181b;
    background: #fff8e7;
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
    min-width: 0;
  }

  .wave-legend {
    padding: 0 0.45rem;
    font-size: 0.82rem;
    font-weight: 800;
    color: #18181b;
  }

  .wave-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    flex-wrap: wrap;
  }

  .wave-controls {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 155px), 1fr));
    gap: 0.6rem;
  }

  .wave-preset-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.65rem;
    flex-wrap: wrap;
  }

  .wave-preview {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.65rem;
    flex-wrap: wrap;
    padding: 0.55rem 0.72rem;
    border-radius: 10px;
    border: 1.5px solid #18181b;
    background: #ffffff;
  }

  .wave-preview-stats {
    display: flex;
    align-items: center;
    gap: 0.4rem 0.85rem;
    flex-wrap: wrap;
    font-size: 0.76rem;
    color: #18181b;
  }

  .wave-hint {
    margin: 0;
    font-size: 0.74rem;
    color: #52525b;
    line-height: 1.4;
  }

  .wave-warn {
    margin: 0;
    font-size: 0.76rem;
    font-weight: 600;
    color: #713f12;
  }

  /* Trait filters */
  .trait-filters {
    display: flex;
    flex-direction: column;
    gap: 0.58rem;
    padding: 0.78rem;
    border-radius: 12px;
    background: #fff8e7;
    border: 2px solid #18181b;
  }

  .trait-group {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
  }

  .trait-type {
    font-size: 0.74rem;
    font-weight: 800;
    color: #18181b;
    min-width: 92px;
  }

  .trait-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 0.34rem;
  }

  .trait-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.32rem;
    padding: 0.22rem 0.55rem;
    border-radius: 8px;
    border: 1.5px solid #18181b;
    background: #ffffff;
    color: #18181b;
    font-size: 0.73rem;
    font-weight: 600;
    cursor: pointer;
    transition: background-color 110ms ease;
  }

  .trait-chip:hover {
    background: #e0f2fe;
  }

  .trait-chip.active {
    background: #38bdf8;
    color: #18181b;
    box-shadow: 2px 2px 0 #18181b;
  }

  .chip-pct {
    color: #52525b;
    font-weight: 600;
  }

  .trait-chip.active .chip-pct {
    color: #18181b;
  }

  /* Editions grid */
  .editions-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 185px), 1fr));
    gap: 0.82rem;
    min-width: 0;
  }

  .edition-card {
    display: flex;
    flex-direction: column;
    min-width: 0;
    background: #ffffff;
    border: 2px solid #18181b;
    border-radius: 14px;
    box-shadow: 2px 2px 0 #18181b;
    overflow: hidden;
  }

  .edition-card.selected {
    border-color: #0284c7;
    box-shadow: 0 0 0 2px #38bdf8, 3px 3px 0 #18181b;
  }

  .edition-media {
    position: relative;
    aspect-ratio: 1 / 1;
    background: #fff8e7;
    border-bottom: 2px solid #18181b;
  }

  .edition-media img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
    image-rendering: pixelated;
  }

  .edition-placeholder {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    color: #52525b;
    font-weight: 700;
  }

  .serial-badge,
  .rank-badge {
    position: absolute;
    top: 0.42rem;
    padding: 0.12rem 0.42rem;
    border-radius: 6px;
    border: 1.5px solid #18181b;
    font-size: 0.68rem;
    font-weight: 700;
  }

  .serial-badge {
    left: 0.42rem;
    background: #ffffff;
    color: #18181b;
  }

  .rank-badge {
    right: 0.42rem;
    background: #facc15;
    color: #18181b;
  }

  .edition-body {
    padding: 0.68rem;
    display: flex;
    flex-direction: column;
    gap: 0.42rem;
    flex: 1;
    min-width: 0;
  }

  .edition-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.35rem;
    min-width: 0;
  }

  .edition-name {
    font-size: 0.82rem;
    font-weight: 800;
    color: #18181b;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .ed-traits {
    display: flex;
    flex-wrap: wrap;
    gap: 0.24rem;
  }

  .ed-trait-tag {
    padding: 0.1rem 0.38rem;
    border-radius: 5px;
    background: #fff8e7;
    border: 1px solid #18181b;
    font-size: 0.66rem;
    font-weight: 600;
    color: #18181b;
  }

  .edition-price {
    font-size: 0.8rem;
    color: #18181b;
    font-weight: 700;
  }

  .edition-actions {
    margin-top: auto;
    display: flex;
    gap: 0.32rem;
    flex-wrap: wrap;
  }

  @media (max-width: 860px) {
    .hero-card,
    .two-col {
      grid-template-columns: 1fr;
    }

    .hero-media {
      max-width: 320px;
      width: 100%;
    }
  }

  @media (max-width: 560px) {
    .hero-card,
    .panel-card {
      padding: 0.95rem;
    }

    .field-row {
      grid-template-columns: 1fr;
    }

    .elig-row,
    .token-row {
      flex-direction: column;
      align-items: stretch;
    }
  }
</style>
