import {
  ESTIMATED_BLOCK_TIME_SECONDS,
  MIN_LISTING_PRICE_MICRONOID,
  NFT_BATCH_LIMIT,
  computeDropCostBreakdown,
  formatCountdown,
  formatNoidCompact,
  isLowerHex64,
  type DropCostBreakdown,
  type DropSummary,
} from "@pylon-launchpad/shared";

export const CREATOR_TOKENS_STORAGE_KEY = "pylon_drop_manage_tokens";

export interface DropCountdownInfo {
  label: string;
  targetMs: number | null;
  heightRemaining: number | null;
  formatted: string;
  kind: "upcoming" | "allowlist" | "ending";
}

export function computeClockOffsetMs(
  serverNowIso: string | null | undefined,
  clientNowMs: number = Date.now(),
): number {
  if (!serverNowIso) return 0;
  const serverMs = Date.parse(serverNowIso);
  if (!Number.isFinite(serverMs)) return 0;
  return serverMs - clientNowMs;
}

export function getAdjustedNowMs(
  clockOffsetMs: number,
  clientNowMs: number = Date.now(),
): number {
  return clientNowMs + clockOffsetMs;
}

export function isFreeMintPrice(askMicronoid: string | bigint): boolean {
  try {
    const val = typeof askMicronoid === "bigint" ? askMicronoid : BigInt(askMicronoid.trim());
    return val === MIN_LISTING_PRICE_MICRONOID;
  } catch {
    return false;
  }
}

export function formatDropPriceLabel(askMicronoid: string | bigint): string {
  try {
    const val = typeof askMicronoid === "bigint" ? askMicronoid : BigInt(askMicronoid.trim());
    if (val === MIN_LISTING_PRICE_MICRONOID) {
      return "Free Mint (0.000001 NOID min)";
    }
    return `${formatNoidCompact(val)} NOID`;
  } catch {
    return `${String(askMicronoid)} micronoid`;
  }
}

export function formatDropPriceShort(askMicronoid: string | bigint): string {
  try {
    const val = typeof askMicronoid === "bigint" ? askMicronoid : BigInt(askMicronoid.trim());
    if (val === MIN_LISTING_PRICE_MICRONOID) {
      return "Free Mint";
    }
    return `${formatNoidCompact(val)} NOID`;
  } catch {
    return "—";
  }
}

export function getDropEffectivePriceMicronoid(
  drop: Pick<DropSummary, "phase" | "allowlistEnabled" | "allowlistPriceMicronoid" | "mintPriceMicronoid">,
): string {
  if (
    drop.phase === "allowlist" &&
    drop.allowlistEnabled &&
    drop.allowlistPriceMicronoid &&
    drop.allowlistPriceMicronoid.trim() !== ""
  ) {
    return drop.allowlistPriceMicronoid;
  }
  return drop.mintPriceMicronoid;
}

export function getDropCostSummary(
  askMicronoid: string | bigint,
  quantity: number = 1,
): DropCostBreakdown | null {
  try {
    return computeDropCostBreakdown(askMicronoid, quantity);
  } catch {
    return null;
  }
}

export function getDropCountdownInfo(
  drop: Pick<
    DropSummary,
    | "phase"
    | "allowlistEnabled"
    | "allowlistStartAt"
    | "startAt"
    | "endAt"
    | "startHeight"
    | "endHeight"
  >,
  nowMs: number,
  currentHeight: number | null = null,
): DropCountdownInfo | null {
  if (drop.phase === "completed" || drop.phase === "ended") {
    return null;
  }

  const estimateFromHeight = (targetHeight: number): { targetMs: number; remaining: number } | null => {
    if (currentHeight === null || !Number.isFinite(currentHeight)) {
      return null;
    }
    const remaining = Math.max(0, targetHeight - currentHeight);
    return {
      targetMs: nowMs + remaining * ESTIMATED_BLOCK_TIME_SECONDS * 1000,
      remaining,
    };
  };

  if (drop.phase === "upcoming") {
    const alMs =
      drop.allowlistEnabled && drop.allowlistStartAt
        ? Date.parse(drop.allowlistStartAt)
        : NaN;
    if (Number.isFinite(alMs) && alMs > nowMs) {
      return {
        label: "Allowlist starts in",
        targetMs: alMs,
        heightRemaining: null,
        formatted: formatCountdown(alMs, nowMs),
        kind: "upcoming",
      };
    }

    const startMs = drop.startAt ? Date.parse(drop.startAt) : NaN;
    if (Number.isFinite(startMs) && startMs > nowMs) {
      return {
        label: "Starts in",
        targetMs: startMs,
        heightRemaining: null,
        formatted: formatCountdown(startMs, nowMs),
        kind: "upcoming",
      };
    }

    if (drop.startHeight !== null && drop.startHeight !== undefined) {
      const est = estimateFromHeight(drop.startHeight);
      if (est && est.remaining > 0) {
        return {
          label: `Starts at block #${drop.startHeight.toLocaleString("en-US")}`,
          targetMs: est.targetMs,
          heightRemaining: est.remaining,
          formatted: `~${formatCountdown(est.targetMs, nowMs)}`,
          kind: "upcoming",
        };
      }
      return {
        label: `Starts at block #${drop.startHeight.toLocaleString("en-US")}`,
        targetMs: null,
        heightRemaining: est ? est.remaining : null,
        formatted: `Block #${drop.startHeight.toLocaleString("en-US")}`,
        kind: "upcoming",
      };
    }

    return null;
  }

  if (drop.phase === "allowlist") {
    const startMs = drop.startAt ? Date.parse(drop.startAt) : NaN;
    if (Number.isFinite(startMs) && startMs > nowMs) {
      return {
        label: "Public mint in",
        targetMs: startMs,
        heightRemaining: null,
        formatted: formatCountdown(startMs, nowMs),
        kind: "allowlist",
      };
    }

    if (drop.startHeight !== null && drop.startHeight !== undefined) {
      const est = estimateFromHeight(drop.startHeight);
      if (est && est.remaining > 0) {
        return {
          label: `Public at block #${drop.startHeight.toLocaleString("en-US")}`,
          targetMs: est.targetMs,
          heightRemaining: est.remaining,
          formatted: `~${formatCountdown(est.targetMs, nowMs)}`,
          kind: "allowlist",
        };
      }
    }
    return null;
  }

  // phase === "live"
  const endMs = drop.endAt ? Date.parse(drop.endAt) : NaN;
  if (Number.isFinite(endMs) && endMs > nowMs) {
    return {
      label: "Ends in",
      targetMs: endMs,
      heightRemaining: null,
      formatted: formatCountdown(endMs, nowMs),
      kind: "ending",
    };
  }

  if (drop.endHeight !== null && drop.endHeight !== undefined) {
    const est = estimateFromHeight(drop.endHeight);
    if (est && est.remaining > 0) {
      return {
        label: `Ends at block #${drop.endHeight.toLocaleString("en-US")}`,
        targetMs: est.targetMs,
        heightRemaining: est.remaining,
        formatted: `~${formatCountdown(est.targetMs, nowMs)}`,
        kind: "ending",
      };
    }
  }

  return null;
}

export function clampBuyQuantity(params: {
  requested: number;
  availableListed: number;
  maxPerTx?: number | null;
  remainingAllowance?: number | null;
}): { quantity: number; maxAllowed: number } {
  const safeAvailable = Math.max(0, Math.floor(params.availableListed));
  const safeMaxPerTx =
    params.maxPerTx !== undefined && params.maxPerTx !== null
      ? Math.max(1, Math.min(NFT_BATCH_LIMIT, Math.floor(params.maxPerTx)))
      : NFT_BATCH_LIMIT;
  const safeAllowance =
    params.remainingAllowance !== undefined && params.remainingAllowance !== null
      ? Math.max(0, Math.floor(params.remainingAllowance))
      : Number.MAX_SAFE_INTEGER;

  const maxAllowed = Math.max(0, Math.min(safeAvailable, safeMaxPerTx, safeAllowance));
  if (maxAllowed === 0) {
    return { quantity: 0, maxAllowed: 0 };
  }

  const safeRequested = Number.isFinite(params.requested) ? Math.floor(params.requested) : 1;
  return {
    quantity: Math.max(1, Math.min(maxAllowed, safeRequested)),
    maxAllowed,
  };
}

export function computeDropProgressPct(
  count: number,
  totalSupply: number,
): number {
  if (!Number.isFinite(totalSupply) || totalSupply <= 0) {
    return 0;
  }
  const pct = (Math.max(0, count) / totalSupply) * 100;
  return Math.max(0, Math.min(100, Math.round(pct * 10) / 10));
}

export function formatShortAddress(address: string, head = 8, tail = 6): string {
  if (!address) return "";
  return address.length > head + tail + 2
    ? `${address.slice(0, head)}…${address.slice(-tail)}`
    : address;
}

export function isoToDatetimeLocalValue(iso: string | null | undefined): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

export function datetimeLocalUtcToIso(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.endsWith("Z") || /[+-]\d{2}:\d{2}$/.test(trimmed)) {
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  const ms = Date.parse(`${trimmed}Z`);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

// --- Creator Manage Token Storage (NOT wallet secrets!) ---

function readTokenMap(storage?: Storage): Record<string, string> {
  const target = storage ?? (typeof window !== "undefined" ? window.localStorage : undefined);
  if (!target) return {};
  try {
    const raw = target.getItem(CREATOR_TOKENS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const clean: Record<string, string> = {};
    for (const [key, val] of Object.entries(parsed)) {
      const normalizedKey = key.toLowerCase();
      if (isLowerHex64(normalizedKey) && typeof val === "string" && val.trim().length > 0) {
        clean[normalizedKey] = val.trim();
      }
    }
    return clean;
  } catch {
    return {};
  }
}

function writeTokenMap(map: Record<string, string>, storage?: Storage): void {
  const target = storage ?? (typeof window !== "undefined" ? window.localStorage : undefined);
  if (!target) return;
  try {
    if (Object.keys(map).length === 0) {
      target.removeItem(CREATOR_TOKENS_STORAGE_KEY);
    } else {
      target.setItem(CREATOR_TOKENS_STORAGE_KEY, JSON.stringify(map));
    }
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

export function getCreatorToken(collectionId: string, storage?: Storage): string | null {
  const normalized = collectionId.trim().toLowerCase();
  if (!isLowerHex64(normalized)) return null;
  const map = readTokenMap(storage);
  return map[normalized] ?? null;
}

export function setCreatorToken(
  collectionId: string,
  token: string,
  storage?: Storage,
): void {
  const normalized = collectionId.trim().toLowerCase();
  const cleanToken = token.trim();
  if (!isLowerHex64(normalized) || !cleanToken) return;
  const map = readTokenMap(storage);
  map[normalized] = cleanToken;
  writeTokenMap(map, storage);
}

export function removeCreatorToken(collectionId: string, storage?: Storage): void {
  const normalized = collectionId.trim().toLowerCase();
  const map = readTokenMap(storage);
  if (normalized in map) {
    delete map[normalized];
    writeTokenMap(map, storage);
  }
}

export function listManagedCollectionIds(storage?: Storage): string[] {
  return Object.keys(readTokenMap(storage));
}
