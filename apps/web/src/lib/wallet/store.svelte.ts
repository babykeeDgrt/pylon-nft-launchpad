/**
 * Shared reactive in-memory wallet store (Svelte 5 runes).
 * Secrets live strictly in WASM/RAM only — NEVER written to localStorage,
 * IndexedDB, sessionStorage, URLs, or sent to any server.
 */

import { bytesToHexLower } from "../launch/media.js";
import {
  formatMicronoidToNoid,
  parseSecretHexToBytes,
  validateAddressIndexInput,
  wipeBytes,
} from "../launch/wallet.js";
import { disposeProverWorker, getProverClient } from "../prover.js";
import {
  fetchSlotsByOwner,
  fetchVerifiedHoldings,
  type VerifiedCollectionGroup,
  type VerifiedNftItem,
} from "./holdings.js";
import type { ListingView } from "parano1d-prover-wasm";
import type { WalletAuthParams, WalletSlot } from "./tx8x2.js";

export type WalletTab = "receive" | "send" | "nfts";
export type WalletMode = "spend" | "master";

export interface GeneratedWalletBackup {
  /** One-time display secret hex. Caller must wipe/clear after user confirms backup. */
  secretHex: string;
  address: string;
  mode: WalletMode;
  addressIndex: number;
}

export interface UnlockedWalletInfo {
  address: string;
  mode: WalletMode;
  addressIndex: number;
}

// Non-reactive secret byte buffer — intentionally NOT wrapped in $state proxy
// so Svelte never clones/tracks/serializes raw secret bytes.
let secretBytes: Uint8Array | null = null;

// Reactive UI state (Svelte 5 runes)
let open = $state(false);
let activeTab = $state<WalletTab>("receive");

let unlocked = $state(false);
let mode = $state<WalletMode>("spend");
let address = $state<string | null>(null);
let addressIndex = $state(0);

let slots = $state<WalletSlot[]>([]);
let balanceMicronoid = $state(0n);
let spendableBalanceMicronoid = $state(0n);
let balanceLoading = $state(false);
let balanceError = $state<string | null>(null);

let nfts = $state<VerifiedNftItem[]>([]);
let listings = $state<ListingView[]>([]);
let collections = $state<VerifiedCollectionGroup[]>([]);
let holdingsLoading = $state(false);
let holdingsError = $state<string | null>(null);
let lastRefreshedAt = $state<number | null>(null);

let isProving = $state(false);
let provingLabel = $state<string | null>(null);
let error = $state<string | null>(null);

function formatShort(addr: string | null): string {
  if (!addr) return "";
  return addr.length > 16 ? `${addr.slice(0, 8)}…${addr.slice(-6)}` : addr;
}

function clearAccountData(): void {
  slots = [];
  balanceMicronoid = 0n;
  spendableBalanceMicronoid = 0n;
  balanceLoading = false;
  balanceError = null;
  nfts = [];
  listings = [];
  collections = [];
  holdingsLoading = false;
  holdingsError = null;
  lastRefreshedAt = null;
}

function setSecretBuffer(nextSecret: Uint8Array): void {
  if (secretBytes) {
    wipeBytes(secretBytes);
  }
  secretBytes = new Uint8Array(nextSecret);
}

/**
 * Open the global Wallet drawer, optionally jumping to a specific tab.
 */
export function openWallet(tab?: WalletTab): void {
  if (tab) {
    activeTab = tab;
  }
  open = true;
}

/**
 * Close the global Wallet drawer without locking or wiping the wallet.
 */
export function closeWallet(): void {
  open = false;
}

/**
 * Switch the active drawer tab (blocked while proving).
 */
export function setActiveTab(tab: WalletTab): void {
  if (isProving) return;
  activeTab = tab;
}

/**
 * Clear the top-level wallet error banner.
 */
export function clearError(): void {
  error = null;
}

/**
 * Unlock the shared wallet in memory from a 64-character hex secret key.
 * Derives the canonical `o1…` address via the WASM prover Worker.
 */
export async function unlockWithSecret(
  rawHex: string,
  nextMode: WalletMode = "spend",
  nextAddressIndex: number = 0,
): Promise<UnlockedWalletInfo> {
  if (isProving) {
    throw new Error("Cannot switch wallet while a proof is in progress.");
  }
  error = null;
  let parsed: Uint8Array | null = null;
  try {
    parsed = parseSecretHexToBytes(rawHex);
    const validIndex =
      nextMode === "master" ? validateAddressIndexInput(nextAddressIndex) : 0;
    const prover = await getProverClient();
    const derived =
      nextMode === "master"
        ? await prover.deriveAddressFromMaster(parsed, validIndex)
        : await prover.deriveAddress(parsed);

    setSecretBuffer(parsed);
    mode = nextMode;
    addressIndex = validIndex;
    address = derived;
    unlocked = true;
    clearAccountData();

    return {
      address: derived,
      mode: nextMode,
      addressIndex: validIndex,
    };
  } catch (err: unknown) {
    const message =
      err instanceof Error ? err.message : "Failed to unlock wallet.";
    error = message;
    throw err;
  } finally {
    wipeBytes(parsed);
  }
}

/**
 * Generate a fresh 32-byte cryptographically random wallet inside the WASM Worker,
 * unlock it in memory, and return `{ secretHex, address, mode, addressIndex }` for
 * ONE-TIME backup display. Never persists `secretHex`.
 */
export async function generateWallet(
  nextMode: WalletMode = "spend",
  nextAddressIndex: number = 0,
): Promise<GeneratedWalletBackup> {
  if (isProving) {
    throw new Error("Cannot generate a wallet while a proof is in progress.");
  }
  error = null;
  let generated: Uint8Array | null = null;
  try {
    const validIndex =
      nextMode === "master" ? validateAddressIndexInput(nextAddressIndex) : 0;
    const prover = await getProverClient();
    generated = await prover.generateSecret();
    const derived =
      nextMode === "master"
        ? await prover.deriveAddressFromMaster(generated, validIndex)
        : await prover.deriveAddress(generated);
    const secretHex = bytesToHexLower(generated);

    setSecretBuffer(generated);
    mode = nextMode;
    addressIndex = validIndex;
    address = derived;
    unlocked = true;
    clearAccountData();

    return {
      secretHex,
      address: derived,
      mode: nextMode,
      addressIndex: validIndex,
    };
  } catch (err: unknown) {
    const message =
      err instanceof Error ? err.message : "Failed to generate wallet.";
    error = message;
    throw err;
  } finally {
    wipeBytes(generated);
  }
}

/**
 * Switch the active HD derivation index in `master` mode (blocked while proving).
 */
export async function switchAddressIndex(nextIndex: number): Promise<string> {
  if (isProving) {
    throw new Error("Cannot switch address index while a proof is in progress.");
  }
  if (!unlocked || !secretBytes) {
    throw new Error("Wallet is locked.");
  }
  if (mode !== "master") {
    throw new Error("Address index switching is only available in master HD mode.");
  }

  const validIndex = validateAddressIndexInput(nextIndex);
  error = null;
  const prover = await getProverClient();
  const derived = await prover.deriveAddressFromMaster(secretBytes, validIndex);

  addressIndex = validIndex;
  address = derived;
  clearAccountData();

  return derived;
}

/**
 * Zero out secret bytes, wipe all cached balances/holdings/errors, and terminate
 * the WASM prover Worker.
 */
export function lockAndWipe(): void {
  if (secretBytes) {
    wipeBytes(secretBytes);
    secretBytes = null;
  }
  unlocked = false;
  mode = "spend";
  address = null;
  addressIndex = 0;
  isProving = false;
  provingLabel = null;
  error = null;
  clearAccountData();
  disposeProverWorker();
}

/**
 * Refresh spendable slots & NOID balance for the currently unlocked address.
 */
export async function refreshBalance(): Promise<void> {
  const currentAddress = address;
  if (!unlocked || !currentAddress) return;
  balanceLoading = true;
  balanceError = null;
  try {
    const res = await fetchSlotsByOwner(currentAddress);
    if (address !== currentAddress) return;
    slots = res.slots;
    balanceMicronoid = res.balanceMicronoid;
    spendableBalanceMicronoid = res.spendableBalanceMicronoid;
    lastRefreshedAt = Date.now();
  } catch (err: unknown) {
    if (address !== currentAddress) return;
    balanceError =
      err instanceof Error ? err.message : "Failed to load wallet balance.";
  } finally {
    if (address === currentAddress) {
      balanceLoading = false;
    }
  }
}

/**
 * Refresh and client-side verify NFT & listing holdings for the currently unlocked address.
 */
export async function refreshHoldings(): Promise<void> {
  const currentAddress = address;
  if (!unlocked || !currentAddress) return;
  holdingsLoading = true;
  holdingsError = null;
  try {
    const snap = await fetchVerifiedHoldings(currentAddress);
    if (address !== currentAddress) return;
    nfts = snap.nfts;
    listings = snap.listings;
    collections = snap.collections;
    lastRefreshedAt = Date.now();
  } catch (err: unknown) {
    if (address !== currentAddress) return;
    holdingsError =
      err instanceof Error ? err.message : "Failed to load NFT holdings.";
  } finally {
    if (address === currentAddress) {
      holdingsLoading = false;
    }
  }
}

/**
 * Refresh both NOID balance/slots and verified NFT holdings in parallel.
 */
export async function refreshAll(): Promise<void> {
  if (!unlocked || !address) return;
  await Promise.all([refreshBalance(), refreshHoldings()]);
}

/**
 * Mark proving state active/inactive to guard tab & wallet switches.
 */
export function beginProving(label: string = "Proving transaction…"): void {
  isProving = true;
  provingLabel = label;
}

export function endProving(): void {
  isProving = false;
  provingLabel = null;
}

/**
 * Run an async proving action under the shared `isProving` guard.
 */
export async function withProving<T>(
  label: string,
  fn: () => Promise<T>,
): Promise<T> {
  if (isProving) {
    throw new Error("Another proof is already running.");
  }
  beginProving(label);
  try {
    return await fn();
  } finally {
    endProving();
  }
}

/**
 * Return a defensive byte copy of the unlocked secret (or `null` when locked).
 * Callers MUST call `wipeBytes(copy)` in a `finally` block.
 */
export function getSecretSnapshot(): Uint8Array | null {
  if (!unlocked || !secretBytes) return null;
  return new Uint8Array(secretBytes);
}

/**
 * Return a defensive `WalletAuthParams` snapshot for proving native intents
 * in `DropDetailView.svelte` / `LaunchView.svelte` without exposing raw hex.
 * Callers MUST call `wipeBytes(auth.secret)` in a `finally` block.
 */
export function getWalletAuthParams(): WalletAuthParams | null {
  if (!unlocked || !secretBytes || !address) return null;
  return {
    mode,
    secret: new Uint8Array(secretBytes),
    addressIndex,
    address,
  };
}

/**
 * Shared reactive wallet facade for Svelte 5 components.
 */
export const walletStore = {
  get open() {
    return open;
  },
  get activeTab() {
    return activeTab;
  },
  get unlocked() {
    return unlocked;
  },
  get mode() {
    return mode;
  },
  get address() {
    return address;
  },
  get shortAddress() {
    return formatShort(address);
  },
  get addressIndex() {
    return addressIndex;
  },
  get slots() {
    return slots;
  },
  get balanceMicronoid() {
    return balanceMicronoid;
  },
  get spendableBalanceMicronoid() {
    return spendableBalanceMicronoid;
  },
  get balanceFormatted() {
    return formatMicronoidToNoid(balanceMicronoid.toString(10));
  },
  get spendableBalanceFormatted() {
    return formatMicronoidToNoid(spendableBalanceMicronoid.toString(10));
  },
  get balanceLoading() {
    return balanceLoading;
  },
  get balanceError() {
    return balanceError;
  },
  get nfts() {
    return nfts;
  },
  get listings() {
    return listings;
  },
  get collections() {
    return collections;
  },
  get holdingsLoading() {
    return holdingsLoading;
  },
  get holdingsError() {
    return holdingsError;
  },
  get lastRefreshedAt() {
    return lastRefreshedAt;
  },
  get isProving() {
    return isProving;
  },
  get isBusy() {
    return isProving || balanceLoading || holdingsLoading;
  },
  get provingLabel() {
    return provingLabel;
  },
  get error() {
    return error;
  },
  openWallet,
  closeWallet,
  setActiveTab,
  clearError,
  unlockWithSecret,
  generateWallet,
  switchAddressIndex,
  lockAndWipe,
  refreshBalance,
  refreshHoldings,
  refreshAll,
  beginProving,
  endProving,
  withProving,
  getSecretSnapshot,
  getWalletAuthParams,
};
