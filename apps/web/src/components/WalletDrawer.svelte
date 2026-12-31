<script lang="ts">
  import { onDestroy } from "svelte";
  import { formatNoidCompact } from "@pylon-launchpad/shared";
  import { formatMicronoidToNoid, parseNoidToMicronoid, wipeBytes } from "../lib/launch/wallet";
  import {
    computeMaxSendableMicronoid,
    fetchFeeEstimateDetailed,
    generateQrMatrix,
    isValidParanoidAddress,
    makeLocalFeeEstimate,
    prepareTransferOperation,
    provePreparedTransfer,
    submitAndPollTxIntent,
    submitTransferNft,
    validateAddressRemote,
    walletStore,
    type GeneratedWalletBackup,
    type PreparedTransferReview,
    type SubmitTransferResult,
    type TransferNftResult,
    type TransferNftStage,
    type VerifiedCollectionGroup,
    type VerifiedNftItem,
    type WalletMode,
    type WalletTab,
  } from "../lib/wallet";

  const TABS: Array<{ id: WalletTab; label: string; testId: string }> = [
    { id: "receive", label: "Receive", testId: "wallet-tab-receive" },
    { id: "send", label: "Send", testId: "wallet-tab-send" },
    { id: "nfts", label: "NFTs", testId: "wallet-tab-nfts" },
  ];

  let dialogEl: HTMLDialogElement | null = $state(null);
  let sheetEl: HTMLDivElement | null = $state(null);
  let pressedOutsideDialog = false;

  // --- Locked / Onboarding state ---
  let authPanel = $state<"import" | "generate">("import");
  let importMode = $state<WalletMode>("master");
  let importIndex = $state(0);
  let importSecret = $state("");
  let showImportSecret = $state(false);
  let importTouched = $state(false);
  let generateMode = $state<WalletMode>("master");
  let generateIndex = $state(0);
  let authBusy = $state(false);
  let authError = $state<string | null>(null);

  // One-time backup warning state (cleared from memory & DOM as soon as confirmed or locked)
  let pendingBackup = $state<GeneratedWalletBackup | null>(null);
  let backupConfirmed = $state(false);

  // --- Unlocked header HD switcher ---
  let switchIndexInput = $state(0);
  let switchBusy = $state(false);
  let switchError = $state<string | null>(null);

  // --- Accessible copy helper ---
  let copiedKey = $state<string | null>(null);
  let copyFailedKey = $state<string | null>(null);
  let copyAnnouncement = $state("");
  let lastAnnouncement = "";
  let copyTimer: ReturnType<typeof setTimeout> | null = null;

  // --- Send NOID tab state ---
  let sendRecipient = $state("");
  let sendAmount = $state("");
  let sendRecipientTouched = $state(false);
  let sendAmountTouched = $state(false);
  let sendRecipientError = $state<string | null>(null);
  let sendAmountError = $state<string | null>(null);
  let sendGeneralError = $state<string | null>(null);
  let sendValidating = $state(false);
  let sendPreparing = $state(false);
  let sendMaxBusy = $state(false);
  let sendReview = $state<PreparedTransferReview | null>(null);
  let sendStage = $state<"idle" | "proving" | "submitting" | "confirming">("idle");
  let sendResult = $state<SubmitTransferResult | null>(null);

  // --- NFTs tab state ---
  let nftFilter = $state<"all" | "collections" | "listed">("all");
  let nftSearch = $state("");
  let selectedCollectionFilter = $state<string | null>(null);
  let brokenImages = $state<Record<string, boolean>>({});
  let inspectedNft = $state<VerifiedNftItem | null>(null);

  // --- NFT transfer flow ---
  let nftRecipient = $state("");
  let nftRecipientTouched = $state(false);
  let nftRecipientError = $state<string | null>(null);
  let nftReviewReady = $state(false);
  let nftEstimatedFee = $state<string | null>(null);
  let nftValidating = $state(false);
  let nftTransferError = $state<string | null>(null);
  let nftTransferStage = $state<TransferNftStage | null>(null);
  let nftTransferResult = $state<TransferNftResult | null>(null);

  // Derived QR path (zero {@html}, crisp SVG modules)
  let qrData = $derived.by(() => {
    const addr = walletStore.address;
    if (!addr) return null;
    try {
      const matrix = generateQrMatrix(addr);
      const margin = 4;
      const total = matrix.size + margin * 2;
      const parts: string[] = [];
      for (let r = 0; r < matrix.size; r += 1) {
        const row = matrix.modules[r];
        if (!row) continue;
        for (let c = 0; c < matrix.size; c += 1) {
          if (row[c]) {
            parts.push(`M${c + margin},${r + margin}h1v1h-1z`);
          }
        }
      }
      return { total, path: parts.join("") };
    } catch {
      return null;
    }
  });

  // Filtered NFTs & collections
  let normalizedSearch = $derived(nftSearch.trim().toLowerCase());

  let filteredNfts = $derived.by(() => {
    return walletStore.nfts.filter((item) => {
      if (nftFilter === "listed" && !item.listed) return false;
      if (selectedCollectionFilter && item.collectionId !== selectedCollectionFilter) {
        return false;
      }
      if (!normalizedSearch) return true;
      const name = (item.name ?? "").toLowerCase();
      const col = item.collectionId.toLowerCase();
      const serial = item.serial.toLowerCase();
      const traits = item.attributes
        .map((a) => `${a.trait_type} ${a.value}`.toLowerCase())
        .join(" ");
      return (
        name.includes(normalizedSearch) ||
        col.includes(normalizedSearch) ||
        serial.includes(normalizedSearch) ||
        traits.includes(normalizedSearch)
      );
    });
  });

  let filteredCollections = $derived.by<VerifiedCollectionGroup[]>(() => {
    if (!normalizedSearch && !selectedCollectionFilter) {
      return walletStore.collections;
    }
    const groups: VerifiedCollectionGroup[] = [];
    for (const col of walletStore.collections) {
      if (selectedCollectionFilter && col.collectionId !== selectedCollectionFilter) continue;
      if (!normalizedSearch) {
        groups.push(col);
        continue;
      }
      const colMatch =
        col.collectionId.toLowerCase().includes(normalizedSearch) ||
        (col.name ?? "").toLowerCase().includes(normalizedSearch);
      const itemMatch = col.items.some(
        (item) =>
          (item.name ?? "").toLowerCase().includes(normalizedSearch) ||
          item.serial.toLowerCase().includes(normalizedSearch),
      );
      if (colMatch || itemMatch) groups.push(col);
    }
    return groups;
  });

  let displayBalanceText = $derived.by(() => {
    try {
      return `${formatNoidCompact(walletStore.balanceMicronoid.toString(10))} NOID`;
    } catch {
      return `${walletStore.balanceFormatted} NOID`;
    }
  });

  let displaySpendableText = $derived.by(() => {
    try {
      return `${formatNoidCompact(walletStore.spendableBalanceMicronoid.toString(10))} NOID`;
    } catch {
      return `${walletStore.spendableBalanceFormatted} NOID`;
    }
  });

  let hasLockedBalanceDiff = $derived(
    walletStore.balanceMicronoid !== walletStore.spendableBalanceMicronoid,
  );

  let sendStageLabel = $derived.by(() => {
    if (sendStage === "proving") return "Generating zero-knowledge proof in browser…";
    if (sendStage === "submitting") return "Broadcasting transfer to network…";
    if (sendStage === "confirming") return "Waiting for network confirmation…";
    return "";
  });

  let nftStageLabel = $derived.by(() => {
    if (nftTransferStage === "preparing") return "Preparing NFT transfer…";
    if (nftTransferStage === "retrying") return "Chain moved ahead, refreshing and retrying…";
    if (nftTransferStage === "proving") return "Generating zero-knowledge proof in browser…";
    if (nftTransferStage === "submitting") return "Broadcasting transfer to network…";
    if (nftTransferStage === "confirming") return "Waiting for network confirmation…";
    return "";
  });

  // Keep native <dialog> synchronized with walletStore.open
  $effect(() => {
    const shouldOpen = walletStore.open;
    const dlg = dialogEl;
    if (!dlg) return;
    if (shouldOpen && !dlg.open) {
      dlg.showModal();
      if (walletStore.unlocked && !pendingBackup) {
        switchIndexInput = walletStore.addressIndex;
        void walletStore.refreshAll();
      }
    } else if (!shouldOpen && dlg.open) {
      dlg.close();
    }
  });

  // Keep HD index input synced with active address index
  $effect(() => {
    switchIndexInput = walletStore.addressIndex;
  });

  // Clear local UI state if locked externally
  $effect(() => {
    if (!walletStore.unlocked && !pendingBackup) {
      resetSendState();
      resetNftInspectState();
      switchError = null;
    }
  });

  function formatShort(value: string, head = 8, tail = 6): string {
    return value.length > head + tail + 2 ? `${value.slice(0, head)}…${value.slice(-tail)}` : value;
  }

  function formatMicronoidSafe(value: string | null | undefined): string {
    if (!value) return "0";
    try {
      return formatMicronoidToNoid(value);
    } catch {
      return value;
    }
  }

  function nftKey(item: VerifiedNftItem): string {
    return `${item.collectionId}:${item.serial}`;
  }

  function nftDisplayName(item: VerifiedNftItem): string {
    return item.name ?? `Edition #${item.serial}`;
  }

  function collectionDisplayName(col: VerifiedCollectionGroup): string {
    return col.name ?? `Collection ${formatShort(col.collectionId, 8, 6)}`;
  }

  function announceCopy(message: string): void {
    let next = message;
    if (next === lastAnnouncement) next += "\u00A0";
    lastAnnouncement = next;
    copyAnnouncement = "";
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        copyAnnouncement = next;
      });
    } else {
      copyAnnouncement = next;
    }
  }

  function legacyCopyText(text: string): boolean {
    if (typeof document === "undefined") return false;
    const prevFocus = document.activeElement as HTMLElement | null;
    const field = document.createElement("textarea");
    field.value = text;
    field.setAttribute("readonly", "");
    field.style.cssText = "position:fixed;inset-block-start:0;opacity:0";
    document.body.append(field);
    field.select();
    try {
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      field.remove();
      prevFocus?.focus?.({ preventScroll: true });
    }
  }

  async function copyText(key: string, text: string): Promise<void> {
    if (!text) return;
    if (copyTimer) clearTimeout(copyTimer);
    copiedKey = null;
    copyFailedKey = null;

    let ok = false;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      } else {
        ok = legacyCopyText(text);
      }
    } catch {
      ok = legacyCopyText(text);
    }

    if (ok) {
      copiedKey = key;
      announceCopy("Copied");
    } else {
      copyFailedKey = key;
      announceCopy("Copy failed");
    }

    copyTimer = setTimeout(() => {
      copiedKey = null;
      copyFailedKey = null;
      copyAnnouncement = "";
    }, 2000);
  }

  function handleDialogCancel(event: Event): void {
    event.preventDefault();
    walletStore.closeWallet();
  }

  function isPointOutsideSheet(event: PointerEvent): boolean {
    if (!sheetEl) return false;
    const rect = sheetEl.getBoundingClientRect();
    return (
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
    );
  }

  function handleDialogPointerDown(event: PointerEvent): void {
    pressedOutsideDialog = isPointOutsideSheet(event);
  }

  function handleDialogPointerUp(event: PointerEvent): void {
    if (pressedOutsideDialog && isPointOutsideSheet(event)) {
      walletStore.closeWallet();
    }
    pressedOutsideDialog = false;
  }

  function handleTabKeydown(event: KeyboardEvent, index: number): void {
    if (walletStore.isProving) return;
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % TABS.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + TABS.length) % TABS.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = TABS.length - 1;

    if (nextIndex !== null) {
      event.preventDefault();
      const target = TABS[nextIndex];
      if (target) {
        walletStore.setActiveTab(target.id);
        const btn = document.getElementById(`wallet-tabpanel-trigger-${target.id}`);
        btn?.focus();
      }
    }
  }

  // --- Locked actions ---
  async function handleImportSubmit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    importTouched = true;
    authError = null;
    const raw = importSecret.trim();
    if (!raw) {
      authError = "Enter your 64-character recovery key.";
      return;
    }

    authBusy = true;
    // Clear input immediately so the raw hex does not linger in DOM state.
    importSecret = "";
    showImportSecret = false;
    try {
      const idx = importMode === "master" ? Number(importIndex) : 0;
      await walletStore.unlockWithSecret(raw, importMode, idx);
      importTouched = false;
      pendingBackup = null;
      backupConfirmed = false;
      void walletStore.refreshAll();
    } catch (err: unknown) {
      authError = err instanceof Error ? err.message : "Could not unlock wallet.";
    } finally {
      authBusy = false;
    }
  }

  async function handleGenerateSubmit(): Promise<void> {
    authError = null;
    authBusy = true;
    importSecret = "";
    showImportSecret = false;
    try {
      const idx = generateMode === "master" ? Number(generateIndex) : 0;
      const backup = await walletStore.generateWallet(generateMode, idx);
      backupConfirmed = false;
      pendingBackup = backup;
    } catch (err: unknown) {
      authError = err instanceof Error ? err.message : "Could not generate a new wallet.";
    } finally {
      authBusy = false;
    }
  }

  function handleDownloadBackup(): void {
    if (!pendingBackup || typeof document === "undefined") return;
    const shortAddr = formatShort(pendingBackup.address, 8, 6).replace(/[^a-zA-Z0-9]/g, "");
    const lines = [
      "Pylon Launchpad — Parano1d Non-Custodial Wallet Backup",
      "=====================================================",
      "",
      "KEEP THIS FILE PRIVATE AND OFFLINE.",
      "Anyone with this recovery key can spend your NOID and NFTs.",
      "",
      `Address:       ${pendingBackup.address}`,
      `Key Mode:      ${pendingBackup.mode === "master" ? "Master Key (HD)" : "Direct Spend Key"}`,
      ...(pendingBackup.mode === "master" ? [`Address Index: ${pendingBackup.addressIndex}`] : []),
      `Recovery Key:  ${pendingBackup.secretHex}`,
      "",
      `Generated:     ${new Date().toISOString()}`,
    ];
    const blob = new Blob([lines.join("\n")], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `paranoid-wallet-${shortAddr || "backup"}.txt`;
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  function handleDismissBackup(): void {
    if (!backupConfirmed) return;
    pendingBackup = null;
    backupConfirmed = false;
    walletStore.setActiveTab("receive");
    void walletStore.refreshAll();
  }

  async function handleSwitchAddress(): Promise<void> {
    if (walletStore.isProving || walletStore.mode !== "master") return;
    switchError = null;
    const target = Number(switchIndexInput);
    if (!Number.isInteger(target) || target < 0 || target > 99_999) {
      switchError = "Index must be between 0 and 99,999.";
      return;
    }
    if (target === walletStore.addressIndex) return;
    switchBusy = true;
    try {
      await walletStore.switchAddressIndex(target);
      resetSendState();
      resetNftInspectState();
      void walletStore.refreshAll();
    } catch (err: unknown) {
      switchError = err instanceof Error ? err.message : "Could not switch address.";
    } finally {
      switchBusy = false;
    }
  }

  function handleLockAndWipe(): void {
    if (walletStore.isProving) return;
    pendingBackup = null;
    backupConfirmed = false;
    importSecret = "";
    showImportSecret = false;
    authError = null;
    switchError = null;
    resetSendState();
    resetNftInspectState();
    walletStore.lockAndWipe();
  }

  // --- Send NOID helpers ---
  function resetSendState(): void {
    sendRecipient = "";
    sendAmount = "";
    sendRecipientTouched = false;
    sendAmountTouched = false;
    sendRecipientError = null;
    sendAmountError = null;
    sendGeneralError = null;
    sendReview = null;
    sendStage = "idle";
    sendResult = null;
  }

  function startNewTransfer(): void {
    sendAmount = "";
    sendAmountTouched = false;
    sendAmountError = null;
    sendGeneralError = null;
    sendReview = null;
    sendStage = "idle";
    sendResult = null;
  }

  function validateSendRecipientLocal(value: string): string | null {
    const trimmed = value.trim();
    if (!trimmed) return "Enter a recipient address starting with o1.";
    if (!isValidParanoidAddress(trimmed)) {
      return "Enter a valid Parano1d address (o1…).";
    }
    return null;
  }

  function validateSendAmountLocal(value: string): string | null {
    const trimmed = value.trim();
    if (!trimmed) return "Enter an amount in NOID.";
    try {
      const micro = BigInt(parseNoidToMicronoid(trimmed));
      if (walletStore.spendableBalanceMicronoid > 0n && micro > walletStore.spendableBalanceMicronoid) {
        return `Amount exceeds spendable balance (${displaySpendableText}).`;
      }
      return null;
    } catch (err: unknown) {
      return err instanceof Error ? err.message : "Enter a valid positive amount.";
    }
  }

  async function handleSendRecipientBlur(): Promise<void> {
    sendRecipientTouched = true;
    const localErr = validateSendRecipientLocal(sendRecipient);
    sendRecipientError = localErr;
    if (localErr) return;

    sendValidating = true;
    try {
      const result = await validateAddressRemote(sendRecipient.trim());
      if (!result.valid) {
        sendRecipientError = result.error ?? "Recipient address is not valid.";
      } else {
        sendRecipientError = null;
      }
    } finally {
      sendValidating = false;
    }
  }

  function handleSendAmountBlur(): void {
    sendAmountTouched = true;
    sendAmountError = validateSendAmountLocal(sendAmount);
  }

  async function handleSetMaxAmount(): Promise<void> {
    if (!walletStore.unlocked || sendMaxBusy || walletStore.isProving) return;
    sendGeneralError = null;
    sendAmountError = null;
    sendMaxBusy = true;
    try {
      if (walletStore.slots.length === 0) {
        await walletStore.refreshBalance();
      }
      let growthPrice = 0n;
      try {
        const feeInfo = await fetchFeeEstimateDetailed(Math.max(1, walletStore.slots.length), 1);
        growthPrice = BigInt(feeInfo.growthPriceMicronoid);
      } catch {
        // Use consensus base formula if node fee breakdown is unavailable.
      }
      const maxRes = computeMaxSendableMicronoid({
        slots: walletStore.slots,
        estimateFee: (nIn, nOut) => makeLocalFeeEstimate(nIn, nOut, growthPrice),
      });
      if (maxRes.maxSendableMicronoid <= 0n) {
        sendAmountError = "Not enough spendable NOID to cover the network fee.";
        return;
      }
      sendAmount = formatMicronoidToNoid(maxRes.maxSendableMicronoid.toString(10));
      sendAmountTouched = true;
      sendAmountError = null;
    } catch (err: unknown) {
      sendGeneralError =
        err instanceof Error ? err.message : "Could not calculate maximum sendable amount.";
    } finally {
      sendMaxBusy = false;
    }
  }

  async function handleReviewTransfer(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (!walletStore.address || walletStore.isProving) return;
    sendRecipientTouched = true;
    sendAmountTouched = true;
    sendGeneralError = null;
    sendResult = null;

    const localRecErr = validateSendRecipientLocal(sendRecipient);
    const localAmtErr = validateSendAmountLocal(sendAmount);
    sendRecipientError = localRecErr;
    sendAmountError = localAmtErr;
    if (localRecErr || localAmtErr) return;

    sendPreparing = true;
    try {
      const addrCheck = await validateAddressRemote(sendRecipient.trim());
      if (!addrCheck.valid || !addrCheck.address) {
        sendRecipientError = addrCheck.error ?? "Recipient address is not valid.";
        return;
      }

      if (walletStore.slots.length === 0) {
        await walletStore.refreshBalance();
      }
      const amountMicro = BigInt(parseNoidToMicronoid(sendAmount.trim()));
      const review = await prepareTransferOperation({
        sender: walletStore.address,
        recipient: addrCheck.address,
        amountMicronoid: amountMicro,
        slots: walletStore.slots,
      });
      sendReview = review;
    } catch (err: unknown) {
      sendGeneralError = err instanceof Error ? err.message : "Could not prepare transfer review.";
    } finally {
      sendPreparing = false;
    }
  }

  async function handleConfirmSend(): Promise<void> {
    if (!sendReview || walletStore.isProving) return;
    sendGeneralError = null;
    const review = sendReview;
    const auth = walletStore.getWalletAuthParams();
    if (!auth) {
      sendGeneralError = "Wallet is locked. Unlock your wallet to send.";
      return;
    }

    try {
      const outcome = await walletStore.withProving("Proving NOID transfer…", async () => {
        sendStage = "proving";
        const proved = await provePreparedTransfer({
          operation: review.operation,
          auth,
        });
        sendStage = "submitting";
        return await submitAndPollTxIntent({
          authorizedIntentHex: proved.authorizedIntentHex,
          expectedTxid: proved.txid,
          provingMs: proved.provingMs,
          maxAttempts: 15,
          pollIntervalMs: 1200,
          onStatus: (status) => {
            if (status === "polling") sendStage = "confirming";
          },
        });
      });

      sendResult = outcome;
      sendReview = null;
      sendStage = "idle";
      void walletStore.refreshAll();
    } catch (err: unknown) {
      sendStage = "idle";
      sendGeneralError = err instanceof Error ? err.message : "Transfer could not be completed.";
    } finally {
      wipeBytes(auth.secret);
    }
  }

  // --- NFT Inspect & Transfer helpers ---
  function resetNftInspectState(): void {
    inspectedNft = null;
    nftRecipient = "";
    nftRecipientTouched = false;
    nftRecipientError = null;
    nftReviewReady = false;
    nftEstimatedFee = null;
    nftTransferError = null;
    nftTransferStage = null;
    nftTransferResult = null;
  }

  function openNftDetail(item: VerifiedNftItem): void {
    inspectedNft = item;
    nftRecipient = "";
    nftRecipientTouched = false;
    nftRecipientError = null;
    nftReviewReady = false;
    nftEstimatedFee = null;
    nftTransferError = null;
    nftTransferStage = null;
    nftTransferResult = null;
  }

  async function handleNftReview(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (!inspectedNft || walletStore.isProving) return;
    nftRecipientTouched = true;
    nftTransferError = null;
    const localErr = validateSendRecipientLocal(nftRecipient);
    nftRecipientError = localErr;
    if (localErr) return;

    nftValidating = true;
    try {
      const check = await validateAddressRemote(nftRecipient.trim());
      if (!check.valid || !check.address) {
        nftRecipientError = check.error ?? "Recipient address is not valid.";
        return;
      }
      nftRecipient = check.address;
      try {
        const fee = await fetchFeeEstimateDetailed(1, 2);
        nftEstimatedFee = fee.feeMicronoid;
      } catch {
        nftEstimatedFee = makeLocalFeeEstimate(1, 2).feeMicronoid;
      }
      nftReviewReady = true;
    } finally {
      nftValidating = false;
    }
  }

  async function handleConfirmNftSend(): Promise<void> {
    if (!inspectedNft || !nftReviewReady || walletStore.isProving) return;
    const auth = walletStore.getWalletAuthParams();
    if (!auth) {
      nftTransferError = "Wallet is locked. Unlock your wallet to transfer.";
      return;
    }

    nftTransferError = null;
    try {
      const target = inspectedNft;
      const result = await walletStore.withProving("Proving NFT transfer…", async () => {
        return await submitTransferNft({
          collectionId: target.collectionId,
          serial: target.serial,
          recipient: nftRecipient.trim(),
          auth,
          pollAttempts: 15,
          pollIntervalMs: 1200,
          onProgress: (stage) => {
            nftTransferStage = stage;
          },
        });
      });
      nftTransferResult = result;
      nftTransferStage = null;
      nftReviewReady = false;
      void walletStore.refreshAll();
    } catch (err: unknown) {
      nftTransferStage = null;
      nftTransferError = err instanceof Error ? err.message : "Could not transfer NFT.";
    } finally {
      wipeBytes(auth.secret);
    }
  }

  onDestroy(() => {
    if (copyTimer) clearTimeout(copyTimer);
    pendingBackup = null;
    importSecret = "";
  });
</script>

<dialog
  bind:this={dialogEl}
  class="wallet-dialog"
  data-testid="wallet-drawer"
  aria-labelledby="wallet-drawer-title"
  aria-modal="true"
  oncancel={handleDialogCancel}
  onpointerdown={handleDialogPointerDown}
  onpointerup={handleDialogPointerUp}
>
  <div bind:this={sheetEl} class="drawer-sheet">
    <!-- Accessible live region for copy feedback -->
    <div class="sr-only" role="status" aria-live="polite">{copyAnnouncement}</div>

    <div class="mobile-handle" aria-hidden="true"></div>

    <!-- Drawer Top Bar -->
    <header class="drawer-header">
      <div class="drawer-brand">
        <span class="drawer-badge" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none">
            <rect
              x="2.5"
              y="5.5"
              width="19"
              height="13"
              rx="3"
              fill="#FACC15"
              stroke="#18181B"
              stroke-width="2"
            />
            <path
              d="M15.5 12H21.5"
              stroke="#18181B"
              stroke-width="2"
              stroke-linecap="round"
            />
            <circle cx="15.5" cy="12" r="1.5" fill="#18181B" />
          </svg>
        </span>
        <div>
          <h2 id="wallet-drawer-title" class="drawer-title">Wallet</h2>
          <p class="drawer-subtitle">Non-custodial · Browser-only keys</p>
        </div>
      </div>

      <button
        type="button"
        class="btn btn-ghost icon-btn"
        data-testid="wallet-close-btn"
        aria-label="Close wallet drawer"
        onclick={() => walletStore.closeWallet()}
      >
        <svg viewBox="0 0 20 20" width="18" height="18" fill="none" aria-hidden="true">
          <path
            d="M5 5L15 15M15 5L5 15"
            stroke="currentColor"
            stroke-width="2.2"
            stroke-linecap="round"
          />
        </svg>
      </button>
    </header>

    <div class="drawer-body">
      <!-- ONE-TIME BACKUP WARNING PANEL (after generating) -->
      {#if pendingBackup}
        <section class="panel backup-panel" data-testid="wallet-backup-panel" aria-labelledby="backup-title">
          <div class="warning-callout">
            <span class="pill pill-yellow">Save Recovery Key</span>
            <h3 id="backup-title" class="section-title">Write this down before continuing</h3>
            <p class="section-copy">
              This key lives only in your browser memory and is never saved on any server. Once you
              leave this screen, we will clear it from view.
            </p>
          </div>

          <div class="meta-row">
            <span class="field-label">Address</span>
            <code class="mono addr-chip">{formatShort(pendingBackup.address, 10, 8)}</code>
          </div>

          <div class="field-group">
            <span class="field-label">
              {pendingBackup.mode === "master"
                ? `Master Recovery Key (HD #${pendingBackup.addressIndex})`
                : "Direct Spend Recovery Key"}
            </span>
            <code class="mono secret-box" data-testid="wallet-backup-secret">
              {pendingBackup.secretHex}
            </code>
          </div>

          <div class="action-pair">
            <button
              type="button"
              class={["btn btn-secondary copy-action-btn", { "copy-action-done": copiedKey === "backup-key" }]}
              data-testid="wallet-backup-copy-btn"
              onclick={() => void copyText("backup-key", pendingBackup?.secretHex ?? "")}
            >
              {#if copiedKey === "backup-key"}
                Copied Key
              {:else if copyFailedKey === "backup-key"}
                Copy Failed
              {:else}
                Copy Key
              {/if}
            </button>
            <button
              type="button"
              class="btn"
              data-testid="wallet-backup-download-btn"
              onclick={handleDownloadBackup}
            >
              Download .txt
            </button>
          </div>

          <label class="checkbox-card">
            <input
              type="checkbox"
              bind:checked={backupConfirmed}
              data-testid="wallet-backup-confirm-checkbox"
            />
            <span>I saved my recovery key somewhere safe</span>
          </label>

          <button
            type="button"
            class="btn btn-primary full-width"
            data-testid="wallet-backup-continue-btn"
            disabled={!backupConfirmed}
            onclick={handleDismissBackup}
          >
            Continue to Wallet
          </button>
        </section>

      <!-- LOCKED STATE -->
      {:else if !walletStore.unlocked}
        <section class="locked-view">
          <div class="auth-switcher" role="tablist" aria-label="Unlock wallet options">
            <button
              type="button"
              role="tab"
              aria-selected={authPanel === "import"}
              class={["seg-btn", { "seg-btn-active": authPanel === "import" }]}
              onclick={() => {
                authPanel = "import";
                authError = null;
              }}
            >
              Import Wallet
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={authPanel === "generate"}
              class={["seg-btn", { "seg-btn-active": authPanel === "generate" }]}
              onclick={() => {
                authPanel = "generate";
                authError = null;
              }}
            >
              Generate New
            </button>
          </div>

          {#if authError}
            <div class="alert-box alert-err" role="alert" data-testid="wallet-auth-error">
              {authError}
            </div>
          {/if}

          {#if authPanel === "import"}
            <form class="panel form-stack" onsubmit={handleImportSubmit} novalidate>
              <div class="field-group">
                <label class="field-label" for="wallet-import-mode">Key Mode</label>
                <select
                  id="wallet-import-mode"
                  class="input-control"
                  bind:value={importMode}
                  data-testid="wallet-import-mode"
                  disabled={authBusy}
                >
                  <option value="master">Master Key (HD addresses)</option>
                  <option value="spend">Direct Spend Key</option>
                </select>
              </div>

              {#if importMode === "master"}
                <div class="field-group">
                  <label class="field-label" for="wallet-import-index">Address Index (0–99,999)</label>
                  <input
                    id="wallet-import-index"
                    type="number"
                    min="0"
                    max="99999"
                    step="1"
                    class="input-control mono"
                    bind:value={importIndex}
                    data-testid="wallet-import-index"
                    disabled={authBusy}
                  />
                </div>
              {/if}

              <div class="field-group">
                <div class="label-row">
                  <label class="field-label" for="wallet-import-secret">Recovery Key (64 hex chars)</label>
                  <button
                    type="button"
                    class="text-toggle"
                    data-testid="wallet-import-reveal-btn"
                    onclick={() => {
                      showImportSecret = !showImportSecret;
                    }}
                  >
                    {showImportSecret ? "Hide" : "Show"}
                  </button>
                </div>
                <input
                  id="wallet-import-secret"
                  type={showImportSecret ? "text" : "password"}
                  autocomplete="off"
                  spellcheck="false"
                  placeholder="Enter 64 hexadecimal characters"
                  class={["input-control mono", { "input-invalid": importTouched && !importSecret.trim() }]}
                  bind:value={importSecret}
                  data-testid="wallet-import-secret"
                  aria-invalid={importTouched && !importSecret.trim() ? "true" : "false"}
                  disabled={authBusy}
                />
                <span class="field-hint">
                  Cleared from this input as soon as your wallet unlocks.
                </span>
              </div>

              <button
                type="submit"
                class="btn btn-primary full-width"
                data-testid="wallet-import-btn"
                disabled={authBusy}
              >
                {authBusy ? "Unlocking…" : "Import Wallet"}
              </button>
            </form>
          {:else}
            <div class="panel form-stack">
              <p class="section-copy">
                Create a brand-new Parano1d wallet directly inside your browser. No account, no
                email, and nothing stored on our servers.
              </p>

              <div class="field-group">
                <label class="field-label" for="wallet-generate-mode">Key Mode</label>
                <select
                  id="wallet-generate-mode"
                  class="input-control"
                  bind:value={generateMode}
                  data-testid="wallet-generate-mode"
                  disabled={authBusy}
                >
                  <option value="master">Master Key (multiple HD addresses)</option>
                  <option value="spend">Direct Spend Key (single address)</option>
                </select>
              </div>

              {#if generateMode === "master"}
                <div class="field-group">
                  <label class="field-label" for="wallet-generate-index">Starting Address Index</label>
                  <input
                    id="wallet-generate-index"
                    type="number"
                    min="0"
                    max="99999"
                    step="1"
                    class="input-control mono"
                    bind:value={generateIndex}
                    disabled={authBusy}
                  />
                </div>
              {/if}

              <button
                type="button"
                class="btn btn-primary full-width"
                data-testid="wallet-generate-btn"
                disabled={authBusy}
                onclick={() => void handleGenerateSubmit()}
              >
                {authBusy ? "Generating…" : "Generate New Wallet"}
              </button>
            </div>
          {/if}

          <div class="privacy-note">
            <strong>Private by design:</strong> Signing and zero-knowledge proofs run locally in
            a Web Worker. Locking wipes your key from memory right away.
          </div>
        </section>

      <!-- UNLOCKED STATE -->
      {:else}
        <section class="account-card" aria-label="Active wallet summary">
          <div class="account-top">
            <div class="account-id">
              <span
                class="addr-pill mono"
                title={walletStore.address ?? ""}
                data-testid="wallet-active-address"
              >
                {walletStore.shortAddress}
              </span>
              <span class="pill pill-sky">
                {walletStore.mode === "master" ? `HD #${walletStore.addressIndex}` : "Spend"}
              </span>
            </div>

            <div class="account-actions">
              <button
                type="button"
                class="btn btn-ghost btn-compact"
                data-testid="wallet-refresh-btn"
                title="Refresh balance and NFTs"
                aria-label="Refresh balance and NFTs"
                disabled={walletStore.isProving || walletStore.balanceLoading || walletStore.holdingsLoading}
                onclick={() => void walletStore.refreshAll()}
              >
                {walletStore.balanceLoading || walletStore.holdingsLoading ? "…" : "↻"}
              </button>
              <button
                type="button"
                class="btn btn-lock btn-compact"
                data-testid="wallet-lock-btn"
                disabled={walletStore.isProving}
                onclick={handleLockAndWipe}
              >
                Lock &amp; Wipe
              </button>
            </div>
          </div>

          <div class="balance-block">
            <span class="field-label">Balance</span>
            <div class="balance-value mono" data-testid="wallet-balance">
              {#if walletStore.balanceLoading && walletStore.balanceMicronoid === 0n}
                Loading…
              {:else}
                {displayBalanceText}
              {/if}
            </div>
            {#if hasLockedBalanceDiff}
              <span class="field-hint mono">Spendable: {displaySpendableText}</span>
            {/if}
            {#if walletStore.balanceError}
              <span class="field-error">{walletStore.balanceError}</span>
            {/if}
          </div>

          {#if walletStore.mode === "master"}
            <div class="hd-switcher">
              <label class="hd-label" for="wallet-hd-index">Address #</label>
              <input
                id="wallet-hd-index"
                type="number"
                min="0"
                max="99999"
                step="1"
                class="input-control mono hd-input"
                bind:value={switchIndexInput}
                data-testid="wallet-hd-index-input"
                disabled={walletStore.isProving || switchBusy}
              />
              <button
                type="button"
                class="btn btn-compact"
                data-testid="wallet-hd-switch-btn"
                disabled={walletStore.isProving || switchBusy || Number(switchIndexInput) === walletStore.addressIndex}
                onclick={() => void handleSwitchAddress()}
              >
                {switchBusy ? "…" : "Switch"}
              </button>
            </div>
            {#if switchError}
              <p class="field-error">{switchError}</p>
            {/if}
          {/if}

          {#if walletStore.isProving}
            <div class="proving-banner" role="status" data-testid="wallet-proving-banner">
              <span class="spinner" aria-hidden="true"></span>
              <span>{walletStore.provingLabel ?? "Proving in browser…"}</span>
            </div>
          {/if}
        </section>

        <!-- Unlocked Tabs -->
        <div class="tab-bar" role="tablist" aria-label="Wallet sections">
          {#each TABS as tab, idx (tab.id)}
            <button
              type="button"
              role="tab"
              id={`wallet-tabpanel-trigger-${tab.id}`}
              data-testid={tab.testId}
              class={["tab-btn", { "tab-btn-active": walletStore.activeTab === tab.id }]}
              aria-selected={walletStore.activeTab === tab.id}
              aria-controls={`wallet-tabpanel-${tab.id}`}
              tabindex={walletStore.activeTab === tab.id ? 0 : -1}
              disabled={walletStore.isProving}
              onclick={() => walletStore.setActiveTab(tab.id)}
              onkeydown={(e) => handleTabKeydown(e, idx)}
            >
              {tab.label}
              {#if tab.id === "nfts" && walletStore.nfts.length > 0}
                <span class="tab-count mono">{walletStore.nfts.length}</span>
              {/if}
            </button>
          {/each}
        </div>

        <!-- RECEIVE TAB -->
        {#if walletStore.activeTab === "receive"}
          <div
            id="wallet-tabpanel-receive"
            role="tabpanel"
            aria-labelledby="wallet-tabpanel-trigger-receive"
            class="panel tab-panel"
          >
            <div class="qr-frame">
              {#if qrData}
                <svg
                  data-testid="wallet-qr-svg"
                  viewBox={`0 0 ${qrData.total} ${qrData.total}`}
                  class="qr-svg"
                  role="img"
                  aria-label="QR code for your wallet address"
                  shape-rendering="crispEdges"
                >
                  <title>Parano1d wallet address QR code</title>
                  <rect width={qrData.total} height={qrData.total} fill="#ffffff" />
                  <path d={qrData.path} fill="#18181b" />
                </svg>
              {:else}
                <div class="qr-fallback">QR unavailable</div>
              {/if}
            </div>

            <div class="field-group">
              <span class="field-label">Your Parano1d Address</span>
              <code class="mono addr-full" data-testid="wallet-receive-address">
                {walletStore.address}
              </code>
            </div>

            <button
              type="button"
              class={["btn btn-secondary copy-action-btn full-width", { "copy-action-done": copiedKey === "receive-addr" }]}
              data-testid="wallet-copy-address-btn"
              onclick={() => void copyText("receive-addr", walletStore.address ?? "")}
            >
              {#if copiedKey === "receive-addr"}
                ✓ Address Copied
              {:else if copyFailedKey === "receive-addr"}
                Copy Failed
              {:else}
                Copy Address
              {/if}
            </button>

            <div class="privacy-note">
              <strong>Non-custodial reminder:</strong> Keep your recovery key backed up offline.
              Anyone with that key controls funds sent to this address.
            </div>
          </div>

        <!-- SEND TAB -->
        {:else if walletStore.activeTab === "send"}
          <div
            id="wallet-tabpanel-send"
            role="tabpanel"
            aria-labelledby="wallet-tabpanel-trigger-send"
            class="panel tab-panel"
          >
            {#if sendResult}
              <div class="result-card" data-testid="wallet-send-result">
                <div class="result-head">
                  <span class={["pill", sendResult.confirmed ? "pill-ok" : "pill-warn"]}>
                    {sendResult.confirmed ? "Confirmed" : "Submitted"}
                  </span>
                  {#if sendResult.height}
                    <span class="field-hint mono">Block #{sendResult.height.toLocaleString("en-US")}</span>
                  {/if}
                </div>

                <h3 class="section-title">
                  {sendResult.confirmed ? "Transfer confirmed!" : "Transfer submitted"}
                </h3>

                <div class="field-group">
                  <span class="field-label">Transaction ID</span>
                  <code class="mono addr-full" data-testid="wallet-send-txid">
                    {sendResult.txid}
                  </code>
                </div>

                <div class="action-pair">
                  <button
                    type="button"
                    class={["btn btn-secondary copy-action-btn", { "copy-action-done": copiedKey === "send-txid" }]}
                    onclick={() => void copyText("send-txid", sendResult?.txid ?? "")}
                  >
                    {copiedKey === "send-txid" ? "✓ Copied" : "Copy TXID"}
                  </button>
                  <button
                    type="button"
                    class="btn btn-primary"
                    data-testid="wallet-send-another-btn"
                    onclick={startNewTransfer}
                  >
                    Send Another
                  </button>
                </div>
              </div>

            {:else if sendReview}
              <div class="review-card" data-testid="wallet-send-review">
                <div class="review-head">
                  <span class="pill pill-purple">Review Transfer</span>
                  {#if sendReview.pageCount > 1}
                    <span class="pill mono">{sendReview.pageCount} pages</span>
                  {/if}
                </div>

                <dl class="kv-grid">
                  <div class="kv-row">
                    <dt>Recipient</dt>
                    <dd class="mono" title={sendReview.recipient}>
                      {formatShort(sendReview.recipient, 10, 8)}
                    </dd>
                  </div>
                  <div class="kv-row">
                    <dt>Amount</dt>
                    <dd class="mono">{formatMicronoidSafe(sendReview.amountMicronoid)} NOID</dd>
                  </div>
                  <div class="kv-row">
                    <dt>Inputs / Outputs</dt>
                    <dd class="mono">{sendReview.inputCount} in · {sendReview.outputCount} out</dd>
                  </div>
                  <div class="kv-row">
                    <dt>Network Fee</dt>
                    <dd class="mono">{formatMicronoidSafe(sendReview.feeMicronoid)} NOID</dd>
                  </div>
                  <div class="kv-row">
                    <dt>Change Back</dt>
                    <dd class="mono">{formatMicronoidSafe(sendReview.changeMicronoid)} NOID</dd>
                  </div>
                  <div class="kv-row kv-total">
                    <dt>Total Spent</dt>
                    <dd class="mono">{formatMicronoidSafe(sendReview.netSpendMicronoid)} NOID</dd>
                  </div>
                </dl>

                {#if sendGeneralError}
                  <div class="alert-box alert-err" role="alert">{sendGeneralError}</div>
                {/if}

                {#if walletStore.isProving && sendStageLabel}
                  <div class="proving-banner" role="status">
                    <span class="spinner" aria-hidden="true"></span>
                    <span>{sendStageLabel}</span>
                  </div>
                {/if}

                <div class="action-pair">
                  <button
                    type="button"
                    class="btn"
                    disabled={walletStore.isProving}
                    onclick={() => {
                      sendReview = null;
                      sendGeneralError = null;
                    }}
                  >
                    Back
                  </button>
                  <button
                    type="button"
                    class="btn btn-primary"
                    data-testid="wallet-send-confirm-btn"
                    disabled={walletStore.isProving}
                    onclick={() => void handleConfirmSend()}
                  >
                    {walletStore.isProving ? "Proving…" : "Prove & Send"}
                  </button>
                </div>
              </div>

            {:else}
              <form class="form-stack" onsubmit={handleReviewTransfer} novalidate>
                <div class="field-group">
                  <label class="field-label" for="wallet-send-recipient-input">Recipient Address</label>
                  <input
                    id="wallet-send-recipient-input"
                    type="text"
                    autocomplete="off"
                    spellcheck="false"
                    placeholder="o1…"
                    class={[
                      "input-control mono",
                      { "input-invalid": sendRecipientTouched && Boolean(sendRecipientError) },
                    ]}
                    bind:value={sendRecipient}
                    data-testid="wallet-send-recipient"
                    aria-invalid={sendRecipientTouched && sendRecipientError ? "true" : "false"}
                    aria-describedby={sendRecipientTouched && sendRecipientError
                      ? "wallet-send-recipient-err"
                      : undefined}
                    onblur={() => void handleSendRecipientBlur()}
                    oninput={() => {
                      if (sendRecipientError) {
                        sendRecipientError = validateSendRecipientLocal(sendRecipient);
                      }
                    }}
                    disabled={sendPreparing || walletStore.isProving}
                  />
                  {#if sendValidating}
                    <span class="field-hint">Checking address…</span>
                  {/if}
                  {#if sendRecipientTouched && sendRecipientError}
                    <span
                      id="wallet-send-recipient-err"
                      class="field-error"
                      data-testid="wallet-send-recipient-error"
                    >
                      {sendRecipientError}
                    </span>
                  {/if}
                </div>

                <div class="field-group">
                  <div class="label-row">
                    <label class="field-label" for="wallet-send-amount-input">Amount (NOID)</label>
                    <button
                      type="button"
                      class="max-chip"
                      data-testid="wallet-send-max-btn"
                      disabled={sendMaxBusy || sendPreparing || walletStore.isProving}
                      onclick={() => void handleSetMaxAmount()}
                    >
                      {sendMaxBusy ? "…" : "MAX"}
                    </button>
                  </div>
                  <input
                    id="wallet-send-amount-input"
                    type="text"
                    inputmode="decimal"
                    autocomplete="off"
                    placeholder="0.00"
                    class={[
                      "input-control mono",
                      { "input-invalid": sendAmountTouched && Boolean(sendAmountError) },
                    ]}
                    bind:value={sendAmount}
                    data-testid="wallet-send-amount"
                    aria-invalid={sendAmountTouched && sendAmountError ? "true" : "false"}
                    aria-describedby={sendAmountTouched && sendAmountError
                      ? "wallet-send-amount-err"
                      : undefined}
                    onblur={handleSendAmountBlur}
                    oninput={() => {
                      if (sendAmountError) {
                        sendAmountError = validateSendAmountLocal(sendAmount);
                      }
                    }}
                    disabled={sendPreparing || walletStore.isProving}
                  />
                  <span class="field-hint mono">Available: {displaySpendableText}</span>
                  {#if sendAmountTouched && sendAmountError}
                    <span
                      id="wallet-send-amount-err"
                      class="field-error"
                      data-testid="wallet-send-amount-error"
                    >
                      {sendAmountError}
                    </span>
                  {/if}
                </div>

                {#if sendGeneralError}
                  <div class="alert-box alert-err" role="alert" data-testid="wallet-send-error">
                    {sendGeneralError}
                  </div>
                {/if}

                <button
                  type="submit"
                  class="btn btn-primary full-width"
                  data-testid="wallet-send-review-btn"
                  disabled={sendPreparing || sendValidating || walletStore.isProving}
                >
                  {sendPreparing ? "Preparing Review…" : "Review Transfer"}
                </button>
              </form>
            {/if}
          </div>

        <!-- NFTS TAB -->
        {:else}
          <div
            id="wallet-tabpanel-nfts"
            role="tabpanel"
            aria-labelledby="wallet-tabpanel-trigger-nfts"
            class="panel tab-panel"
          >
            {#if inspectedNft}
              <div class="nft-detail" data-testid="wallet-nft-detail">
                <button
                  type="button"
                  class="btn btn-ghost btn-compact back-link"
                  disabled={walletStore.isProving}
                  onclick={resetNftInspectState}
                >
                  ← Back to NFTs
                </button>

                <div class="nft-detail-media">
                  {#if inspectedNft.imageUrl && !brokenImages[nftKey(inspectedNft)]}
                    <img
                      src={inspectedNft.imageUrl}
                      alt={nftDisplayName(inspectedNft)}
                      class="nft-detail-img"
                      onerror={() => {
                        if (inspectedNft) {
                          brokenImages = { ...brokenImages, [nftKey(inspectedNft)]: true };
                        }
                      }}
                    />
                  {:else}
                    <div class="nft-fallback-art" aria-hidden="true">
                      <svg viewBox="0 0 64 64" width="64" height="64" fill="none">
                        <rect x="4" y="4" width="56" height="56" rx="12" fill="#FFF8E7" stroke="#18181B" stroke-width="3" />
                        <path d="M32 16L46 44H39L32 29L25 44H18L32 16Z" fill="#FF5A5F" stroke="#18181B" stroke-width="2.5" stroke-linejoin="round" />
                      </svg>
                    </div>
                  {/if}
                </div>

                <div class="nft-detail-meta">
                  <div class="nft-detail-head">
                    <h3 class="section-title">{nftDisplayName(inspectedNft)}</h3>
                    {#if inspectedNft.listed}
                      <span class="pill pill-yellow">
                        Listed · {formatMicronoidSafe(inspectedNft.askMicronoid)} NOID
                      </span>
                    {/if}
                  </div>
                  <p class="field-hint mono">
                    Collection {formatShort(inspectedNft.collectionId, 8, 6)} · Serial #{inspectedNft.serial}
                  </p>
                  {#if inspectedNft.description}
                    <p class="section-copy">{inspectedNft.description}</p>
                  {/if}
                  {#if inspectedNft.attributes.length > 0}
                    <div class="trait-grid">
                      {#each inspectedNft.attributes as attr (`${attr.trait_type}-${attr.value}`)}
                        <div class="trait-chip">
                          <span class="trait-label">{attr.trait_type}</span>
                          <span class="trait-val">{attr.value}</span>
                        </div>
                      {/each}
                    </div>
                  {/if}
                </div>

                {#if nftTransferResult}
                  <div class="result-card" data-testid="wallet-nft-send-result">
                    <span class={["pill", nftTransferResult.confirmed ? "pill-ok" : "pill-warn"]}>
                      {nftTransferResult.confirmed ? "NFT Transferred" : "Transfer Submitted"}
                    </span>
                    <div class="field-group">
                      <span class="field-label">Transaction ID</span>
                      <code class="mono addr-full" data-testid="wallet-nft-send-txid">
                        {nftTransferResult.txid}
                      </code>
                    </div>
                    <button
                      type="button"
                      class="btn btn-primary full-width"
                      onclick={resetNftInspectState}
                    >
                      Back to Gallery
                    </button>
                  </div>
                {:else if inspectedNft.listed}
                  <div class="privacy-note">
                    This edition is currently listed for sale. Cancel its listing before sending it
                    to another address.
                  </div>
                {:else if nftReviewReady}
                  <div class="review-card" data-testid="wallet-nft-review">
                    <span class="pill pill-purple">Confirm NFT Transfer</span>
                    <dl class="kv-grid">
                      <div class="kv-row">
                        <dt>Edition</dt>
                        <dd class="mono">#{inspectedNft.serial}</dd>
                      </div>
                      <div class="kv-row">
                        <dt>Recipient</dt>
                        <dd class="mono" title={nftRecipient}>{formatShort(nftRecipient, 10, 8)}</dd>
                      </div>
                      <div class="kv-row kv-total">
                        <dt>Est. Fee</dt>
                        <dd class="mono">{formatMicronoidSafe(nftEstimatedFee)} NOID</dd>
                      </div>
                    </dl>

                    {#if nftTransferError}
                      <div class="alert-box alert-err" role="alert">{nftTransferError}</div>
                    {/if}

                    {#if walletStore.isProving && nftStageLabel}
                      <div class="proving-banner" role="status">
                        <span class="spinner" aria-hidden="true"></span>
                        <span>{nftStageLabel}</span>
                      </div>
                    {/if}

                    <div class="action-pair">
                      <button
                        type="button"
                        class="btn"
                        disabled={walletStore.isProving}
                        onclick={() => {
                          nftReviewReady = false;
                          nftTransferError = null;
                        }}
                      >
                        Back
                      </button>
                      <button
                        type="button"
                        class="btn btn-primary"
                        data-testid="wallet-nft-send-btn"
                        disabled={walletStore.isProving}
                        onclick={() => void handleConfirmNftSend()}
                      >
                        {walletStore.isProving ? "Sending…" : "Prove & Send NFT"}
                      </button>
                    </div>
                  </div>
                {:else}
                  <form class="form-stack nft-send-form" onsubmit={handleNftReview} novalidate>
                    <div class="field-group">
                      <label class="field-label" for="wallet-nft-recipient-input">Send NFT To</label>
                      <input
                        id="wallet-nft-recipient-input"
                        type="text"
                        autocomplete="off"
                        spellcheck="false"
                        placeholder="o1…"
                        class={[
                          "input-control mono",
                          { "input-invalid": nftRecipientTouched && Boolean(nftRecipientError) },
                        ]}
                        bind:value={nftRecipient}
                        data-testid="wallet-nft-recipient"
                        aria-invalid={nftRecipientTouched && nftRecipientError ? "true" : "false"}
                        aria-describedby={nftRecipientTouched && nftRecipientError
                          ? "wallet-nft-recipient-err"
                          : undefined}
                        disabled={nftValidating || walletStore.isProving}
                      />
                      {#if nftRecipientTouched && nftRecipientError}
                        <span id="wallet-nft-recipient-err" class="field-error">
                          {nftRecipientError}
                        </span>
                      {/if}
                    </div>
                    <button
                      type="submit"
                      class="btn btn-primary full-width"
                      data-testid="wallet-nft-review-btn"
                      disabled={nftValidating || walletStore.isProving}
                    >
                      {nftValidating ? "Checking…" : "Review NFT Transfer"}
                    </button>
                  </form>
                {/if}
              </div>
            {:else}
              <!-- Gallery Toolbar -->
              <div class="nft-toolbar">
                <div class="filter-pills" role="group" aria-label="Filter NFTs">
                  <button
                    type="button"
                    class={["filter-pill", { "filter-pill-active": nftFilter === "all" }]}
                    data-testid="wallet-nfts-filter-all"
                    onclick={() => {
                      nftFilter = "all";
                      selectedCollectionFilter = null;
                    }}
                  >
                    All
                  </button>
                  <button
                    type="button"
                    class={["filter-pill", { "filter-pill-active": nftFilter === "collections" }]}
                    data-testid="wallet-nfts-filter-collections"
                    onclick={() => {
                      nftFilter = "collections";
                      selectedCollectionFilter = null;
                    }}
                  >
                    Collections
                  </button>
                  <button
                    type="button"
                    class={["filter-pill", { "filter-pill-active": nftFilter === "listed" }]}
                    data-testid="wallet-nfts-filter-listed"
                    onclick={() => {
                      nftFilter = "listed";
                      selectedCollectionFilter = null;
                    }}
                  >
                    Listed
                  </button>
                </div>

                <input
                  type="search"
                  class="input-control search-input"
                  placeholder="Search NFTs or collections…"
                  aria-label="Search NFTs or collections"
                  bind:value={nftSearch}
                  data-testid="wallet-nfts-search"
                />
              </div>

              {#if selectedCollectionFilter}
                <div class="active-col-chip">
                  <span class="field-hint mono">
                    Collection: {formatShort(selectedCollectionFilter, 8, 6)}
                  </span>
                  <button
                    type="button"
                    class="text-toggle"
                    onclick={() => {
                      selectedCollectionFilter = null;
                    }}
                  >
                    Clear
                  </button>
                </div>
              {/if}

              {#if walletStore.holdingsError}
                <div class="alert-box alert-err" role="alert">
                  <span>{walletStore.holdingsError}</span>
                  <button
                    type="button"
                    class="btn btn-compact"
                    onclick={() => void walletStore.refreshHoldings()}
                  >
                    Retry
                  </button>
                </div>
              {:else if walletStore.holdingsLoading && walletStore.nfts.length === 0}
                <div class="empty-state">Verifying your NFT holdings…</div>
              {:else if nftFilter === "collections"}
                {#if filteredCollections.length === 0}
                  <div class="empty-state">No collections match your filter.</div>
                {:else}
                  <div class="collection-list">
                    {#each filteredCollections as col (col.collectionId)}
                      <button
                        type="button"
                        class="collection-card"
                        data-testid="wallet-collection-card"
                        onclick={() => {
                          selectedCollectionFilter = col.collectionId;
                          nftFilter = "all";
                        }}
                      >
                        <div class="col-thumb">
                          {#if col.imageUrl && !brokenImages[`col:${col.collectionId}`]}
                            <img
                              src={col.imageUrl}
                              alt={collectionDisplayName(col)}
                              class="col-thumb-img"
                              onerror={() => {
                                brokenImages = {
                                  ...brokenImages,
                                  [`col:${col.collectionId}`]: true,
                                };
                              }}
                            />
                          {:else}
                            <svg viewBox="0 0 40 40" width="32" height="32" fill="none" aria-hidden="true">
                              <rect x="2" y="2" width="36" height="36" rx="8" fill="#FFF8E7" stroke="#18181B" stroke-width="2" />
                              <path d="M20 10L29 28H24.5L20 18.5L15.5 28H11L20 10Z" fill="#FF5A5F" stroke="#18181B" stroke-width="1.8" stroke-linejoin="round" />
                            </svg>
                          {/if}
                        </div>
                        <div class="col-meta">
                          <span class="col-name">{collectionDisplayName(col)}</span>
                          <span class="field-hint mono">
                            {col.items.length} item{col.items.length === 1 ? "" : "s"}
                            {#if col.listedCount > 0}
                              · {col.listedCount} listed
                            {/if}
                          </span>
                        </div>
                        <span class="col-arrow" aria-hidden="true">→</span>
                      </button>
                    {/each}
                  </div>
                {/if}
              {:else if filteredNfts.length === 0}
                <div class="empty-state">
                  {#if walletStore.nfts.length === 0}
                    No verified NFTs in this wallet yet.
                  {:else}
                    No NFTs match your search or filter.
                  {/if}
                </div>
              {:else}
                <div class="nft-grid">
                  {#each filteredNfts as item (nftKey(item))}
                    <button
                      type="button"
                      class="nft-card"
                      data-testid="wallet-nft-card"
                      onclick={() => openNftDetail(item)}
                    >
                      <div class="nft-thumb">
                        {#if item.imageUrl && !brokenImages[nftKey(item)]}
                          <img
                            src={item.imageUrl}
                            alt={nftDisplayName(item)}
                            class="nft-thumb-img"
                            loading="lazy"
                            onerror={() => {
                              brokenImages = { ...brokenImages, [nftKey(item)]: true };
                            }}
                          />
                        {:else}
                          <div class="nft-fallback-art" aria-hidden="true">
                            <svg viewBox="0 0 64 64" width="44" height="44" fill="none">
                              <rect x="4" y="4" width="56" height="56" rx="12" fill="#FFF8E7" stroke="#18181B" stroke-width="3" />
                              <path d="M32 16L46 44H39L32 29L25 44H18L32 16Z" fill="#FF5A5F" stroke="#18181B" stroke-width="2.5" stroke-linejoin="round" />
                            </svg>
                          </div>
                        {/if}
                        {#if item.listed}
                          <span class="nft-listed-tag">Listed</span>
                        {/if}
                      </div>
                      <div class="nft-card-body">
                        <span class="nft-card-title">{nftDisplayName(item)}</span>
                        <span class="nft-card-sub mono">
                          #{item.serial} · {formatShort(item.collectionId, 6, 4)}
                        </span>
                      </div>
                    </button>
                  {/each}
                </div>
              {/if}
            {/if}
          </div>
        {/if}
      {/if}
    </div>
  </div>
</dialog>

<style>
  .wallet-dialog {
    inset: 0;
    margin: 0;
    padding: 0;
    border: 0;
    background: transparent;
    width: 100%;
    height: 100%;
    max-width: none;
    max-height: none;
    overflow: hidden;
  }

  .wallet-dialog:modal {
    overscroll-behavior: contain;
  }

  .wallet-dialog[open] {
    display: flex;
    justify-content: flex-end;
    align-items: stretch;
  }

  .wallet-dialog::backdrop {
    background: rgba(24, 24, 27, 0.48);
    overflow: hidden;
    overscroll-behavior: contain;
  }

  .drawer-sheet {
    width: min(440px, 100%);
    height: 100svh;
    background: var(--bg);
    color: var(--text);
    border-left: 2px solid var(--ink);
    box-shadow: -4px 0 0 rgba(24, 24, 27, 0.14);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    min-width: 0;
    transform: translateX(0);
    transition: transform 180ms ease-out;
  }

  @starting-style {
    .wallet-dialog[open] .drawer-sheet {
      transform: translateX(100%);
    }
  }

  .mobile-handle {
    display: none;
  }

  .drawer-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.95rem 1.15rem;
    background: var(--surface-warm);
    border-bottom: 2px solid var(--ink);
    flex: none;
  }

  .drawer-brand {
    display: flex;
    align-items: center;
    gap: 0.65rem;
    min-width: 0;
  }

  .drawer-badge {
    width: 34px;
    height: 34px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: var(--radius-sm);
    background: var(--surface);
    border: 2px solid var(--ink);
    box-shadow: var(--shadow-sm);
    flex: none;
  }

  .drawer-title {
    margin: 0;
    font-size: 1.08rem;
    font-weight: 800;
    line-height: 1.2;
    letter-spacing: -0.02em;
  }

  .drawer-subtitle {
    margin: 0;
    font-size: 0.76rem;
    color: var(--text-muted);
    font-weight: 600;
  }

  .icon-btn {
    min-width: 2.2rem;
    min-height: 2.2rem;
    padding: 0;
  }

  .drawer-body {
    flex: 1;
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 1rem 1.15rem 1.5rem;
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
    min-width: 0;
  }

  .panel {
    background: var(--surface);
    border: 2px solid var(--ink);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-sm);
    padding: 1rem;
  }

  .locked-view {
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
  }

  .auth-switcher {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 0.4rem;
    padding: 0.3rem;
    background: var(--surface-warm);
    border: 2px solid var(--ink);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-sm);
  }

  .seg-btn {
    border: 2px solid transparent;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text-muted);
    font-size: 0.86rem;
    font-weight: 700;
    padding: 0.48rem 0.65rem;
    cursor: pointer;
    transition: background-color 120ms ease, color 120ms ease;
  }

  .seg-btn:hover {
    color: var(--text);
    background: var(--surface);
  }

  .seg-btn-active {
    background: var(--yellow);
    border-color: var(--ink);
    color: var(--ink);
    box-shadow: var(--shadow-sm);
  }

  .form-stack,
  .tab-panel,
  .backup-panel {
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
  }

  .warning-callout {
    background: var(--yellow-dim);
    border: 2px solid var(--ink);
    border-radius: var(--radius-sm);
    padding: 0.75rem;
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    align-items: flex-start;
  }

  .section-title {
    margin: 0;
    font-size: 0.98rem;
    font-weight: 800;
    line-height: 1.25;
  }

  .section-copy {
    margin: 0;
    font-size: 0.84rem;
    color: var(--text-muted);
    line-height: 1.45;
  }

  .field-group {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    min-width: 0;
  }

  .label-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .field-label {
    font-size: 0.78rem;
    font-weight: 700;
    color: var(--text);
  }

  .field-hint {
    font-size: 0.75rem;
    color: var(--text-muted);
    line-height: 1.35;
  }

  .field-error {
    font-size: 0.78rem;
    font-weight: 600;
    color: var(--err);
  }

  .input-control {
    width: 100%;
    min-height: 2.35rem;
    padding: 0.45rem 0.65rem;
    border-radius: var(--radius-sm);
    border: 2px solid var(--ink);
    background: var(--surface);
    color: var(--text);
    font-size: 0.86rem;
    min-width: 0;
  }

  .input-control:focus-visible {
    outline: 2.5px solid var(--sky-strong);
    outline-offset: 1px;
  }

  .input-control:disabled {
    background: var(--surface-inset);
    opacity: 0.7;
  }

  .input-invalid {
    border-color: var(--err);
    background: var(--err-dim);
  }

  .text-toggle {
    border: 0;
    background: transparent;
    color: var(--sky-strong);
    font-size: 0.76rem;
    font-weight: 700;
    cursor: pointer;
    padding: 0.1rem 0.25rem;
  }

  .text-toggle:hover {
    text-decoration: underline;
  }

  .max-chip {
    border: 1.5px solid var(--ink);
    border-radius: var(--radius-pill);
    background: var(--yellow);
    color: var(--ink);
    font-size: 0.7rem;
    font-weight: 800;
    padding: 0.12rem 0.5rem;
    cursor: pointer;
  }

  .max-chip:hover:not(:disabled) {
    background: #eab308;
  }

  .max-chip:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }

  .full-width {
    width: 100%;
  }

  .action-pair {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 0.55rem;
  }

  .secret-box,
  .addr-full {
    display: block;
    width: 100%;
    padding: 0.65rem 0.75rem;
    border-radius: var(--radius-sm);
    border: 2px solid var(--ink);
    background: var(--surface-warm);
    font-size: 0.78rem;
    line-height: 1.45;
    word-break: break-all;
    overflow-wrap: anywhere;
  }

  .meta-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .addr-chip {
    font-size: 0.76rem;
    padding: 0.18rem 0.45rem;
    border-radius: var(--radius-sm);
    border: 1.5px solid var(--ink);
    background: var(--surface-inset);
  }

  .checkbox-card {
    display: flex;
    align-items: center;
    gap: 0.55rem;
    padding: 0.6rem 0.7rem;
    border-radius: var(--radius-sm);
    border: 2px solid var(--ink);
    background: var(--surface-warm);
    font-size: 0.84rem;
    font-weight: 700;
    cursor: pointer;
  }

  .checkbox-card input {
    width: 1.05rem;
    height: 1.05rem;
    flex: none;
  }

  .privacy-note {
    padding: 0.65rem 0.8rem;
    border-radius: var(--radius-sm);
    border: 1.5px solid var(--border-subtle);
    background: var(--surface-warm);
    font-size: 0.78rem;
    color: var(--text-muted);
    line-height: 1.4;
  }

  .privacy-note strong {
    color: var(--text);
  }

  .alert-box {
    padding: 0.65rem 0.75rem;
    border-radius: var(--radius-sm);
    border: 2px solid var(--ink);
    font-size: 0.82rem;
    font-weight: 600;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }

  .alert-err {
    background: var(--err-dim);
    color: #991b1b;
  }

  /* Account Summary Card */
  .account-card {
    background: var(--surface-warm);
    border: 2px solid var(--ink);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-sm);
    padding: 0.85rem;
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
  }

  .account-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    flex-wrap: wrap;
  }

  .account-id,
  .account-actions {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    flex-wrap: wrap;
  }

  .addr-pill {
    display: inline-flex;
    align-items: center;
    padding: 0.2rem 0.5rem;
    border-radius: var(--radius-sm);
    border: 1.5px solid var(--ink);
    background: var(--surface);
    font-size: 0.76rem;
    font-weight: 700;
  }

  .btn-compact {
    min-height: 1.95rem;
    padding: 0 0.6rem;
    font-size: 0.76rem;
  }

  .btn-lock {
    background: var(--err-dim);
    color: #991b1b;
  }

  .btn-lock:hover:not(:disabled) {
    background: #fecaca;
    color: #7f1d1d;
  }

  .copy-action-btn:hover:not(:disabled) {
    background: #7dd3fc;
    color: var(--ink);
  }

  .copy-action-done,
  .copy-action-done:hover:not(:disabled) {
    background: var(--ok-dim);
    color: #14532d;
  }

  .balance-block {
    display: flex;
    flex-direction: column;
    gap: 0.1rem;
  }

  .balance-value {
    font-size: 1.4rem;
    font-weight: 800;
    letter-spacing: -0.02em;
    line-height: 1.15;
    color: var(--ink);
  }

  .hd-switcher {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    padding-top: 0.55rem;
    border-top: 1.5px solid var(--border-subtle);
  }

  .hd-label {
    font-size: 0.76rem;
    font-weight: 700;
    white-space: nowrap;
  }

  .hd-input {
    min-height: 1.95rem;
    padding: 0.25rem 0.45rem;
    font-size: 0.8rem;
    max-width: 6.5rem;
  }

  .proving-banner {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.55rem 0.7rem;
    border-radius: var(--radius-sm);
    border: 2px solid var(--ink);
    background: var(--purple-dim);
    color: #581c87;
    font-size: 0.8rem;
    font-weight: 700;
  }

  .spinner {
    width: 14px;
    height: 14px;
    border: 2px solid currentColor;
    border-right-color: transparent;
    border-radius: 50%;
    flex: none;
    animation: wallet-spin 700ms linear infinite;
  }

  @keyframes wallet-spin {
    to {
      transform: rotate(360deg);
    }
  }

  /* Drawer Tabs */
  .tab-bar {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 0.35rem;
    padding: 0.28rem;
    background: var(--surface-warm);
    border: 2px solid var(--ink);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-sm);
  }

  .tab-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.35rem;
    padding: 0.45rem 0.4rem;
    border-radius: var(--radius-sm);
    border: 2px solid transparent;
    background: transparent;
    color: var(--text-muted);
    font-size: 0.84rem;
    font-weight: 700;
    cursor: pointer;
    white-space: nowrap;
  }

  .tab-btn:hover:not(:disabled) {
    color: var(--text);
    background: var(--surface);
  }

  .tab-btn:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }

  .tab-btn-active {
    background: var(--yellow);
    border-color: var(--ink);
    color: var(--ink);
    box-shadow: var(--shadow-sm);
  }

  .tab-count {
    font-size: 0.7rem;
    padding: 0.05rem 0.38rem;
    border-radius: var(--radius-pill);
    background: var(--surface);
    border: 1.5px solid var(--ink);
    color: var(--ink);
  }

  /* QR Frame */
  .qr-frame {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0.75rem;
    background: var(--surface);
    border: 2px solid var(--ink);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-sm);
    align-self: center;
  }

  .qr-svg {
    display: block;
    width: min(210px, 60vw);
    height: auto;
    aspect-ratio: 1;
  }

  .qr-fallback {
    width: 180px;
    height: 180px;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 0.82rem;
    color: var(--text-muted);
  }

  /* Review & Result cards */
  .review-card,
  .result-card {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .review-head,
  .result-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    flex-wrap: wrap;
  }

  .kv-grid {
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    padding: 0.7rem;
    border-radius: var(--radius-sm);
    border: 1.5px solid var(--border-subtle);
    background: var(--surface-warm);
  }

  .kv-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.65rem;
    font-size: 0.82rem;
  }

  .kv-row dt {
    color: var(--text-muted);
    font-weight: 600;
  }

  .kv-row dd {
    margin: 0;
    font-weight: 700;
    text-align: right;
  }

  .kv-total {
    padding-top: 0.45rem;
    margin-top: 0.15rem;
    border-top: 1.5px solid var(--ink);
    font-size: 0.88rem;
  }

  .kv-total dt {
    color: var(--ink);
    font-weight: 800;
  }

  /* NFTs Gallery */
  .nft-toolbar {
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
  }

  .filter-pills {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    flex-wrap: wrap;
  }

  .filter-pill {
    border: 1.5px solid var(--ink);
    border-radius: var(--radius-pill);
    background: var(--surface);
    color: var(--text-muted);
    font-size: 0.76rem;
    font-weight: 700;
    padding: 0.25rem 0.7rem;
    cursor: pointer;
  }

  .filter-pill:hover {
    background: var(--surface-warm);
    color: var(--text);
  }

  .filter-pill-active {
    background: var(--sky);
    color: var(--ink);
    box-shadow: var(--shadow-sm);
  }

  .search-input {
    min-height: 2.15rem;
    font-size: 0.82rem;
  }

  .active-col-chip {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.3rem 0.6rem;
    border-radius: var(--radius-sm);
    background: var(--sky-dim);
    border: 1.5px solid var(--ink);
  }

  .empty-state {
    padding: 1.5rem 0.75rem;
    text-align: center;
    font-size: 0.84rem;
    color: var(--text-muted);
    background: var(--surface-warm);
    border: 1.5px dashed var(--border-subtle);
    border-radius: var(--radius-sm);
  }

  .collection-list {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .collection-card {
    display: flex;
    align-items: center;
    gap: 0.7rem;
    width: 100%;
    text-align: left;
    padding: 0.55rem 0.65rem;
    border-radius: var(--radius-sm);
    border: 2px solid var(--ink);
    background: var(--surface);
    box-shadow: var(--shadow-sm);
    cursor: pointer;
  }

  .collection-card:hover {
    background: var(--surface-hover);
  }

  .col-thumb {
    width: 44px;
    height: 44px;
    border-radius: 6px;
    overflow: hidden;
    border: 1.5px solid var(--ink);
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--surface-warm);
    flex: none;
  }

  .col-thumb-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }

  .col-meta {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 0.1rem;
  }

  .col-name {
    font-size: 0.86rem;
    font-weight: 800;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .col-arrow {
    font-weight: 800;
    color: var(--text-muted);
  }

  .nft-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.6rem;
  }

  .nft-card {
    display: flex;
    flex-direction: column;
    padding: 0;
    border-radius: var(--radius-sm);
    border: 2px solid var(--ink);
    background: var(--surface);
    box-shadow: var(--shadow-sm);
    overflow: hidden;
    text-align: left;
    cursor: pointer;
    min-width: 0;
  }

  .nft-card:hover {
    background: var(--surface-hover);
  }

  .nft-thumb {
    position: relative;
    aspect-ratio: 1;
    width: 100%;
    background: var(--surface-warm);
    border-bottom: 2px solid var(--ink);
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
  }

  .nft-thumb-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }

  .nft-fallback-art {
    width: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .nft-listed-tag {
    position: absolute;
    top: 0.35rem;
    right: 0.35rem;
    padding: 0.12rem 0.42rem;
    border-radius: var(--radius-pill);
    border: 1.5px solid var(--ink);
    background: var(--yellow);
    color: var(--ink);
    font-size: 0.68rem;
    font-weight: 800;
  }

  .nft-card-body {
    padding: 0.48rem 0.55rem;
    display: flex;
    flex-direction: column;
    gap: 0.1rem;
    min-width: 0;
  }

  .nft-card-title {
    font-size: 0.8rem;
    font-weight: 800;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .nft-card-sub {
    font-size: 0.7rem;
    color: var(--text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* NFT Detail Inspect */
  .nft-detail {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .back-link {
    align-self: flex-start;
  }

  .nft-detail-media {
    width: 100%;
    aspect-ratio: 1;
    max-height: 220px;
    border-radius: var(--radius-sm);
    border: 2px solid var(--ink);
    background: var(--surface-warm);
    overflow: hidden;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .nft-detail-img {
    width: 100%;
    height: 100%;
    object-fit: contain;
    display: block;
  }

  .nft-detail-meta {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }

  .nft-detail-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    flex-wrap: wrap;
  }

  .trait-grid {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
    margin-top: 0.2rem;
  }

  .trait-chip {
    padding: 0.2rem 0.45rem;
    border-radius: var(--radius-sm);
    border: 1.5px solid var(--border-subtle);
    background: var(--surface-warm);
    display: flex;
    flex-direction: column;
    font-size: 0.72rem;
    line-height: 1.25;
  }

  .trait-label {
    color: var(--text-muted);
    font-weight: 600;
  }

  .trait-val {
    font-weight: 800;
    color: var(--ink);
  }

  .nft-send-form {
    padding-top: 0.55rem;
    border-top: 1.5px solid var(--border-subtle);
  }

  @media (max-width: 639px) {
    .wallet-dialog[open] {
      align-items: flex-end;
      justify-content: center;
    }

    .drawer-sheet {
      width: 100%;
      height: auto;
      max-height: 92svh;
      border-left: 0;
      border-top: 2px solid var(--ink);
      border-radius: 16px 16px 0 0;
      box-shadow: 0 -4px 0 rgba(24, 24, 27, 0.14);
      transform: translateY(0);
    }

    @starting-style {
      .wallet-dialog[open] .drawer-sheet {
        transform: translateY(100%);
      }
    }

    .mobile-handle {
      display: block;
      width: 40px;
      height: 4px;
      border-radius: 999px;
      background: var(--border-subtle);
      margin: 0.5rem auto 0;
      flex: none;
    }

    .drawer-header {
      padding: 0.7rem 0.95rem;
    }

    .drawer-body {
      padding: 0.85rem 0.95rem 1.25rem;
    }
  }
</style>
