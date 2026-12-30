import {
  LISTING_MAX_ASK_MICRONOID,
  MAX_DROP_ALLOWLIST_ENTRIES,
  MAX_MANIFEST_DESC_BYTES,
  MAX_MANIFEST_DESC_CHARS,
  MAX_MANIFEST_NAME_BYTES,
  MAX_MANIFEST_NAME_CHARS,
  MICRONOID_PER_NOID,
  MIN_LISTING_PRICE_MICRONOID,
  NFT_BATCH_LIMIT,
  NFT_FEE_CREDIT_MICRONOID,
} from "./constants.js";
import {
  isLowerHex64,
  validateHttpsWebsite,
  validateSafeText,
} from "./validation.js";

// --- Drops Domain Types ---

export type DropPhase =
  | "upcoming"
  | "allowlist"
  | "live"
  | "completed"
  | "ended";

export type DropEditionStatus = "unlisted" | "listed" | "sold" | "cancelled";

export type DropListingStrategy = "list_now" | "list_when_live";

export type DropActivityType =
  | "created"
  | "minted"
  | "listed"
  | "sold"
  | "cancelled"
  | "schedule_updated"
  | "allowlist_updated";

export interface DropAttribute {
  trait_type: string;
  value: string;
}

export interface DropEditionRecord {
  collectionId: string;
  serial: number;
  name?: string | null;
  metadataHash: string;
  imageHash?: string | null;
  attributes: DropAttribute[];
  rarityScore?: number | null;
  rarityRank?: number | null;
  status: DropEditionStatus;
  ownerAddress?: string | null;
  askMicronoid?: string | null;
  listingExpiryHeight?: number | null;
  listedTxid?: string | null;
  soldTxid?: string | null;
  buyerAddress?: string | null;
  soldPriceMicronoid?: string | null;
  soldAt?: string | null;
  reservedBy?: string | null;
  reservedUntil?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface DropAllowlistEntry {
  collectionId?: string;
  address: string;
  maxAllocation?: number | null;
  createdAt?: string;
}

export interface DropActivityRecord {
  id: string;
  collectionId: string;
  type: DropActivityType;
  serial?: number | null;
  actorAddress?: string | null;
  priceMicronoid?: string | null;
  txid?: string | null;
  details?: Record<string, unknown> | null;
  createdAt: string;
}

export interface DropTraitValueSummary {
  value: string;
  count: number;
  percent: number;
}

export interface DropTraitSummary {
  traitType: string;
  values: DropTraitValueSummary[];
}

export interface DropSummary {
  collectionId: string;
  creatorAddress: string;
  name: string;
  description?: string | null;
  website?: string | null;
  coverImageHash?: string | null;
  collectionMetadataHash: string;
  totalSupply: number;
  mintedCount: number;
  listedCount: number;
  soldCount: number;
  remainingSupply: number;
  mintPriceMicronoid: string;
  allowlistEnabled: boolean;
  allowlistStartAt?: string | null;
  allowlistPriceMicronoid?: string | null;
  startAt?: string | null;
  endAt?: string | null;
  startHeight?: number | null;
  endHeight?: number | null;
  maxPerAddress: number | null;
  maxPerTx: number;
  listingStrategy: DropListingStrategy;
  phase: DropPhase;
  published: boolean;
  syncedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DropBuyerEligibility {
  address: string;
  isAllowlisted: boolean;
  allowlistAllocation: number | null;
  purchasedCount: number;
  activeReservedCount: number;
  effectiveMaxPerAddress: number | null;
  remainingAllowance: number | null;
  canBuyNow: boolean;
  effectivePriceMicronoid: string;
  reason?: string;
}

export interface DropDetailResponse {
  drop: DropSummary;
  editions: DropEditionRecord[];
  traits: DropTraitSummary[];
  activity: DropActivityRecord[];
  serverNow: string;
  currentHeight: number | null;
  allowlistCount: number;
  eligibility?: DropBuyerEligibility | null;
}

export interface DropsListResponse {
  items: DropSummary[];
  serverNow: string;
  currentHeight: number | null;
  total: number;
}

export interface DropCostBreakdown {
  askMicronoid: string;
  feeCreditMicronoid: string;
  totalSellerPaymentMicronoid: string;
  quantity: number;
  totalAskMicronoid: string;
  totalFeeCreditMicronoid: string;
  grandTotalMicronoid: string;
}

export interface DropConfigInput {
  mintPriceMicronoid: string;
  maxPerAddress?: number | string | null;
  maxPerTx?: number | string | null;
  startAt?: string | null;
  endAt?: string | null;
  startHeight?: number | string | null;
  endHeight?: number | string | null;
  allowlistEnabled?: boolean;
  allowlistStartAt?: string | null;
  allowlistPriceMicronoid?: string | null;
  listingStrategy?: DropListingStrategy | null;
}

export interface ValidatedDropConfig {
  mintPriceMicronoid: string;
  maxPerAddress: number | null;
  maxPerTx: number;
  startAt: string | null;
  endAt: string | null;
  startHeight: number | null;
  endHeight: number | null;
  allowlistEnabled: boolean;
  allowlistStartAt: string | null;
  allowlistPriceMicronoid: string | null;
  listingStrategy: DropListingStrategy;
}

export interface RegisterDropEditionInput {
  serial: number;
  name?: string | null;
  metadataHash: string;
  imageHash?: string | null;
  attributes?: DropAttribute[];
  status?: DropEditionStatus;
  askMicronoid?: string | null;
  listingExpiryHeight?: number | null;
  listedTxid?: string | null;
}

export interface RegisterDropPayload extends DropConfigInput {
  collectionId: string;
  creatorAddress: string;
  name: string;
  description?: string | null;
  website?: string | null;
  coverImageHash?: string | null;
  collectionMetadataHash: string;
  totalSupply: number;
  mintedCount?: number;
  proofReceiptHex: string;
  published?: boolean;
  editions?: RegisterDropEditionInput[];
  allowlist?: Array<{ address: string; maxAllocation?: number | null }>;
}

export interface UpdateDropPayload {
  name?: string;
  description?: string | null;
  website?: string | null;
  coverImageHash?: string | null;
  mintPriceMicronoid?: string;
  maxPerAddress?: number | null;
  maxPerTx?: number | null;
  startAt?: string | null;
  endAt?: string | null;
  startHeight?: number | null;
  endHeight?: number | null;
  allowlistEnabled?: boolean;
  allowlistStartAt?: string | null;
  allowlistPriceMicronoid?: string | null;
  listingStrategy?: DropListingStrategy;
  published?: boolean;
}

export interface UpsertEditionsPayload {
  editions: RegisterDropEditionInput[];
}

export interface UpdateAllowlistPayload {
  mode: "replace" | "merge";
  entries: Array<{ address: string; maxAllocation?: number | null }>;
}

export interface ReserveEditionsPayload {
  buyerAddress: string;
  serials?: number[];
  quantity?: number;
  ttlSeconds?: number;
}

export interface ReserveEditionsResponse {
  reservationId: string;
  collectionId: string;
  buyerAddress: string;
  serials: number[];
  expiresAt: string;
  cost: DropCostBreakdown;
}

export interface ConfirmPurchasePayload {
  buyerAddress: string;
  serial: number;
  txid: string;
  receiptHex: string;
  reservationId?: string | null;
  priceMicronoid?: string | null;
}

export interface ConfirmListingChangePayload {
  action: "list" | "cancel";
  serial: number;
  txid: string;
  receiptHex: string;
  askMicronoid?: string | null;
  expiryHeight?: number | null;
}

export type LaunchpadRoute =
  | { stage: "studio" }
  | { stage: "generate" }
  | { stage: "launch" }
  | { stage: "drops"; collectionId?: string };

// --- Validation & Pure Math Helpers ---

const PARANO1D_ADDRESS_RE = /^o1[a-z0-9]{6,126}$/;
const DECIMAL_UINT_RE = /^(?:0|[1-9][0-9]*)$/;
const ISO_UTC_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,6})?)?(Z|([+-])(\d{2}):(\d{2}))$/;

export function isValidParano1dAddress(address: string): boolean {
  return typeof address === "string" && PARANO1D_ADDRESS_RE.test(address);
}

export function formatNoidCompact(micronoid: bigint | string): string {
  const value = typeof micronoid === "bigint" ? micronoid : BigInt(micronoid);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / MICRONOID_PER_NOID;
  const frac = abs % MICRONOID_PER_NOID;
  if (frac === 0n) {
    return `${negative ? "-" : ""}${whole.toString()}`;
  }
  const fracStr = frac.toString().padStart(6, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole.toString()}.${fracStr}`;
}

function parseOptionalPositiveInt(
  raw: number | string | null | undefined,
  label: string,
): { ok: true; value: number | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: null };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") {
      return { ok: true, value: null };
    }
    if (!DECIMAL_UINT_RE.test(trimmed)) {
      return { ok: false, error: `${label} must be a positive integer` };
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      return { ok: false, error: `${label} must be a positive integer` };
    }
    return { ok: true, value: parsed };
  }
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 1) {
      return { ok: false, error: `${label} must be a positive integer` };
    }
    return { ok: true, value: raw };
  }
  return { ok: false, error: `${label} must be a positive integer` };
}

function parseOptionalIsoUtc(
  raw: string | null | undefined,
  label: string,
):
  | { ok: true; value: string | null; ms: number | null }
  | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: null, ms: null };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: `${label} must be an ISO 8601 UTC timestamp` };
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { ok: true, value: null, ms: null };
  }
  const match = ISO_UTC_RE.exec(trimmed);
  if (!match) {
    return {
      ok: false,
      error: `${label} must be a valid ISO 8601 timestamp with timezone (e.g. Z)`,
    };
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  const tzHour = match[9] ? Number(match[9]) : 0;
  const tzMinute = match[10] ? Number(match[10]) : 0;
  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    tzHour > 23 ||
    tzMinute > 59
  ) {
    return { ok: false, error: `${label} is not a valid date/time` };
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    return { ok: false, error: `${label} is not a valid date/time` };
  }
  return { ok: true, value: new Date(ms).toISOString(), ms };
}

function parseMicronoidPrice(
  raw: string,
  label: string,
): { ok: true; value: bigint; str: string } | { ok: false; error: string } {
  if (typeof raw !== "string") {
    return { ok: false, error: `${label} must be a canonical decimal micronoid string` };
  }
  const trimmed = raw.trim();
  if (!DECIMAL_UINT_RE.test(trimmed)) {
    return {
      ok: false,
      error: `${label} must be a canonical unsigned integer in micronoid`,
    };
  }
  const parsed = BigInt(trimmed);
  if (parsed === 0n) {
    return {
      ok: false,
      error: `${label} cannot be 0 on parano1d v2.1.0; minimum listing price is 1 micronoid (0.000001 NOID). Use the Free Mint preset (0.000001 NOID min).`,
    };
  }
  if (parsed < MIN_LISTING_PRICE_MICRONOID) {
    return {
      ok: false,
      error: `${label} must be at least ${MIN_LISTING_PRICE_MICRONOID.toString()} micronoid (0.000001 NOID)`,
    };
  }
  if (parsed > LISTING_MAX_ASK_MICRONOID) {
    return {
      ok: false,
      error: `${label} exceeds maximum listing price (${LISTING_MAX_ASK_MICRONOID.toString()} micronoid)`,
    };
  }
  return { ok: true, value: parsed, str: parsed.toString() };
}

export function validateDropConfig(
  input: DropConfigInput,
):
  | { ok: true; value: ValidatedDropConfig }
  | { ok: false; error: string; fieldErrors: Record<string, string> } {
  const fieldErrors: Record<string, string> = {};

  const priceRes = parseMicronoidPrice(input.mintPriceMicronoid, "Mint price");
  if (!priceRes.ok) {
    fieldErrors.mintPriceMicronoid = priceRes.error;
  }

  const maxPerAddressRes = parseOptionalPositiveInt(
    input.maxPerAddress,
    "Max per address",
  );
  if (!maxPerAddressRes.ok) {
    fieldErrors.maxPerAddress = maxPerAddressRes.error;
  }

  const maxPerTxRes = parseOptionalPositiveInt(input.maxPerTx, "Max per transaction");
  let maxPerTx = NFT_BATCH_LIMIT;
  if (!maxPerTxRes.ok) {
    fieldErrors.maxPerTx = maxPerTxRes.error;
  } else if (maxPerTxRes.value !== null) {
    if (maxPerTxRes.value > NFT_BATCH_LIMIT) {
      fieldErrors.maxPerTx = `Max per transaction cannot exceed protocol limit (${NFT_BATCH_LIMIT})`;
    } else {
      maxPerTx = maxPerTxRes.value;
    }
  }

  const startAtRes = parseOptionalIsoUtc(input.startAt, "Start time");
  if (!startAtRes.ok) {
    fieldErrors.startAt = startAtRes.error;
  }

  const endAtRes = parseOptionalIsoUtc(input.endAt, "End time");
  if (!endAtRes.ok) {
    fieldErrors.endAt = endAtRes.error;
  }

  if (
    startAtRes.ok &&
    endAtRes.ok &&
    startAtRes.ms !== null &&
    endAtRes.ms !== null &&
    endAtRes.ms <= startAtRes.ms
  ) {
    fieldErrors.endAt = "End time must be after start time";
  }

  const startHeightRes = parseOptionalPositiveInt(input.startHeight, "Start height");
  if (!startHeightRes.ok) {
    fieldErrors.startHeight = startHeightRes.error;
  }

  const endHeightRes = parseOptionalPositiveInt(input.endHeight, "End height");
  if (!endHeightRes.ok) {
    fieldErrors.endHeight = endHeightRes.error;
  }

  if (
    startHeightRes.ok &&
    endHeightRes.ok &&
    startHeightRes.value !== null &&
    endHeightRes.value !== null &&
    endHeightRes.value <= startHeightRes.value
  ) {
    fieldErrors.endHeight = "End height must be greater than start height";
  }

  const allowlistEnabled = Boolean(input.allowlistEnabled);
  const allowlistStartAtRes = parseOptionalIsoUtc(
    input.allowlistStartAt,
    "Allowlist start time",
  );
  if (!allowlistStartAtRes.ok) {
    fieldErrors.allowlistStartAt = allowlistStartAtRes.error;
  } else if (
    allowlistEnabled &&
    startAtRes.ok &&
    allowlistStartAtRes.ms !== null &&
    startAtRes.ms !== null &&
    allowlistStartAtRes.ms >= startAtRes.ms
  ) {
    fieldErrors.allowlistStartAt =
      "Allowlist start time must be earlier than public start time";
  } else if (
    allowlistEnabled &&
    endAtRes.ok &&
    allowlistStartAtRes.ms !== null &&
    endAtRes.ms !== null &&
    endAtRes.ms <= allowlistStartAtRes.ms
  ) {
    fieldErrors.endAt = "End time must be after allowlist start time";
  }

  let allowlistPriceMicronoid: string | null = null;
  if (
    input.allowlistPriceMicronoid !== undefined &&
    input.allowlistPriceMicronoid !== null
  ) {
    if (typeof input.allowlistPriceMicronoid !== "string") {
      fieldErrors.allowlistPriceMicronoid =
        "Allowlist price must be a canonical decimal micronoid string";
    } else if (input.allowlistPriceMicronoid.trim() !== "") {
      const alPriceRes = parseMicronoidPrice(
        input.allowlistPriceMicronoid,
        "Allowlist price",
      );
      if (!alPriceRes.ok) {
        fieldErrors.allowlistPriceMicronoid = alPriceRes.error;
      } else {
        allowlistPriceMicronoid = alPriceRes.str;
      }
    }
  }

  const listingStrategy: DropListingStrategy =
    input.listingStrategy ?? "list_now";
  if (listingStrategy !== "list_now" && listingStrategy !== "list_when_live") {
    fieldErrors.listingStrategy =
      'Listing strategy must be "list_now" or "list_when_live"';
  }

  const firstError = Object.values(fieldErrors)[0];
  if (firstError) {
    return { ok: false, error: firstError, fieldErrors };
  }

  return {
    ok: true,
    value: {
      mintPriceMicronoid: (priceRes as { ok: true; str: string }).str,
      maxPerAddress: (maxPerAddressRes as { ok: true; value: number | null }).value,
      maxPerTx,
      startAt: (startAtRes as { ok: true; value: string | null }).value,
      endAt: (endAtRes as { ok: true; value: string | null }).value,
      startHeight: (startHeightRes as { ok: true; value: number | null }).value,
      endHeight: (endHeightRes as { ok: true; value: number | null }).value,
      allowlistEnabled,
      allowlistStartAt: (allowlistStartAtRes as { ok: true; value: string | null }).value,
      allowlistPriceMicronoid,
      listingStrategy,
    },
  };
}

export function validateDropMetadata(input: {
  name: string;
  description?: string | null;
  website?: string | null;
  coverImageHash?: string | null;
}): { ok: true } | { ok: false; error: string } {
  if (typeof input.name !== "string" || input.name.length === 0) {
    return { ok: false, error: "Drop name is required" };
  }
  const nameCheck = validateSafeText(
    input.name,
    MAX_MANIFEST_NAME_BYTES,
    MAX_MANIFEST_NAME_CHARS,
    false,
  );
  if (!nameCheck.ok) {
    return { ok: false, error: `Invalid drop name: ${nameCheck.error}` };
  }
  if (input.description !== undefined && input.description !== null && input.description !== "") {
    const descCheck = validateSafeText(
      input.description,
      MAX_MANIFEST_DESC_BYTES,
      MAX_MANIFEST_DESC_CHARS,
      true,
    );
    if (!descCheck.ok) {
      return { ok: false, error: `Invalid drop description: ${descCheck.error}` };
    }
  }
  if (input.website !== undefined && input.website !== null && input.website !== "") {
    const webCheck = validateHttpsWebsite(input.website);
    if (!webCheck.ok) {
      return { ok: false, error: webCheck.error };
    }
  }
  if (
    input.coverImageHash !== undefined &&
    input.coverImageHash !== null &&
    input.coverImageHash !== "" &&
    !isLowerHex64(input.coverImageHash)
  ) {
    return {
      ok: false,
      error: "coverImageHash must be 64 lowercase hexadecimal characters",
    };
  }
  return { ok: true };
}

export function deriveDropPhase(
  drop: {
    totalSupply: number;
    soldCount: number;
    allowlistEnabled?: boolean;
    allowlistStartAt?: string | null;
    startAt?: string | null;
    endAt?: string | null;
    startHeight?: number | null;
    endHeight?: number | null;
  },
  nowMs: number,
  currentHeight: number | null = null,
): DropPhase {
  if (drop.totalSupply > 0 && drop.soldCount >= drop.totalSupply) {
    return "completed";
  }

  const endAtMs = drop.endAt ? Date.parse(drop.endAt) : null;
  if (
    (endAtMs !== null && Number.isFinite(endAtMs) && nowMs >= endAtMs) ||
    (drop.endHeight !== undefined &&
      drop.endHeight !== null &&
      currentHeight !== null &&
      currentHeight >= drop.endHeight)
  ) {
    return "ended";
  }

  const startAtMs = drop.startAt ? Date.parse(drop.startAt) : null;
  const allowlistStartMs =
    drop.allowlistEnabled && drop.allowlistStartAt
      ? Date.parse(drop.allowlistStartAt)
      : null;

  const hasValidStartAt = startAtMs !== null && Number.isFinite(startAtMs);
  const hasValidAllowlistStart =
    allowlistStartMs !== null && Number.isFinite(allowlistStartMs);

  const beforePublicHeight =
    drop.startHeight !== undefined &&
    drop.startHeight !== null &&
    currentHeight !== null &&
    currentHeight < drop.startHeight;

  if (hasValidAllowlistStart) {
    if (nowMs < allowlistStartMs) {
      return "upcoming";
    }
    if ((hasValidStartAt && nowMs < startAtMs) || beforePublicHeight) {
      return "allowlist";
    }
    return "live";
  }

  if ((hasValidStartAt && nowMs < startAtMs) || beforePublicHeight) {
    return "upcoming";
  }

  return "live";
}

export function computeDropCostBreakdown(
  askMicronoid: string | bigint,
  quantity = 1,
): DropCostBreakdown {
  if (!Number.isSafeInteger(quantity) || quantity < 1) {
    throw new RangeError("quantity must be a positive safe integer");
  }
  const ask =
    typeof askMicronoid === "bigint" ? askMicronoid : BigInt(askMicronoid);
  if (ask < MIN_LISTING_PRICE_MICRONOID) {
    throw new RangeError(
      `askMicronoid must be at least ${MIN_LISTING_PRICE_MICRONOID.toString()} micronoid`,
    );
  }
  const qty = BigInt(quantity);
  const feeCredit = NFT_FEE_CREDIT_MICRONOID;
  const perSeller = ask + feeCredit;
  const totalAsk = ask * qty;
  const totalFeeCredit = feeCredit * qty;
  const grandTotal = perSeller * qty;

  return {
    askMicronoid: ask.toString(),
    feeCreditMicronoid: feeCredit.toString(),
    totalSellerPaymentMicronoid: perSeller.toString(),
    quantity,
    totalAskMicronoid: totalAsk.toString(),
    totalFeeCreditMicronoid: totalFeeCredit.toString(),
    grandTotalMicronoid: grandTotal.toString(),
  };
}

export function computeRarityRanks<
  T extends { serial: number; attributes?: DropAttribute[] | null },
>(
  editions: readonly T[],
): Array<T & { rarityScore: number | null; rarityRank: number | null }> {
  if (editions.length === 0) {
    return [];
  }

  const total = editions.length;
  const counts = new Map<string, number>();
  let anyTraits = false;

  for (const edition of editions) {
    const attrs = edition.attributes ?? [];
    if (attrs.length > 0) {
      anyTraits = true;
    }
    const seenForEdition = new Set<string>();
    for (const attr of attrs) {
      const key = `${attr.trait_type}\0${attr.value}`;
      if (!seenForEdition.has(key)) {
        seenForEdition.add(key);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
  }

  if (!anyTraits) {
    return editions.map((edition) => ({
      ...edition,
      rarityScore: null,
      rarityRank: null,
    }));
  }

  const scored = editions.map((edition, idx) => {
    const attrs = edition.attributes ?? [];
    let score = 0;
    const seenForEdition = new Set<string>();
    for (const attr of attrs) {
      const key = `${attr.trait_type}\0${attr.value}`;
      if (seenForEdition.has(key)) continue;
      seenForEdition.add(key);
      const freq = counts.get(key) ?? total;
      score += total / freq;
    }
    const rounded = Math.round(score * 1000) / 1000;
    return { idx, serial: edition.serial, score: rounded };
  });

  const order = [...scored].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.serial - b.serial;
  });

  const rankByIdx = new Map<number, number>();
  order.forEach((entry, pos) => {
    rankByIdx.set(entry.idx, pos + 1);
  });

  return editions.map((edition, idx) => ({
    ...edition,
    rarityScore: scored[idx]!.score,
    rarityRank: rankByIdx.get(idx)!,
  }));
}

export function computeTraitSummaries(
  editions: ReadonlyArray<{ attributes?: DropAttribute[] | null }>,
): DropTraitSummary[] {
  const total = editions.length;
  if (total === 0) {
    return [];
  }

  const byTrait = new Map<string, Map<string, number>>();
  for (const edition of editions) {
    const seen = new Set<string>();
    for (const attr of edition.attributes ?? []) {
      const key = `${attr.trait_type}\0${attr.value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      let values = byTrait.get(attr.trait_type);
      if (!values) {
        values = new Map<string, number>();
        byTrait.set(attr.trait_type, values);
      }
      values.set(attr.value, (values.get(attr.value) ?? 0) + 1);
    }
  }

  return [...byTrait.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([traitType, values]) => ({
      traitType,
      values: [...values.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([value, count]) => ({
          value,
          count,
          percent: Math.round((count / total) * 1000) / 10,
        })),
    }));
}

export function parseAllowlistText(text: string): {
  entries: Array<{ address: string; maxAllocation: number | null }>;
  invalidLines: Array<{ line: number; raw: string; error: string }>;
  duplicateCount: number;
} {
  const lines = text.split(/\r?\n/);
  const seen = new Set<string>();
  const entries: Array<{ address: string; maxAllocation: number | null }> = [];
  const invalidLines: Array<{ line: number; raw: string; error: string }> = [];
  let duplicateCount = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    if (
      entries.length === 0 &&
      invalidLines.length === 0 &&
      /^address(?:\s*,\s*(?:max|max_allocation|allocation|limit))?$/i.test(trimmed)
    ) {
      continue;
    }

    const parts = trimmed.split(",").map((p) => p.trim());
    if (parts.length > 2) {
      invalidLines.push({
        line: i + 1,
        raw: trimmed,
        error: "Expected 'o1...' or 'o1...,maxAllocation'",
      });
      continue;
    }

    const address = parts[0]!;
    if (!isValidParano1dAddress(address)) {
      invalidLines.push({
        line: i + 1,
        raw: trimmed,
        error: "Invalid Parano1d o1... address",
      });
      continue;
    }

    let maxAllocation: number | null = null;
    if (parts.length === 2 && parts[1] !== "") {
      if (!DECIMAL_UINT_RE.test(parts[1]!)) {
        invalidLines.push({
          line: i + 1,
          raw: trimmed,
          error: "maxAllocation must be a positive integer",
        });
        continue;
      }
      const parsed = Number(parts[1]!);
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        invalidLines.push({
          line: i + 1,
          raw: trimmed,
          error: "maxAllocation must be a positive integer",
        });
        continue;
      }
      maxAllocation = parsed;
    }

    if (seen.has(address)) {
      duplicateCount += 1;
      continue;
    }

    if (entries.length >= MAX_DROP_ALLOWLIST_ENTRIES) {
      invalidLines.push({
        line: i + 1,
        raw: trimmed,
        error: `Allowlist exceeds maximum of ${MAX_DROP_ALLOWLIST_ENTRIES} entries`,
      });
      break;
    }

    seen.add(address);
    entries.push({ address, maxAllocation });
  }

  return { entries, invalidLines, duplicateCount };
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatCountdown(targetMs: number, nowMs: number): string {
  if (!Number.isFinite(targetMs) || !Number.isFinite(nowMs)) {
    return "00:00";
  }
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) {
    return "00:00";
  }
  const totalSeconds = Math.ceil(diffMs / 1000);
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;

  if (days > 0) {
    return `${days}d ${pad2(hours)}h ${pad2(minutes)}m ${pad2(seconds)}s`;
  }
  if (hours > 0) {
    return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`;
  }
  return `${pad2(minutes)}:${pad2(seconds)}`;
}

export function parseLaunchpadHash(hash: string): LaunchpadRoute {
  const cleaned = hash.trim().replace(/^#\/?/, "").split("?")[0] ?? "";
  if (!cleaned || cleaned === "studio") {
    return { stage: "studio" };
  }
  if (cleaned === "generate") {
    return { stage: "generate" };
  }
  if (cleaned === "launch") {
    return { stage: "launch" };
  }
  if (cleaned === "drops") {
    return { stage: "drops" };
  }
  if (cleaned.startsWith("drops/")) {
    const id = cleaned
      .slice("drops/".length)
      .replace(/\/+$/, "")
      .trim()
      .toLowerCase();
    if (isLowerHex64(id)) {
      return { stage: "drops", collectionId: id };
    }
    return { stage: "drops" };
  }
  return { stage: "studio" };
}

export function formatLaunchpadHash(route: LaunchpadRoute): string {
  if (route.stage === "drops" && route.collectionId) {
    return `#/drops/${route.collectionId.toLowerCase()}`;
  }
  return `#/${route.stage}`;
}
