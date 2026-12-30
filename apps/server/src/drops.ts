import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Context, Hono } from "hono";
import {
  DEFAULT_DROP_RESERVATION_TTL_SECONDS,
  LISTING_MAX_ASK_MICRONOID,
  MAX_DROP_ALLOWLIST_ENTRIES,
  MIN_LISTING_PRICE_MICRONOID,
  NFT_FEE_CREDIT_MICRONOID,
  computeDropCostBreakdown,
  computeTraitSummaries,
  deriveDropPhase,
  isLowerHex64,
  isValidParano1dAddress,
  validateDropConfig,
  validateDropMetadata,
  type ConfirmListingChangePayload,
  type ConfirmPurchasePayload,
  type DropBuyerEligibility,
  type DropDetailResponse,
  type DropEditionRecord,
  type DropEditionStatus,
  type DropPhase,
  type DropSummary,
  type DropsListResponse,
  type RegisterDropEditionInput,
  type RegisterDropPayload,
  type ReserveEditionsPayload,
  type ReserveEditionsResponse,
  type UpdateAllowlistPayload,
  type UpdateDropPayload,
  type UpsertEditionsPayload,
} from "@pylon-launchpad/shared";
import type { ServerConfig } from "./config.js";
import {
  DropStoreError,
  recomputeEditionRarityAndSave,
  toDropSummary,
  type DropDbRow,
  type DropsStore,
} from "./drops-store.js";
import {
  fetchCurrentChainHeight,
  fetchLiveListingOnChain,
  syncDropFromChain,
  verifyConfirmedReceipt,
} from "./drops-sync.js";
import { SupabaseError } from "./supabase.js";

const VALID_PHASES = new Set<string>(["all", "upcoming", "allowlist", "live", "completed", "ended"]);
const VALID_EDITION_STATUSES = new Set<DropEditionStatus>(["unlisted", "listed", "sold", "cancelled"]);
const MAX_DROPS_BODY_BYTES = 2 * 1024 * 1024;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function generateCreatorToken(): string {
  return randomBytes(32).toString("hex");
}

function verifyCreatorToken(providedToken: string | undefined, storedHashHex: string): boolean {
  if (!providedToken || !providedToken.trim()) {
    return false;
  }
  const actualHash = sha256Hex(providedToken.trim());
  const a = Buffer.from(actualHash, "hex");
  const b = Buffer.from(storedHashHex, "hex");
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

async function readJsonBody(
  c: Context,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; status: 400 | 413; error: string }> {
  const cl = c.req.header("content-length");
  if (cl) {
    const parsedLen = Number.parseInt(cl, 10);
    if (Number.isFinite(parsedLen) && parsedLen > MAX_DROPS_BODY_BYTES) {
      return { ok: false, status: 413, error: "Request body exceeds maximum size" };
    }
  }

  let buf: ArrayBuffer;
  try {
    buf = await c.req.raw.arrayBuffer();
  } catch {
    return { ok: false, status: 400, error: "Failed to read request body" };
  }
  if (buf.byteLength > MAX_DROPS_BODY_BYTES) {
    return { ok: false, status: 413, error: "Request body exceeds maximum size" };
  }

  try {
    const text = UTF8_DECODER.decode(buf);
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: "Request body must be a JSON object" };
    }
    return { ok: true, data: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, status: 400, error: "Invalid JSON body" };
  }
}

function handleStoreError(c: Context, err: unknown): Response {
  if (err instanceof DropStoreError) {
    return c.json({ error: err.message, code: err.code }, err.status as 400 | 403 | 404 | 409 | 502);
  }
  if (err instanceof SupabaseError) {
    const status = err.status >= 400 && err.status <= 599 ? err.status : 502;
    return c.json({ error: err.message }, status as 400 | 403 | 404 | 409 | 502 | 504);
  }
  return c.json({ error: "Internal drops service error" }, 500);
}

function parseCanonicalAskMicronoid(raw: unknown): string | null {
  if (typeof raw !== "string" && typeof raw !== "number") {
    return null;
  }
  const trimmed = String(raw).trim();
  if (!/^[1-9][0-9]{0,18}$/.test(trimmed)) {
    return null;
  }
  const parsed = BigInt(trimmed);
  if (parsed < MIN_LISTING_PRICE_MICRONOID || parsed > LISTING_MAX_ASK_MICRONOID) {
    return null;
  }
  return parsed.toString();
}

function sanitizeEditionInputs(
  collectionId: string,
  rawEditions: RegisterDropEditionInput[],
  totalSupply: number,
  defaultAskMicronoid: string,
): { ok: true; editions: DropEditionRecord[] } | { ok: false; error: string } {
  const result: DropEditionRecord[] = [];
  const seen = new Set<number>();

  for (const ed of rawEditions) {
    if (!Number.isSafeInteger(ed.serial) || ed.serial < 1 || ed.serial > totalSupply) {
      return { ok: false, error: `Edition serial must be an integer between 1 and ${totalSupply}` };
    }
    if (seen.has(ed.serial)) {
      return { ok: false, error: `Duplicate edition serial: ${ed.serial}` };
    }
    seen.add(ed.serial);

    if (!isLowerHex64(ed.metadataHash)) {
      return { ok: false, error: `Edition #${ed.serial} has invalid metadataHash` };
    }
    if (ed.imageHash && !isLowerHex64(ed.imageHash)) {
      return { ok: false, error: `Edition #${ed.serial} has invalid imageHash` };
    }
    const status: DropEditionStatus = ed.status ?? "unlisted";
    if (!VALID_EDITION_STATUSES.has(status)) {
      return { ok: false, error: `Edition #${ed.serial} has invalid status` };
    }
    const attributes = Array.isArray(ed.attributes)
      ? ed.attributes
          .filter(
            (a) =>
              a &&
              typeof a.trait_type === "string" &&
              typeof a.value === "string" &&
              a.trait_type.trim().length > 0 &&
              a.value.trim().length > 0,
          )
          .map((a) => ({
            trait_type: a.trait_type.trim().slice(0, 64),
            value: a.value.trim().slice(0, 128),
          }))
      : [];

    let askMicronoid: string | null = null;
    if (ed.askMicronoid !== undefined && ed.askMicronoid !== null && ed.askMicronoid !== "") {
      const parsedAsk = parseCanonicalAskMicronoid(ed.askMicronoid);
      if (!parsedAsk) {
        return {
          ok: false,
          error: `Edition #${ed.serial} askMicronoid must be between ${MIN_LISTING_PRICE_MICRONOID.toString()} and ${LISTING_MAX_ASK_MICRONOID.toString()} micronoid`,
        };
      }
      askMicronoid = parsedAsk;
    } else if (status === "listed") {
      askMicronoid = defaultAskMicronoid;
    }

    result.push({
      collectionId,
      serial: ed.serial,
      name: typeof ed.name === "string" && ed.name.trim() ? ed.name.trim().slice(0, 64) : null,
      metadataHash: ed.metadataHash,
      imageHash: ed.imageHash ?? null,
      attributes,
      status,
      askMicronoid,
      listingExpiryHeight:
        typeof ed.listingExpiryHeight === "number" &&
        Number.isSafeInteger(ed.listingExpiryHeight) &&
        ed.listingExpiryHeight >= 1
          ? ed.listingExpiryHeight
          : null,
      listedTxid: ed.listedTxid && isLowerHex64(ed.listedTxid) ? ed.listedTxid : null,
    });
  }

  return { ok: true, editions: result };
}

function sanitizeAllowlistEntries(
  rawEntries: Array<{ address: string; maxAllocation?: number | null }>,
): { ok: true; entries: Array<{ address: string; maxAllocation: number | null }> } | { ok: false; error: string } {
  if (!Array.isArray(rawEntries)) {
    return { ok: false, error: "Allowlist entries must be an array" };
  }
  if (rawEntries.length > MAX_DROP_ALLOWLIST_ENTRIES) {
    return {
      ok: false,
      error: `Allowlist exceeds maximum limit of ${MAX_DROP_ALLOWLIST_ENTRIES} entries`,
    };
  }
  const map = new Map<string, number | null>();
  for (let i = 0; i < rawEntries.length; i += 1) {
    const entry = rawEntries[i];
    if (!entry || typeof entry.address !== "string") {
      return { ok: false, error: `Allowlist entry #${i + 1} is missing an address` };
    }
    const addr = entry.address.trim().toLowerCase();
    if (!isValidParano1dAddress(addr)) {
      return { ok: false, error: `Invalid Parano1d address in allowlist entry #${i + 1}` };
    }
    let maxAllocation: number | null = null;
    if (entry.maxAllocation !== undefined && entry.maxAllocation !== null) {
      if (!Number.isSafeInteger(entry.maxAllocation) || entry.maxAllocation < 1) {
        return {
          ok: false,
          error: `Allowlist entry #${i + 1} maxAllocation must be a positive integer`,
        };
      }
      maxAllocation = entry.maxAllocation;
    }
    map.set(addr, maxAllocation);
  }
  return {
    ok: true,
    entries: [...map.entries()].map(([address, maxAllocation]) => ({ address, maxAllocation })),
  };
}

function sortDrops(items: DropSummary[], sortKey: string): DropSummary[] {
  const copy = [...items];
  switch (sortKey) {
    case "price_asc":
      return copy.sort((a, b) => {
        const diff = BigInt(a.mintPriceMicronoid) - BigInt(b.mintPriceMicronoid);
        return diff < 0n ? -1 : diff > 0n ? 1 : 0;
      });
    case "price_desc":
      return copy.sort((a, b) => {
        const diff = BigInt(b.mintPriceMicronoid) - BigInt(a.mintPriceMicronoid);
        return diff < 0n ? -1 : diff > 0n ? 1 : 0;
      });
    case "progress":
      return copy.sort((a, b) => {
        const ratioA = a.totalSupply > 0 ? a.soldCount / a.totalSupply : 0;
        const ratioB = b.totalSupply > 0 ? b.soldCount / b.totalSupply : 0;
        return ratioB - ratioA;
      });
    case "ending_soon":
      return copy.sort((a, b) => {
        const tA = a.endAt ? Date.parse(a.endAt) : Number.POSITIVE_INFINITY;
        const tB = b.endAt ? Date.parse(b.endAt) : Number.POSITIVE_INFINITY;
        return tA - tB;
      });
    case "newest":
    default:
      return copy.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  }
}

async function computeEligibility(
  store: DropsStore,
  row: DropDbRow,
  phase: DropPhase,
  address: string,
  nowIso: string,
): Promise<DropBuyerEligibility> {
  const alEntry = await store.getAllowlistEntry(row.collectionId, address);
  const isAllowlisted = alEntry !== null;
  const allowlistAllocation = alEntry?.maxAllocation ?? null;
  const purchasedCount = await store.getPurchasedCountForBuyer(row.collectionId, address);
  const activeRes = await store.getActiveReservations(row.collectionId, nowIso);
  const activeReservedCount = activeRes.filter((r) => r.buyerAddress === address).length;

  let effectiveMaxPerAddress = row.maxPerAddress;
  if (phase === "allowlist" && allowlistAllocation !== null) {
    effectiveMaxPerAddress =
      effectiveMaxPerAddress !== null
        ? Math.min(effectiveMaxPerAddress, allowlistAllocation)
        : allowlistAllocation;
  }

  const remainingAllowance =
    effectiveMaxPerAddress !== null
      ? Math.max(0, effectiveMaxPerAddress - purchasedCount - activeReservedCount)
      : null;

  const effectivePriceMicronoid =
    phase === "allowlist" && row.allowlistPriceMicronoid
      ? row.allowlistPriceMicronoid
      : row.mintPriceMicronoid;

  let canBuyNow = true;
  let reason: string | undefined;
  if (phase === "completed") {
    canBuyNow = false;
    reason = "Sold out";
  } else if (phase === "ended") {
    canBuyNow = false;
    reason = "Drop has ended";
  } else if (phase === "upcoming") {
    canBuyNow = false;
    reason = "Drop has not started yet";
  } else if (phase === "allowlist" && !isAllowlisted) {
    canBuyNow = false;
    reason = "Wallet is not on the allowlist";
  } else if (remainingAllowance !== null && remainingAllowance <= 0) {
    canBuyNow = false;
    reason = "Wallet allocation limit reached";
  }

  return {
    address,
    isAllowlisted,
    allowlistAllocation,
    purchasedCount,
    activeReservedCount,
    effectiveMaxPerAddress,
    remainingAllowance,
    canBuyNow,
    effectivePriceMicronoid,
    ...(reason ? { reason } : {}),
  };
}

function requireStore(c: Context, store: DropsStore | null): DropsStore | Response {
  if (!store) {
    return c.json({ error: "Drops registry is not configured on the server" }, 503);
  }
  return store;
}

export interface RegisterDropsRoutesOptions {
  store: DropsStore | null;
  config: ServerConfig;
  fetchImpl: typeof fetch;
}

export function registerDropsRoutes(app: Hono, options: RegisterDropsRoutesOptions): void {
  const { store: maybeStore, config, fetchImpl } = options;

  // GET /api/drops?phase=&search=&sort=
  app.get("/api/drops", async (c) => {
    const store = requireStore(c, maybeStore);
    if (store instanceof Response) return store;

    const rawPhase = (c.req.query("phase") ?? "all").trim().toLowerCase();
    if (!VALID_PHASES.has(rawPhase)) {
      return c.json({ error: "Invalid phase filter" }, 400);
    }
    const search = (c.req.query("search") ?? c.req.query("q") ?? "").trim().toLowerCase();
    const sortKey = (c.req.query("sort") ?? "newest").trim().toLowerCase();
    const creatorFilter = (c.req.query("creator") ?? "").trim().toLowerCase();

    try {
      const nowMs = Date.now();
      const [rows, currentHeight] = await Promise.all([
        store.listDropRows({ publishedOnly: true }),
        fetchCurrentChainHeight(config, fetchImpl),
      ]);

      let items = rows.map((r) => toDropSummary(r, nowMs, currentHeight));
      if (rawPhase !== "all") {
        items = items.filter((item) => item.phase === rawPhase);
      }
      if (creatorFilter) {
        items = items.filter((item) => item.creatorAddress.toLowerCase() === creatorFilter);
      }
      if (search) {
        items = items.filter(
          (item) =>
            item.name.toLowerCase().includes(search) ||
            (item.description ?? "").toLowerCase().includes(search) ||
            item.collectionId.toLowerCase().includes(search),
        );
      }

      items = sortDrops(items, sortKey);

      const response: DropsListResponse = {
        items,
        serverNow: new Date(nowMs).toISOString(),
        currentHeight,
        total: items.length,
      };
      return c.json(response, 200);
    } catch (err: unknown) {
      return handleStoreError(c, err);
    }
  });

  // GET /api/drops/:collectionId?address=
  app.get("/api/drops/:collectionId", async (c) => {
    const store = requireStore(c, maybeStore);
    if (store instanceof Response) return store;

    const collectionId = c.req.param("collectionId").trim().toLowerCase();
    if (!isLowerHex64(collectionId)) {
      return c.json({ error: "Invalid collectionId; expected 64 lowercase hex characters" }, 400);
    }

    const addressParam = (c.req.query("address") ?? "").trim().toLowerCase();
    if (addressParam && !isValidParano1dAddress(addressParam)) {
      return c.json({ error: "Invalid Parano1d address query parameter" }, 400);
    }

    try {
      const row = await store.getDropRow(collectionId);
      if (!row || !row.published) {
        // Allow creator token to view unpublished drops too.
        const creatorToken = c.req.header("x-creator-token");
        if (!row || !verifyCreatorToken(creatorToken, row.creatorTokenHash)) {
          return c.json({ error: "Drop not found" }, 404);
        }
      }

      const nowMs = Date.now();
      const serverNow = new Date(nowMs).toISOString();
      const [currentHeight, rawEditions, activeReservations, allowlistCount, activity] =
        await Promise.all([
          fetchCurrentChainHeight(config, fetchImpl),
          store.getEditions(collectionId),
          store.getActiveReservations(collectionId, serverNow),
          store.getAllowlistCount(collectionId),
          store.getActivity(collectionId, 50),
        ]);

      const resBySerial = new Map(activeReservations.map((r) => [r.serial, r]));
      const editions = rawEditions.map((ed) => {
        const res = resBySerial.get(ed.serial);
        return {
          ...ed,
          reservedBy: res?.buyerAddress ?? null,
          reservedUntil: res?.expiresAt ?? null,
        };
      });

      const drop = toDropSummary(row, nowMs, currentHeight);
      const traits = computeTraitSummaries(editions);
      const eligibility = addressParam
        ? await computeEligibility(store, row, drop.phase, addressParam, serverNow)
        : null;

      const body: DropDetailResponse = {
        drop,
        editions,
        traits,
        activity,
        serverNow,
        currentHeight,
        allowlistCount,
        ...(eligibility ? { eligibility } : {}),
      };
      return c.json(body, 200);
    } catch (err: unknown) {
      return handleStoreError(c, err);
    }
  });

  // POST /api/drops
  app.post("/api/drops", async (c) => {
    const store = requireStore(c, maybeStore);
    if (store instanceof Response) return store;

    const bodyRes = await readJsonBody(c);
    if (!bodyRes.ok) {
      return c.json({ error: bodyRes.error }, bodyRes.status);
    }
    const payload = bodyRes.data as unknown as RegisterDropPayload;

    const collectionId = typeof payload.collectionId === "string" ? payload.collectionId.trim().toLowerCase() : "";
    if (!isLowerHex64(collectionId)) {
      return c.json({ error: "collectionId must be 64 lowercase hexadecimal characters" }, 400);
    }
    const creatorAddress = typeof payload.creatorAddress === "string" ? payload.creatorAddress.trim().toLowerCase() : "";
    if (!isValidParano1dAddress(creatorAddress)) {
      return c.json({ error: "Invalid creatorAddress" }, 400);
    }
    const collectionMetadataHash =
      typeof payload.collectionMetadataHash === "string"
        ? payload.collectionMetadataHash.trim().toLowerCase()
        : "";
    if (!isLowerHex64(collectionMetadataHash)) {
      return c.json({ error: "collectionMetadataHash must be 64 lowercase hexadecimal characters" }, 400);
    }
    if (!Number.isSafeInteger(payload.totalSupply) || payload.totalSupply < 1) {
      return c.json({ error: "totalSupply must be a positive integer" }, 400);
    }
    if (typeof payload.proofReceiptHex !== "string" || !payload.proofReceiptHex.trim()) {
      return c.json({ error: "proofReceiptHex is required to verify on-chain collection creation" }, 400);
    }

    const metaCheck = validateDropMetadata({
      name: payload.name,
      description: payload.description ?? null,
      website: payload.website ?? null,
      coverImageHash: payload.coverImageHash ?? null,
    });
    if (!metaCheck.ok) {
      return c.json({ error: metaCheck.error }, 400);
    }

    const configCheck = validateDropConfig({
      mintPriceMicronoid: payload.mintPriceMicronoid,
      maxPerAddress: payload.maxPerAddress,
      maxPerTx: payload.maxPerTx,
      startAt: payload.startAt,
      endAt: payload.endAt,
      startHeight: payload.startHeight,
      endHeight: payload.endHeight,
      allowlistEnabled: payload.allowlistEnabled,
      allowlistStartAt: payload.allowlistStartAt,
      allowlistPriceMicronoid: payload.allowlistPriceMicronoid,
      listingStrategy: payload.listingStrategy,
    });
    if (!configCheck.ok) {
      return c.json({ error: configCheck.error, fieldErrors: configCheck.fieldErrors }, 400);
    }

    let sanitizedEditions: DropEditionRecord[] = [];
    if (Array.isArray(payload.editions) && payload.editions.length > 0) {
      const edCheck = sanitizeEditionInputs(
        collectionId,
        payload.editions,
        payload.totalSupply,
        configCheck.value.mintPriceMicronoid,
      );
      if (!edCheck.ok) {
        return c.json({ error: edCheck.error }, 400);
      }
      sanitizedEditions = edCheck.editions;
    }

    let sanitizedAllowlist: Array<{ address: string; maxAllocation: number | null }> = [];
    if (Array.isArray(payload.allowlist) && payload.allowlist.length > 0) {
      const alCheck = sanitizeAllowlistEntries(payload.allowlist);
      if (!alCheck.ok) {
        return c.json({ error: alCheck.error }, 400);
      }
      sanitizedAllowlist = alCheck.entries;
    }

    // Verify canonical confirmed create_collection receipt before persisting drop.
    const verified = await verifyConfirmedReceipt(config, fetchImpl, payload.proofReceiptHex);
    if (!verified.ok) {
      return c.json({ error: `Invalid proof receipt: ${verified.error}` }, 400);
    }
    const native = verified.native;
    if (!native || native.operation !== "create_collection") {
      return c.json(
        { error: "Invalid proof receipt: expected a confirmed create_collection native receipt" },
        400,
      );
    }
    if (native.authority !== creatorAddress) {
      return c.json(
        { error: "Invalid proof receipt: receipt authority does not match creatorAddress" },
        400,
      );
    }
    const matchedCreated = native.created.find(
      (item) =>
        item.kind === "collection" &&
        item.id === collectionId &&
        item.metadata_hash === collectionMetadataHash &&
        item.supply_or_maximum === String(payload.totalSupply),
    );
    if (!matchedCreated) {
      return c.json(
        {
          error:
            "Invalid proof receipt: collection creation summary does not match collectionId, metadataHash, and totalSupply",
        },
        400,
      );
    }

    try {
      const existing = await store.getDropRow(collectionId);
      if (existing) {
        return c.json({ error: "A drop for this collection is already registered" }, 409);
      }

      const creatorToken = generateCreatorToken();
      const creatorTokenHash = sha256Hex(creatorToken);
      const mintedCount = Math.min(
        payload.totalSupply,
        Math.max(
          Number.isSafeInteger(payload.mintedCount) ? payload.mintedCount! : 0,
          sanitizedEditions.length,
        ),
      );
      const listedCount = sanitizedEditions.filter((e) => e.status === "listed").length;
      const soldCount = sanitizedEditions.filter((e) => e.status === "sold").length;

      const created = await store.createDrop({
        collectionId,
        creatorAddress,
        creatorTokenHash,
        name: payload.name.trim(),
        description: payload.description?.trim() ? payload.description.trim() : null,
        website: payload.website?.trim() ? payload.website.trim() : null,
        coverImageHash: payload.coverImageHash?.trim() ? payload.coverImageHash.trim().toLowerCase() : null,
        collectionMetadataHash,
        totalSupply: payload.totalSupply,
        mintedCount,
        listedCount,
        soldCount,
        mintPriceMicronoid: configCheck.value.mintPriceMicronoid,
        allowlistEnabled: configCheck.value.allowlistEnabled,
        allowlistStartAt: configCheck.value.allowlistStartAt,
        allowlistPriceMicronoid: configCheck.value.allowlistPriceMicronoid,
        startAt: configCheck.value.startAt,
        endAt: configCheck.value.endAt,
        startHeight: configCheck.value.startHeight,
        endHeight: configCheck.value.endHeight,
        maxPerAddress: configCheck.value.maxPerAddress,
        maxPerTx: configCheck.value.maxPerTx,
        listingStrategy: configCheck.value.listingStrategy,
        proofReceiptTxid: verified.txid,
        published: payload.published !== false,
        syncedAt: null,
      });

      if (sanitizedEditions.length > 0) {
        await recomputeEditionRarityAndSave(store, collectionId, sanitizedEditions);
      }
      if (sanitizedAllowlist.length > 0) {
        await store.replaceAllowlist(collectionId, sanitizedAllowlist);
      }

      await store.addActivity({
        collectionId,
        type: "created",
        actorAddress: creatorAddress,
        priceMicronoid: configCheck.value.mintPriceMicronoid,
        txid: verified.txid,
        details: {
          totalSupply: payload.totalSupply,
          listedCount,
          allowlistCount: sanitizedAllowlist.length,
        },
      });

      const nowMs = Date.now();
      return c.json(
        {
          drop: toDropSummary(created, nowMs, verified.height),
          creatorToken,
          serverNow: new Date(nowMs).toISOString(),
          currentHeight: verified.height,
        },
        201,
      );
    } catch (err: unknown) {
      return handleStoreError(c, err);
    }
  });

  // PATCH /api/drops/:collectionId (creator token required)
  app.patch("/api/drops/:collectionId", async (c) => {
    const store = requireStore(c, maybeStore);
    if (store instanceof Response) return store;

    const collectionId = c.req.param("collectionId").trim().toLowerCase();
    if (!isLowerHex64(collectionId)) {
      return c.json({ error: "Invalid collectionId" }, 400);
    }

    const token = c.req.header("x-creator-token");
    if (!token) {
      return c.json({ error: "Missing X-Creator-Token header" }, 401);
    }

    const bodyRes = await readJsonBody(c);
    if (!bodyRes.ok) {
      return c.json({ error: bodyRes.error }, bodyRes.status);
    }
    const patch = bodyRes.data as unknown as UpdateDropPayload;

    try {
      const row = await store.getDropRow(collectionId);
      if (!row) {
        return c.json({ error: "Drop not found" }, 404);
      }
      if (!verifyCreatorToken(token, row.creatorTokenHash)) {
        return c.json({ error: "Invalid creator token" }, 403);
      }

      const nextName = patch.name !== undefined ? patch.name : row.name;
      const nextDescription = patch.description !== undefined ? patch.description : row.description;
      const nextWebsite = patch.website !== undefined ? patch.website : row.website;
      const nextCoverHash = patch.coverImageHash !== undefined ? patch.coverImageHash : row.coverImageHash;
      const metaCheck = validateDropMetadata({
        name: nextName,
        description: nextDescription,
        website: nextWebsite,
        coverImageHash: nextCoverHash,
      });
      if (!metaCheck.ok) {
        return c.json({ error: metaCheck.error }, 400);
      }

      const configCheck = validateDropConfig({
        mintPriceMicronoid:
          patch.mintPriceMicronoid !== undefined ? patch.mintPriceMicronoid : row.mintPriceMicronoid,
        maxPerAddress: patch.maxPerAddress !== undefined ? patch.maxPerAddress : row.maxPerAddress,
        maxPerTx: patch.maxPerTx !== undefined ? patch.maxPerTx : row.maxPerTx,
        startAt: patch.startAt !== undefined ? patch.startAt : row.startAt,
        endAt: patch.endAt !== undefined ? patch.endAt : row.endAt,
        startHeight: patch.startHeight !== undefined ? patch.startHeight : row.startHeight,
        endHeight: patch.endHeight !== undefined ? patch.endHeight : row.endHeight,
        allowlistEnabled:
          patch.allowlistEnabled !== undefined ? patch.allowlistEnabled : row.allowlistEnabled,
        allowlistStartAt:
          patch.allowlistStartAt !== undefined ? patch.allowlistStartAt : row.allowlistStartAt,
        allowlistPriceMicronoid:
          patch.allowlistPriceMicronoid !== undefined
            ? patch.allowlistPriceMicronoid
            : row.allowlistPriceMicronoid,
        listingStrategy:
          patch.listingStrategy !== undefined ? patch.listingStrategy : row.listingStrategy,
      });
      if (!configCheck.ok) {
        return c.json({ error: configCheck.error, fieldErrors: configCheck.fieldErrors }, 400);
      }

      const updated = await store.updateDrop(collectionId, {
        name: nextName.trim(),
        description: nextDescription?.trim() ? nextDescription.trim() : null,
        website: nextWebsite?.trim() ? nextWebsite.trim() : null,
        coverImageHash: nextCoverHash?.trim() ? nextCoverHash.trim().toLowerCase() : null,
        ...configCheck.value,
        ...(patch.published !== undefined ? { published: Boolean(patch.published) } : {}),
      });

      await store.addActivity({
        collectionId,
        type: "schedule_updated",
        actorAddress: row.creatorAddress,
        priceMicronoid: configCheck.value.mintPriceMicronoid,
      });

      const nowMs = Date.now();
      const currentHeight = await fetchCurrentChainHeight(config, fetchImpl);
      return c.json(
        {
          drop: toDropSummary(updated ?? row, nowMs, currentHeight),
          serverNow: new Date(nowMs).toISOString(),
          currentHeight,
        },
        200,
      );
    } catch (err: unknown) {
      return handleStoreError(c, err);
    }
  });

  // POST /api/drops/:collectionId/editions (creator token required)
  app.post("/api/drops/:collectionId/editions", async (c) => {
    const store = requireStore(c, maybeStore);
    if (store instanceof Response) return store;

    const collectionId = c.req.param("collectionId").trim().toLowerCase();
    if (!isLowerHex64(collectionId)) {
      return c.json({ error: "Invalid collectionId" }, 400);
    }

    const token = c.req.header("x-creator-token");
    if (!token) {
      return c.json({ error: "Missing X-Creator-Token header" }, 401);
    }

    const bodyRes = await readJsonBody(c);
    if (!bodyRes.ok) {
      return c.json({ error: bodyRes.error }, bodyRes.status);
    }
    const payload = bodyRes.data as unknown as UpsertEditionsPayload;
    if (!Array.isArray(payload.editions) || payload.editions.length === 0) {
      return c.json({ error: "editions must be a non-empty array" }, 400);
    }

    try {
      const row = await store.getDropRow(collectionId);
      if (!row) {
        return c.json({ error: "Drop not found" }, 404);
      }
      if (!verifyCreatorToken(token, row.creatorTokenHash)) {
        return c.json({ error: "Invalid creator token" }, 403);
      }

      const checked = sanitizeEditionInputs(
        collectionId,
        payload.editions,
        row.totalSupply,
        row.mintPriceMicronoid,
      );
      if (!checked.ok) {
        return c.json({ error: checked.error }, 400);
      }

      const editions = await recomputeEditionRarityAndSave(store, collectionId, checked.editions);
      const mintedCount = Math.min(row.totalSupply, Math.max(row.mintedCount, editions.length));
      const listedCount = editions.filter((e) => e.status === "listed").length;
      const soldCount = editions.filter((e) => e.status === "sold").length;
      const updated = await store.updateDrop(collectionId, { mintedCount, listedCount, soldCount });

      const nowMs = Date.now();
      const currentHeight = await fetchCurrentChainHeight(config, fetchImpl);
      return c.json(
        {
          drop: toDropSummary(updated ?? row, nowMs, currentHeight),
          editions,
          serverNow: new Date(nowMs).toISOString(),
          currentHeight,
        },
        200,
      );
    } catch (err: unknown) {
      return handleStoreError(c, err);
    }
  });

  // GET /api/drops/:collectionId/allowlist (creator token required — PRIVATE)
  app.get("/api/drops/:collectionId/allowlist", async (c) => {
    const store = requireStore(c, maybeStore);
    if (store instanceof Response) return store;

    const collectionId = c.req.param("collectionId").trim().toLowerCase();
    if (!isLowerHex64(collectionId)) {
      return c.json({ error: "Invalid collectionId" }, 400);
    }

    const token = c.req.header("x-creator-token");
    if (!token) {
      return c.json({ error: "Missing X-Creator-Token header" }, 401);
    }

    try {
      const row = await store.getDropRow(collectionId);
      if (!row) {
        return c.json({ error: "Drop not found" }, 404);
      }
      if (!verifyCreatorToken(token, row.creatorTokenHash)) {
        return c.json({ error: "Invalid creator token" }, 403);
      }
      const entries = await store.getAllowlist(collectionId);
      return c.json({ entries, count: entries.length }, 200);
    } catch (err: unknown) {
      return handleStoreError(c, err);
    }
  });

  // PUT /api/drops/:collectionId/allowlist (creator token required)
  app.put("/api/drops/:collectionId/allowlist", async (c) => {
    const store = requireStore(c, maybeStore);
    if (store instanceof Response) return store;

    const collectionId = c.req.param("collectionId").trim().toLowerCase();
    if (!isLowerHex64(collectionId)) {
      return c.json({ error: "Invalid collectionId" }, 400);
    }

    const token = c.req.header("x-creator-token");
    if (!token) {
      return c.json({ error: "Missing X-Creator-Token header" }, 401);
    }

    const bodyRes = await readJsonBody(c);
    if (!bodyRes.ok) {
      return c.json({ error: bodyRes.error }, bodyRes.status);
    }
    const payload = bodyRes.data as unknown as UpdateAllowlistPayload;
    const mode = payload.mode === "merge" ? "merge" : payload.mode === "replace" ? "replace" : null;
    if (!mode) {
      return c.json({ error: 'mode must be "replace" or "merge"' }, 400);
    }

    const checked = sanitizeAllowlistEntries(payload.entries);
    if (!checked.ok) {
      return c.json({ error: checked.error }, 400);
    }

    try {
      const row = await store.getDropRow(collectionId);
      if (!row) {
        return c.json({ error: "Drop not found" }, 404);
      }
      if (!verifyCreatorToken(token, row.creatorTokenHash)) {
        return c.json({ error: "Invalid creator token" }, 403);
      }

      const count =
        mode === "replace"
          ? await store.replaceAllowlist(collectionId, checked.entries)
          : await store.mergeAllowlist(collectionId, checked.entries);

      await store.addActivity({
        collectionId,
        type: "allowlist_updated",
        actorAddress: row.creatorAddress,
        details: { mode, count },
      });

      return c.json({ count, mode }, 200);
    } catch (err: unknown) {
      return handleStoreError(c, err);
    }
  });

  // POST /api/drops/:collectionId/sync
  app.post("/api/drops/:collectionId/sync", async (c) => {
    const store = requireStore(c, maybeStore);
    if (store instanceof Response) return store;

    const collectionId = c.req.param("collectionId").trim().toLowerCase();
    if (!isLowerHex64(collectionId)) {
      return c.json({ error: "Invalid collectionId" }, 400);
    }

    try {
      const res = await syncDropFromChain({
        store,
        config,
        fetchImpl,
        collectionId,
      });
      if (!res.ok) {
        return c.json({ error: res.error }, res.status as 404 | 502 | 503);
      }
      return c.json(res.data, 200);
    } catch (err: unknown) {
      return handleStoreError(c, err);
    }
  });

  // POST /api/drops/:collectionId/reserve
  app.post("/api/drops/:collectionId/reserve", async (c) => {
    const store = requireStore(c, maybeStore);
    if (store instanceof Response) return store;

    const collectionId = c.req.param("collectionId").trim().toLowerCase();
    if (!isLowerHex64(collectionId)) {
      return c.json({ error: "Invalid collectionId" }, 400);
    }

    const bodyRes = await readJsonBody(c);
    if (!bodyRes.ok) {
      return c.json({ error: bodyRes.error }, bodyRes.status);
    }
    const payload = bodyRes.data as unknown as ReserveEditionsPayload;
    const buyerAddress =
      typeof payload.buyerAddress === "string" ? payload.buyerAddress.trim().toLowerCase() : "";
    if (!isValidParano1dAddress(buyerAddress)) {
      return c.json({ error: "Invalid buyerAddress" }, 400);
    }

    let serials: number[] | undefined;
    if (Array.isArray(payload.serials) && payload.serials.length > 0) {
      for (const s of payload.serials) {
        if (!Number.isSafeInteger(s) || s < 1) {
          return c.json({ error: "All serials must be positive integers" }, 400);
        }
      }
      serials = [...new Set(payload.serials)];
    }

    const quantity = payload.quantity;
    if (!serials && quantity !== undefined && (!Number.isSafeInteger(quantity) || quantity < 1)) {
      return c.json({ error: "quantity must be a positive integer" }, 400);
    }

    const ttlSeconds =
      payload.ttlSeconds !== undefined
        ? Math.max(15, Math.min(Math.floor(payload.ttlSeconds), 900))
        : DEFAULT_DROP_RESERVATION_TTL_SECONDS;

    try {
      const row = await store.getDropRow(collectionId);
      if (!row || !row.published) {
        return c.json({ error: "Drop not found" }, 404);
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const currentHeight = await fetchCurrentChainHeight(config, fetchImpl);

      // Enforce block-height schedule bounds before calling the atomic reservation RPC.
      const phase = deriveDropPhase(row, nowMs, currentHeight);
      if (phase === "completed") {
        return c.json({ error: "Drop is sold out" }, 409);
      }
      if (phase === "ended") {
        return c.json({ error: "Drop has ended" }, 409);
      }
      if (phase === "upcoming") {
        return c.json({ error: "Drop has not started yet" }, 409);
      }
      if (phase === "allowlist") {
        // Also enforce allowlist here so height-gated allowlist phases stay consistent across Postgres and Memory stores.
        const alEntry = await store.getAllowlistEntry(collectionId, buyerAddress);
        if (!alEntry) {
          return c.json({ error: "Wallet is not on the allowlist for this phase" }, 403);
        }
      }

      const result = await store.reserveEditions({
        collectionId,
        buyerAddress,
        ...(serials ? { serials } : { quantity: quantity ?? 1 }),
        ttlSeconds,
        nowIso,
        currentHeight,
      });

      const cost = computeDropCostBreakdown(result.askMicronoid, result.serials.length);
      const response: ReserveEditionsResponse = {
        reservationId: result.reservationId,
        collectionId,
        buyerAddress,
        serials: result.serials,
        expiresAt: result.expiresAt,
        cost,
      };
      return c.json(response, 200);
    } catch (err: unknown) {
      return handleStoreError(c, err);
    }
  });

  // DELETE /api/drops/:collectionId/reservations/:reservationId
  app.delete("/api/drops/:collectionId/reservations/:reservationId", async (c) => {
    const store = requireStore(c, maybeStore);
    if (store instanceof Response) return store;

    const collectionId = c.req.param("collectionId").trim().toLowerCase();
    const reservationId = c.req.param("reservationId").trim();
    if (!isLowerHex64(collectionId)) {
      return c.json({ error: "Invalid collectionId" }, 400);
    }
    if (!reservationId || reservationId.length > 64) {
      return c.json({ error: "Invalid reservationId" }, 400);
    }

    let buyerAddress = (c.req.query("buyerAddress") ?? "").trim().toLowerCase();
    if (!buyerAddress) {
      const contentLen = Number.parseInt(c.req.header("content-length") ?? "0", 10);
      const contentType = (c.req.header("content-type") ?? "").toLowerCase();
      if (contentLen > 0 || contentType.includes("application/json")) {
        const bodyRes = await readJsonBody(c);
        if (bodyRes.ok && typeof bodyRes.data.buyerAddress === "string") {
          buyerAddress = bodyRes.data.buyerAddress.trim().toLowerCase();
        }
      }
    }
    if (!isValidParano1dAddress(buyerAddress)) {
      return c.json({ error: "Valid buyerAddress is required to release reservation" }, 400);
    }

    try {
      await store.releaseReservation({ collectionId, reservationId, buyerAddress });
      return c.json({ ok: true }, 200);
    } catch (err: unknown) {
      return handleStoreError(c, err);
    }
  });

  // POST /api/drops/:collectionId/confirm-purchase
  app.post("/api/drops/:collectionId/confirm-purchase", async (c) => {
    const store = requireStore(c, maybeStore);
    if (store instanceof Response) return store;

    const collectionId = c.req.param("collectionId").trim().toLowerCase();
    if (!isLowerHex64(collectionId)) {
      return c.json({ error: "Invalid collectionId" }, 400);
    }

    const bodyRes = await readJsonBody(c);
    if (!bodyRes.ok) {
      return c.json({ error: bodyRes.error }, bodyRes.status);
    }
    const payload = bodyRes.data as unknown as ConfirmPurchasePayload;

    const buyerAddress =
      typeof payload.buyerAddress === "string" ? payload.buyerAddress.trim().toLowerCase() : "";
    if (!isValidParano1dAddress(buyerAddress)) {
      return c.json({ error: "Invalid buyerAddress" }, 400);
    }
    if (!Number.isSafeInteger(payload.serial) || payload.serial < 1) {
      return c.json({ error: "serial must be a positive integer" }, 400);
    }
    const txid = typeof payload.txid === "string" ? payload.txid.trim().toLowerCase() : "";
    if (!isLowerHex64(txid)) {
      return c.json({ error: "txid must be 64 lowercase hexadecimal characters" }, 400);
    }
    if (typeof payload.receiptHex !== "string" || !payload.receiptHex.trim()) {
      return c.json({ error: "receiptHex is required" }, 400);
    }

    let clientPriceMicronoid: string | null = null;
    if (payload.priceMicronoid !== undefined && payload.priceMicronoid !== null && payload.priceMicronoid !== "") {
      const parsedSold = parseCanonicalAskMicronoid(payload.priceMicronoid);
      if (!parsedSold) {
        return c.json(
          {
            error: `priceMicronoid must be between ${MIN_LISTING_PRICE_MICRONOID.toString()} and ${LISTING_MAX_ASK_MICRONOID.toString()} micronoid`,
          },
          400,
        );
      }
      clientPriceMicronoid = parsedSold;
    }

    let reservationId: string | null = null;
    if (payload.reservationId !== undefined && payload.reservationId !== null && payload.reservationId !== "") {
      if (typeof payload.reservationId !== "string" || !payload.reservationId.trim() || payload.reservationId.trim().length > 64) {
        return c.json({ error: "Invalid reservationId" }, 400);
      }
      reservationId = payload.reservationId.trim();
    }

    // Verify canonical confirmed buy_nft receipt and bind authenticated_summary.native
    // directly to (collectionId, serial, buyerAddress, ask_micronoid, seller payment).
    const verified = await verifyConfirmedReceipt(config, fetchImpl, payload.receiptHex);
    if (!verified.ok) {
      return c.json({ error: `Invalid purchase receipt: ${verified.error}` }, 400);
    }
    if (verified.txid !== txid) {
      return c.json({ error: "Verified receipt txid does not match submitted txid" }, 400);
    }

    const native = verified.native;
    if (!native || native.operation !== "buy_nft") {
      return c.json({ error: "Verified receipt is not a buy_nft transaction" }, 400);
    }
    if (native.authority !== buyerAddress) {
      return c.json({ error: "Verified receipt buyer authority does not match buyerAddress" }, 400);
    }
    if (native.nft_inputs.length !== 1 || native.nft_outputs.length !== 1) {
      return c.json({ error: "Verified buy_nft receipt must have exactly one NFT input and output" }, 400);
    }
    const nftIn = native.nft_inputs[0]!;
    const nftOut = native.nft_outputs[0]!;
    if (
      nftIn.collection_id !== collectionId ||
      nftIn.serial !== payload.serial ||
      nftIn.listed !== true ||
      nftIn.ask_micronoid === null ||
      nftIn.expiry_height === null
    ) {
      return c.json(
        { error: "Verified receipt input listing does not match this collectionId and serial" },
        400,
      );
    }
    if (
      nftOut.collection_id !== collectionId ||
      nftOut.serial !== payload.serial ||
      nftOut.listed !== false ||
      nftOut.owner !== buyerAddress
    ) {
      return c.json(
        { error: "Verified receipt output NFT does not transfer this serial to buyerAddress" },
        400,
      );
    }
    const onChainAsk = parseCanonicalAskMicronoid(nftIn.ask_micronoid);
    if (!onChainAsk) {
      return c.json({ error: "Verified receipt contains an invalid listing ask_micronoid" }, 400);
    }
    if (clientPriceMicronoid !== null && clientPriceMicronoid !== onChainAsk) {
      return c.json(
        { error: "Submitted priceMicronoid does not match verified on-chain listing ask" },
        400,
      );
    }
    const expectedSellerPayment = BigInt(onChainAsk) + NFT_FEE_CREDIT_MICRONOID;
    const paidSeller = native.noid_outputs.some((out) => {
      if (out.owner !== nftIn.owner) return false;
      try {
        return BigInt(out.amount_micronoid) === expectedSellerPayment;
      } catch {
        return false;
      }
    });
    if (!paidSeller) {
      return c.json(
        { error: "Verified receipt does not include expected seller payment and fee credit" },
        400,
      );
    }

    try {
      const row = await store.getDropRow(collectionId);
      if (!row) {
        return c.json({ error: "Drop not found" }, 404);
      }
      const allEditions = await store.getEditions(collectionId);
      const edition = allEditions.find((e) => e.serial === payload.serial);
      if (!edition) {
        return c.json({ error: "Edition not found" }, 404);
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      // Idempotent replay only for the exact same confirmed txid, serial, AND buyerAddress.
      if (
        edition.status === "sold" &&
        edition.soldTxid === txid &&
        edition.buyerAddress === buyerAddress
      ) {
        return c.json(
          {
            drop: toDropSummary(row, nowMs, verified.height),
            edition,
            serverNow: nowIso,
            currentHeight: verified.height,
          },
          200,
        );
      }

      if (edition.status === "sold") {
        return c.json({ error: "Edition has already been sold" }, 409);
      }

      // Reject replay of any txid already recorded on another serial or listing action.
      const replayedTx = allEditions.some(
        (e) => e.soldTxid === txid || e.listedTxid === txid,
      );
      if (replayedTx) {
        return c.json({ error: "Transaction receipt has already been used" }, 409);
      }

      if (edition.status !== "listed") {
        return c.json({ error: "Edition is not currently listed for sale" }, 409);
      }

      if (reservationId) {
        const activeReservations = await store.getActiveReservations(collectionId, nowIso);
        const reservationRows = activeReservations.filter((r) => r.id === reservationId);
        if (reservationRows.length === 0) {
          return c.json({ error: "Reservation not found or expired for this collection" }, 409);
        }
        const matchedRes = reservationRows.find(
          (r) => r.serial === payload.serial && r.buyerAddress === buyerAddress,
        );
        if (!matchedRes) {
          return c.json({ error: "Reservation does not match this serial or buyer" }, 409);
        }
      }

      // Cross-check live catalog state when RPC catalog is reachable: a settled buy_nft
      // consumes the listing so it must no longer be active on-chain.
      const liveListingCheck = await fetchLiveListingOnChain(config, fetchImpl, collectionId, payload.serial);
      if (liveListingCheck.ok && liveListingCheck.listing !== null) {
        return c.json(
          { error: "Listing is still live on-chain; purchase is not settled" },
          409,
        );
      }

      const soldPrice = onChainAsk;

      const updatedEdition = await store.updateEdition(collectionId, payload.serial, {
        status: "sold",
        ownerAddress: buyerAddress,
        buyerAddress,
        soldTxid: txid,
        soldPriceMicronoid: soldPrice,
        soldAt: nowIso,
        listingExpiryHeight: null,
      });

      // Clear ONLY this confirmed serial's reservation row (even if held by a different buyer who
      // lost the on-chain race), leaving any other serials in a multi-buy reservation locked.
      await store.releaseReservationBySerial(collectionId, payload.serial);

      const refreshedEditions = await store.getEditions(collectionId);
      const listedCount = refreshedEditions.filter((e) => e.status === "listed").length;
      const soldCount = refreshedEditions.filter((e) => e.status === "sold").length;
      const updatedDrop = await store.updateDrop(collectionId, { listedCount, soldCount });

      await store.addActivity({
        collectionId,
        type: "sold",
        serial: payload.serial,
        actorAddress: buyerAddress,
        priceMicronoid: soldPrice,
        txid,
      });

      return c.json(
        {
          drop: toDropSummary(updatedDrop ?? row, nowMs, verified.height),
          edition: updatedEdition ?? edition,
          serverNow: nowIso,
          currentHeight: verified.height,
        },
        200,
      );
    } catch (err: unknown) {
      return handleStoreError(c, err);
    }
  });

  // POST /api/drops/:collectionId/confirm-listing (creator token required)
  app.post("/api/drops/:collectionId/confirm-listing", async (c) => {
    const store = requireStore(c, maybeStore);
    if (store instanceof Response) return store;

    const collectionId = c.req.param("collectionId").trim().toLowerCase();
    if (!isLowerHex64(collectionId)) {
      return c.json({ error: "Invalid collectionId" }, 400);
    }

    const token = c.req.header("x-creator-token");
    if (!token) {
      return c.json({ error: "Missing X-Creator-Token header" }, 401);
    }

    const bodyRes = await readJsonBody(c);
    if (!bodyRes.ok) {
      return c.json({ error: bodyRes.error }, bodyRes.status);
    }
    const payload = bodyRes.data as unknown as ConfirmListingChangePayload;
    if (payload.action !== "list" && payload.action !== "cancel") {
      return c.json({ error: 'action must be "list" or "cancel"' }, 400);
    }
    if (!Number.isSafeInteger(payload.serial) || payload.serial < 1) {
      return c.json({ error: "serial must be a positive integer" }, 400);
    }
    const txid = typeof payload.txid === "string" ? payload.txid.trim().toLowerCase() : "";
    if (!isLowerHex64(txid)) {
      return c.json({ error: "txid must be 64 lowercase hexadecimal characters" }, 400);
    }
    if (typeof payload.receiptHex !== "string" || !payload.receiptHex.trim()) {
      return c.json({ error: "receiptHex is required" }, 400);
    }

    try {
      const row = await store.getDropRow(collectionId);
      if (!row) {
        return c.json({ error: "Drop not found" }, 404);
      }
      if (!verifyCreatorToken(token, row.creatorTokenHash)) {
        return c.json({ error: "Invalid creator token" }, 403);
      }
      const allEditions = await store.getEditions(collectionId);
      const edition = allEditions.find((e) => e.serial === payload.serial);
      if (!edition) {
        return c.json({ error: "Edition not found" }, 404);
      }
      if (edition.status === "sold") {
        return c.json({ error: "Cannot change listing status of a sold edition" }, 409);
      }

      const verified = await verifyConfirmedReceipt(config, fetchImpl, payload.receiptHex);
      if (!verified.ok) {
        return c.json({ error: `Invalid listing receipt: ${verified.error}` }, 400);
      }
      if (verified.txid !== txid) {
        return c.json({ error: "Verified receipt txid does not match submitted txid" }, 400);
      }

      const native = verified.native;
      const expectedOperation = payload.action === "list" ? "list_nft" : "cancel_listing";
      if (!native || native.operation !== expectedOperation) {
        return c.json({ error: `Verified receipt is not a ${expectedOperation} transaction` }, 400);
      }
      if (native.authority !== row.creatorAddress) {
        return c.json(
          { error: "Verified receipt authority does not match drop creatorAddress" },
          400,
        );
      }
      if (native.nft_inputs.length !== 1 || native.nft_outputs.length !== 1) {
        return c.json(
          { error: `Verified ${expectedOperation} receipt must have exactly one NFT input and output` },
          400,
        );
      }
      const nftIn = native.nft_inputs[0]!;
      const nftOut = native.nft_outputs[0]!;

      let askMicronoid: string | null = null;
      let listingExpiryHeight: number | null = null;

      if (payload.action === "list") {
        if (
          nftIn.collection_id !== collectionId ||
          nftIn.serial !== payload.serial ||
          nftIn.listed !== false ||
          nftIn.owner !== row.creatorAddress
        ) {
          return c.json(
            { error: "Verified list_nft receipt input does not match this unlisted creator NFT" },
            400,
          );
        }
        if (
          nftOut.collection_id !== collectionId ||
          nftOut.serial !== payload.serial ||
          nftOut.listed !== true ||
          nftOut.owner !== row.creatorAddress ||
          nftOut.ask_micronoid === null ||
          nftOut.expiry_height === null
        ) {
          return c.json(
            { error: "Verified list_nft receipt output does not match this collectionId and serial" },
            400,
          );
        }

        const onChainAsk = parseCanonicalAskMicronoid(nftOut.ask_micronoid);
        if (!onChainAsk) {
          return c.json({ error: "Verified list_nft receipt contains an invalid ask_micronoid" }, 400);
        }
        const onChainExpiry = nftOut.expiry_height;
        if (!Number.isSafeInteger(onChainExpiry) || onChainExpiry < 1) {
          return c.json({ error: "Verified list_nft receipt contains an invalid expiry_height" }, 400);
        }

        if (payload.askMicronoid !== undefined && payload.askMicronoid !== null && payload.askMicronoid !== "") {
          const parsedAsk = parseCanonicalAskMicronoid(payload.askMicronoid);
          if (!parsedAsk) {
            return c.json(
              {
                error: `askMicronoid must be between ${MIN_LISTING_PRICE_MICRONOID.toString()} and ${LISTING_MAX_ASK_MICRONOID.toString()} micronoid`,
              },
              400,
            );
          }
          if (parsedAsk !== onChainAsk) {
            return c.json(
              { error: "Submitted askMicronoid does not match verified on-chain listing ask" },
              400,
            );
          }
        }
        if (payload.expiryHeight !== undefined && payload.expiryHeight !== null) {
          if (
            typeof payload.expiryHeight !== "number" ||
            !Number.isSafeInteger(payload.expiryHeight) ||
            payload.expiryHeight < 1 ||
            payload.expiryHeight !== onChainExpiry
          ) {
            return c.json(
              { error: "Submitted expiryHeight does not match verified on-chain listing expiry" },
              400,
            );
          }
        }

        askMicronoid = onChainAsk;
        listingExpiryHeight = onChainExpiry;

        // Idempotent replay for the exact same list_nft receipt on this serial.
        if (
          edition.status === "listed" &&
          edition.listedTxid === txid &&
          edition.askMicronoid === onChainAsk &&
          edition.listingExpiryHeight === onChainExpiry
        ) {
          const nowMs = Date.now();
          return c.json(
            {
              drop: toDropSummary(row, nowMs, verified.height),
              edition,
              serverNow: new Date(nowMs).toISOString(),
              currentHeight: verified.height,
            },
            200,
          );
        }

        // Prevent cross-serial or cross-action replay of an already-used txid.
        const txAlreadyUsed = allEditions.some(
          (e) => e.soldTxid === txid || (e.serial !== payload.serial && e.listedTxid === txid),
        );
        if (txAlreadyUsed) {
          return c.json({ error: "Transaction receipt has already been used" }, 409);
        }

        // Cross-check live catalog state when reachable: listing must still be live at the exact terms.
        const liveCheck = await fetchLiveListingOnChain(config, fetchImpl, collectionId, payload.serial);
        if (liveCheck.ok) {
          if (!liveCheck.listing) {
            return c.json({ error: "Listing is not currently live on-chain" }, 409);
          }
          if (
            liveCheck.listing.askMicronoid !== onChainAsk ||
            liveCheck.listing.expiryHeight !== onChainExpiry
          ) {
            return c.json(
              { error: "On-chain listing terms do not match verified receipt" },
              409,
            );
          }
        }
      } else {
        if (
          nftIn.collection_id !== collectionId ||
          nftIn.serial !== payload.serial ||
          nftIn.listed !== true ||
          nftIn.owner !== row.creatorAddress
        ) {
          return c.json(
            { error: "Verified cancel_listing receipt input does not match this live creator listing" },
            400,
          );
        }
        if (
          nftOut.collection_id !== collectionId ||
          nftOut.serial !== payload.serial ||
          nftOut.listed !== false ||
          nftOut.owner !== row.creatorAddress
        ) {
          return c.json(
            { error: "Verified cancel_listing receipt output does not match this collectionId and serial" },
            400,
          );
        }

        const txAlreadyUsed = allEditions.some(
          (e) => e.soldTxid === txid || e.listedTxid === txid,
        );
        if (txAlreadyUsed) {
          return c.json({ error: "Transaction receipt has already been used" }, 409);
        }

        // Reject if another serial already logged this txid in activity.
        const recentActivity = await store.getActivity(collectionId, 500);
        if (recentActivity.some((a) => a.txid === txid && a.serial !== payload.serial)) {
          return c.json({ error: "Transaction receipt has already been used" }, 409);
        }

        // Cross-check live catalog state when reachable: cancelled listing must no longer be live.
        const liveCheck = await fetchLiveListingOnChain(config, fetchImpl, collectionId, payload.serial);
        if (liveCheck.ok && liveCheck.listing !== null) {
          return c.json(
            { error: "Listing is still live on-chain; cancellation is not settled" },
            409,
          );
        }
      }

      const updatedEdition = await store.updateEdition(collectionId, payload.serial, {
        status: payload.action === "list" ? "listed" : "cancelled",
        askMicronoid,
        listingExpiryHeight,
        listedTxid: payload.action === "list" ? txid : edition.listedTxid ?? null,
      });

      if (payload.action === "cancel") {
        await store.releaseReservationBySerial(collectionId, payload.serial);
      }

      const refreshedEditions = await store.getEditions(collectionId);
      const listedCount = refreshedEditions.filter((e) => e.status === "listed").length;
      const soldCount = refreshedEditions.filter((e) => e.status === "sold").length;
      const updatedDrop = await store.updateDrop(collectionId, { listedCount, soldCount });

      await store.addActivity({
        collectionId,
        type: payload.action === "list" ? "listed" : "cancelled",
        serial: payload.serial,
        actorAddress: row.creatorAddress,
        priceMicronoid: payload.action === "list" ? askMicronoid : null,
        txid,
      });

      const nowMs = Date.now();
      return c.json(
        {
          drop: toDropSummary(updatedDrop ?? row, nowMs, verified.height),
          edition: updatedEdition ?? edition,
          serverNow: new Date(nowMs).toISOString(),
          currentHeight: verified.height,
        },
        200,
      );
    } catch (err: unknown) {
      return handleStoreError(c, err);
    }
  });
}
