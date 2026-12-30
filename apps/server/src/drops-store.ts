import { randomUUID } from "node:crypto";
import {
  DEFAULT_DROP_RESERVATION_TTL_SECONDS,
  computeRarityRanks,
  deriveDropPhase,
  type DropActivityRecord,
  type DropActivityType,
  type DropAllowlistEntry,
  type DropAttribute,
  type DropEditionRecord,
  type DropEditionStatus,
  type DropListingStrategy,
  type DropSummary,
} from "@pylon-launchpad/shared";
import { SupabaseClient, SupabaseError } from "./supabase.js";

/** Internal DB record including `creatorTokenHash` — never serialize directly to clients. */
export interface DropDbRow {
  collectionId: string;
  creatorAddress: string;
  creatorTokenHash: string;
  name: string;
  description: string | null;
  website: string | null;
  coverImageHash: string | null;
  collectionMetadataHash: string;
  totalSupply: number;
  mintedCount: number;
  listedCount: number;
  soldCount: number;
  mintPriceMicronoid: string;
  allowlistEnabled: boolean;
  allowlistStartAt: string | null;
  allowlistPriceMicronoid: string | null;
  startAt: string | null;
  endAt: string | null;
  startHeight: number | null;
  endHeight: number | null;
  maxPerAddress: number | null;
  maxPerTx: number;
  listingStrategy: DropListingStrategy;
  proofReceiptTxid: string;
  published: boolean;
  syncedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DropReservationRow {
  id: string;
  collectionId: string;
  serial: number;
  buyerAddress: string;
  expiresAt: string;
  createdAt: string;
}

export interface ReserveEditionsResult {
  reservationId: string;
  serials: number[];
  expiresAt: string;
  askMicronoid: string;
}

export class DropStoreError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "DropStoreError";
    this.status = status;
    this.code = code;
  }
}

export interface DropsStore {
  createDrop(row: Omit<DropDbRow, "createdAt" | "updatedAt">): Promise<DropDbRow>;
  getDropRow(collectionId: string): Promise<DropDbRow | null>;
  listDropRows(options?: { publishedOnly?: boolean }): Promise<DropDbRow[]>;
  updateDrop(
    collectionId: string,
    patch: Partial<
      Omit<DropDbRow, "collectionId" | "creatorAddress" | "creatorTokenHash" | "createdAt" | "updatedAt">
    >,
  ): Promise<DropDbRow | null>;

  getEditions(collectionId: string): Promise<DropEditionRecord[]>;
  getEdition(collectionId: string, serial: number): Promise<DropEditionRecord | null>;
  upsertEditions(collectionId: string, editions: DropEditionRecord[]): Promise<void>;
  updateEdition(
    collectionId: string,
    serial: number,
    patch: Partial<Omit<DropEditionRecord, "collectionId" | "serial" | "createdAt" | "updatedAt">>,
  ): Promise<DropEditionRecord | null>;

  getAllowlist(collectionId: string): Promise<DropAllowlistEntry[]>;
  getAllowlistEntry(collectionId: string, address: string): Promise<DropAllowlistEntry | null>;
  getAllowlistCount(collectionId: string): Promise<number>;
  replaceAllowlist(collectionId: string, entries: DropAllowlistEntry[]): Promise<number>;
  mergeAllowlist(collectionId: string, entries: DropAllowlistEntry[]): Promise<number>;

  getActiveReservations(collectionId: string, nowIso: string): Promise<DropReservationRow[]>;
  getPurchasedCountForBuyer(collectionId: string, buyerAddress: string): Promise<number>;
  reserveEditions(params: {
    collectionId: string;
    buyerAddress: string;
    serials?: number[];
    quantity?: number;
    ttlSeconds?: number;
    nowIso: string;
    currentHeight?: number | null;
  }): Promise<ReserveEditionsResult>;
  releaseReservation(params: {
    collectionId: string;
    reservationId: string;
    buyerAddress: string;
  }): Promise<void>;
  releaseReservationBySerial(collectionId: string, serial: number): Promise<void>;

  getActivity(collectionId: string, limit?: number): Promise<DropActivityRecord[]>;
  addActivity(entry: {
    collectionId: string;
    type: DropActivityType;
    serial?: number | null;
    actorAddress?: string | null;
    priceMicronoid?: string | null;
    txid?: string | null;
    details?: Record<string, unknown> | null;
  }): Promise<DropActivityRecord>;
}

export function toDropSummary(
  row: DropDbRow,
  nowMs: number,
  currentHeight: number | null = null,
): DropSummary {
  return {
    collectionId: row.collectionId,
    creatorAddress: row.creatorAddress,
    name: row.name,
    description: row.description,
    website: row.website,
    coverImageHash: row.coverImageHash,
    collectionMetadataHash: row.collectionMetadataHash,
    totalSupply: row.totalSupply,
    mintedCount: row.mintedCount,
    listedCount: row.listedCount,
    soldCount: row.soldCount,
    remainingSupply: Math.max(0, row.totalSupply - row.soldCount),
    mintPriceMicronoid: row.mintPriceMicronoid,
    allowlistEnabled: row.allowlistEnabled,
    allowlistStartAt: row.allowlistStartAt,
    allowlistPriceMicronoid: row.allowlistPriceMicronoid,
    startAt: row.startAt,
    endAt: row.endAt,
    startHeight: row.startHeight,
    endHeight: row.endHeight,
    maxPerAddress: row.maxPerAddress,
    maxPerTx: row.maxPerTx,
    listingStrategy: row.listingStrategy,
    phase: deriveDropPhase(row, nowMs, currentHeight),
    published: row.published,
    syncedAt: row.syncedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function recomputeEditionRarityAndSave(
  store: DropsStore,
  collectionId: string,
  incoming: DropEditionRecord[],
): Promise<DropEditionRecord[]> {
  const existing = await store.getEditions(collectionId);
  const mergedMap = new Map<number, DropEditionRecord>();
  for (const ed of existing) {
    mergedMap.set(ed.serial, ed);
  }
  for (const ed of incoming) {
    const prev = mergedMap.get(ed.serial);
    mergedMap.set(ed.serial, {
      ...prev,
      ...ed,
      attributes: ed.attributes ?? prev?.attributes ?? [],
      // Preserve terminal sold status if already recorded.
      status: prev?.status === "sold" ? "sold" : ed.status,
      soldTxid: prev?.status === "sold" ? prev.soldTxid : (ed.soldTxid ?? prev?.soldTxid ?? null),
      buyerAddress:
        prev?.status === "sold" ? prev.buyerAddress : (ed.buyerAddress ?? prev?.buyerAddress ?? null),
      soldPriceMicronoid:
        prev?.status === "sold"
          ? prev.soldPriceMicronoid
          : (ed.soldPriceMicronoid ?? prev?.soldPriceMicronoid ?? null),
      soldAt: prev?.status === "sold" ? prev.soldAt : (ed.soldAt ?? prev?.soldAt ?? null),
    });
  }
  const ranked = computeRarityRanks([...mergedMap.values()].sort((a, b) => a.serial - b.serial));
  await store.upsertEditions(collectionId, ranked);
  return ranked;
}

// --- Supabase PostgREST Store ---

interface RawDropRow {
  collection_id: string;
  creator_address: string;
  creator_token_hash: string;
  name: string;
  description: string | null;
  website: string | null;
  cover_image_hash: string | null;
  collection_metadata_hash: string;
  total_supply: number;
  minted_count: number;
  listed_count: number;
  sold_count: number;
  mint_price_micronoid: string;
  allowlist_enabled: boolean;
  allowlist_start_at: string | null;
  allowlist_price_micronoid: string | null;
  start_at: string | null;
  end_at: string | null;
  start_height: number | null;
  end_height: number | null;
  max_per_address: number | null;
  max_per_tx: number;
  listing_strategy: DropListingStrategy;
  proof_receipt_txid: string;
  published: boolean;
  synced_at: string | null;
  created_at: string;
  updated_at: string;
}

interface RawEditionRow {
  collection_id: string;
  serial: number;
  name: string | null;
  metadata_hash: string;
  image_hash: string | null;
  attributes: DropAttribute[];
  rarity_score: number | string | null;
  rarity_rank: number | null;
  status: DropEditionStatus;
  owner_address: string | null;
  ask_micronoid: string | null;
  listing_expiry_height: number | null;
  listed_txid: string | null;
  sold_txid: string | null;
  buyer_address: string | null;
  sold_price_micronoid: string | null;
  sold_at: string | null;
  created_at: string;
  updated_at: string;
}

interface RawAllowlistRow {
  collection_id: string;
  address: string;
  max_allocation: number | null;
  created_at: string;
}

interface RawReservationRow {
  id: string;
  collection_id: string;
  serial: number;
  buyer_address: string;
  expires_at: string;
  created_at: string;
}

interface RawActivityRow {
  id: string;
  collection_id: string;
  type: DropActivityType;
  serial: number | null;
  actor_address: string | null;
  price_micronoid: string | null;
  txid: string | null;
  details: Record<string, unknown> | null;
  created_at: string;
}

function mapRawDrop(r: RawDropRow): DropDbRow {
  return {
    collectionId: r.collection_id,
    creatorAddress: r.creator_address,
    creatorTokenHash: r.creator_token_hash,
    name: r.name,
    description: r.description ?? null,
    website: r.website ?? null,
    coverImageHash: r.cover_image_hash ?? null,
    collectionMetadataHash: r.collection_metadata_hash,
    totalSupply: Number(r.total_supply),
    mintedCount: Number(r.minted_count),
    listedCount: Number(r.listed_count),
    soldCount: Number(r.sold_count),
    mintPriceMicronoid: String(r.mint_price_micronoid),
    allowlistEnabled: Boolean(r.allowlist_enabled),
    allowlistStartAt: r.allowlist_start_at ?? null,
    allowlistPriceMicronoid: r.allowlist_price_micronoid ? String(r.allowlist_price_micronoid) : null,
    startAt: r.start_at ?? null,
    endAt: r.end_at ?? null,
    startHeight: r.start_height !== null && r.start_height !== undefined ? Number(r.start_height) : null,
    endHeight: r.end_height !== null && r.end_height !== undefined ? Number(r.end_height) : null,
    maxPerAddress: r.max_per_address !== null && r.max_per_address !== undefined ? Number(r.max_per_address) : null,
    maxPerTx: Number(r.max_per_tx),
    listingStrategy: r.listing_strategy,
    proofReceiptTxid: r.proof_receipt_txid,
    published: Boolean(r.published),
    syncedAt: r.synced_at ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function mapRawEdition(r: RawEditionRow): DropEditionRecord {
  return {
    collectionId: r.collection_id,
    serial: Number(r.serial),
    name: r.name ?? null,
    metadataHash: r.metadata_hash,
    imageHash: r.image_hash ?? null,
    attributes: Array.isArray(r.attributes) ? r.attributes : [],
    rarityScore:
      r.rarity_score !== null && r.rarity_score !== undefined ? Number(r.rarity_score) : null,
    rarityRank: r.rarity_rank !== null && r.rarity_rank !== undefined ? Number(r.rarity_rank) : null,
    status: r.status,
    ownerAddress: r.owner_address ?? null,
    askMicronoid: r.ask_micronoid ? String(r.ask_micronoid) : null,
    listingExpiryHeight:
      r.listing_expiry_height !== null && r.listing_expiry_height !== undefined
        ? Number(r.listing_expiry_height)
        : null,
    listedTxid: r.listed_txid ?? null,
    soldTxid: r.sold_txid ?? null,
    buyerAddress: r.buyer_address ?? null,
    soldPriceMicronoid: r.sold_price_micronoid ? String(r.sold_price_micronoid) : null,
    soldAt: r.sold_at ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function mapDropPatchToColumns(
  patch: Partial<
    Omit<DropDbRow, "collectionId" | "creatorAddress" | "creatorTokenHash" | "createdAt" | "updatedAt">
  >,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (patch.name !== undefined) out.name = patch.name;
  if (patch.description !== undefined) out.description = patch.description;
  if (patch.website !== undefined) out.website = patch.website;
  if (patch.coverImageHash !== undefined) out.cover_image_hash = patch.coverImageHash;
  if (patch.collectionMetadataHash !== undefined) out.collection_metadata_hash = patch.collectionMetadataHash;
  if (patch.totalSupply !== undefined) out.total_supply = patch.totalSupply;
  if (patch.mintedCount !== undefined) out.minted_count = patch.mintedCount;
  if (patch.listedCount !== undefined) out.listed_count = patch.listedCount;
  if (patch.soldCount !== undefined) out.sold_count = patch.soldCount;
  if (patch.mintPriceMicronoid !== undefined) out.mint_price_micronoid = patch.mintPriceMicronoid;
  if (patch.allowlistEnabled !== undefined) out.allowlist_enabled = patch.allowlistEnabled;
  if (patch.allowlistStartAt !== undefined) out.allowlist_start_at = patch.allowlistStartAt;
  if (patch.allowlistPriceMicronoid !== undefined) out.allowlist_price_micronoid = patch.allowlistPriceMicronoid;
  if (patch.startAt !== undefined) out.start_at = patch.startAt;
  if (patch.endAt !== undefined) out.end_at = patch.endAt;
  if (patch.startHeight !== undefined) out.start_height = patch.startHeight;
  if (patch.endHeight !== undefined) out.end_height = patch.endHeight;
  if (patch.maxPerAddress !== undefined) out.max_per_address = patch.maxPerAddress;
  if (patch.maxPerTx !== undefined) out.max_per_tx = patch.maxPerTx;
  if (patch.listingStrategy !== undefined) out.listing_strategy = patch.listingStrategy;
  if (patch.proofReceiptTxid !== undefined) out.proof_receipt_txid = patch.proofReceiptTxid;
  if (patch.published !== undefined) out.published = patch.published;
  if (patch.syncedAt !== undefined) out.synced_at = patch.syncedAt;
  return out;
}

function mapEditionToColumns(ed: DropEditionRecord): Record<string, unknown> {
  return {
    collection_id: ed.collectionId,
    serial: ed.serial,
    name: ed.name ?? null,
    metadata_hash: ed.metadataHash,
    image_hash: ed.imageHash ?? null,
    attributes: ed.attributes ?? [],
    rarity_score: ed.rarityScore ?? null,
    rarity_rank: ed.rarityRank ?? null,
    status: ed.status,
    owner_address: ed.ownerAddress ?? null,
    ask_micronoid: ed.askMicronoid ?? null,
    listing_expiry_height: ed.listingExpiryHeight ?? null,
    listed_txid: ed.listedTxid ?? null,
    sold_txid: ed.soldTxid ?? null,
    buyer_address: ed.buyerAddress ?? null,
    sold_price_micronoid: ed.soldPriceMicronoid ?? null,
    sold_at: ed.soldAt ?? null,
  };
}

function translateReserveRpcError(err: unknown): DropStoreError {
  if (err instanceof SupabaseError) {
    if (err.code === "P0002") {
      return new DropStoreError(err.message, 404, "NOT_FOUND");
    }
    if (err.code === "42501") {
      return new DropStoreError(err.message, 403, "NOT_ALLOWLISTED");
    }
    if (err.code === "40001") {
      return new DropStoreError(err.message, 409, "CONFLICT");
    }
    if (err.code === "22023") {
      return new DropStoreError(err.message, 400, "INVALID_INPUT");
    }
    if (err.code === "P0001") {
      return new DropStoreError(err.message, 409, "RULE_VIOLATION");
    }
    return new DropStoreError(err.message, err.status >= 400 ? err.status : 502, err.code ?? "DB_ERROR");
  }
  return new DropStoreError("Failed to reserve editions", 502, "DB_ERROR");
}

export class SupabaseDropsStore implements DropsStore {
  constructor(private readonly client: SupabaseClient) {}

  async createDrop(row: Omit<DropDbRow, "createdAt" | "updatedAt">): Promise<DropDbRow> {
    try {
      const inserted = await this.client.insert<RawDropRow>("drops", {
        collection_id: row.collectionId,
        creator_address: row.creatorAddress,
        creator_token_hash: row.creatorTokenHash,
        ...mapDropPatchToColumns(row),
      });
      if (!inserted[0]) {
        throw new DropStoreError("Drop creation returned no row", 502, "DB_ERROR");
      }
      return mapRawDrop(inserted[0]);
    } catch (err: unknown) {
      if (err instanceof SupabaseError && (err.status === 409 || err.code === "23505")) {
        throw new DropStoreError("A drop for this collection is already registered", 409, "DUPLICATE");
      }
      throw err;
    }
  }

  async getDropRow(collectionId: string): Promise<DropDbRow | null> {
    const rows = await this.client.select<RawDropRow>("drops", {
      filters: { collection_id: `eq.${collectionId}` },
      limit: 1,
    });
    return rows[0] ? mapRawDrop(rows[0]) : null;
  }

  async listDropRows(options: { publishedOnly?: boolean } = {}): Promise<DropDbRow[]> {
    const filters: Record<string, string> = {};
    if (options.publishedOnly !== false) {
      filters.published = "eq.true";
    }
    const rows = await this.client.select<RawDropRow>("drops", {
      filters,
      order: "created_at.desc",
    });
    return rows.map(mapRawDrop);
  }

  async updateDrop(
    collectionId: string,
    patch: Partial<
      Omit<DropDbRow, "collectionId" | "creatorAddress" | "creatorTokenHash" | "createdAt" | "updatedAt">
    >,
  ): Promise<DropDbRow | null> {
    const body = mapDropPatchToColumns(patch);
    if (Object.keys(body).length === 0) {
      return this.getDropRow(collectionId);
    }
    const updated = await this.client.update<RawDropRow>(
      "drops",
      { collection_id: `eq.${collectionId}` },
      body,
    );
    return updated[0] ? mapRawDrop(updated[0]) : null;
  }

  private async selectAll<T>(
    table: string,
    query: { select?: string; filters?: Record<string, string>; order?: string },
    pageSize = 1000,
    maxPages = 50,
  ): Promise<T[]> {
    const out: T[] = [];
    for (let page = 0; page < maxPages; page += 1) {
      const batch = await this.client.select<T>(table, {
        ...query,
        limit: pageSize,
        offset: page * pageSize,
      });
      out.push(...batch);
      if (batch.length < pageSize) {
        break;
      }
    }
    return out;
  }

  async getEditions(collectionId: string): Promise<DropEditionRecord[]> {
    const rows = await this.selectAll<RawEditionRow>("drop_editions", {
      filters: { collection_id: `eq.${collectionId}` },
      order: "serial.asc",
    });
    return rows.map(mapRawEdition);
  }

  async getEdition(collectionId: string, serial: number): Promise<DropEditionRecord | null> {
    const rows = await this.client.select<RawEditionRow>("drop_editions", {
      filters: {
        collection_id: `eq.${collectionId}`,
        serial: `eq.${serial}`,
      },
      limit: 1,
    });
    return rows[0] ? mapRawEdition(rows[0]) : null;
  }

  async upsertEditions(collectionId: string, editions: DropEditionRecord[]): Promise<void> {
    if (editions.length === 0) {
      return;
    }
    const chunkSize = 200;
    for (let i = 0; i < editions.length; i += chunkSize) {
      const slice = editions.slice(i, i + chunkSize).map((ed) =>
        mapEditionToColumns({ ...ed, collectionId }),
      );
      await this.client.upsert("drop_editions", slice, "collection_id,serial", {
        returning: false,
      });
    }
  }

  async updateEdition(
    collectionId: string,
    serial: number,
    patch: Partial<Omit<DropEditionRecord, "collectionId" | "serial" | "createdAt" | "updatedAt">>,
  ): Promise<DropEditionRecord | null> {
    const body: Record<string, unknown> = {};
    if (patch.name !== undefined) body.name = patch.name;
    if (patch.metadataHash !== undefined) body.metadata_hash = patch.metadataHash;
    if (patch.imageHash !== undefined) body.image_hash = patch.imageHash;
    if (patch.attributes !== undefined) body.attributes = patch.attributes;
    if (patch.rarityScore !== undefined) body.rarity_score = patch.rarityScore;
    if (patch.rarityRank !== undefined) body.rarity_rank = patch.rarityRank;
    if (patch.status !== undefined) body.status = patch.status;
    if (patch.ownerAddress !== undefined) body.owner_address = patch.ownerAddress;
    if (patch.askMicronoid !== undefined) body.ask_micronoid = patch.askMicronoid;
    if (patch.listingExpiryHeight !== undefined) body.listing_expiry_height = patch.listingExpiryHeight;
    if (patch.listedTxid !== undefined) body.listed_txid = patch.listedTxid;
    if (patch.soldTxid !== undefined) body.sold_txid = patch.soldTxid;
    if (patch.buyerAddress !== undefined) body.buyer_address = patch.buyerAddress;
    if (patch.soldPriceMicronoid !== undefined) body.sold_price_micronoid = patch.soldPriceMicronoid;
    if (patch.soldAt !== undefined) body.sold_at = patch.soldAt;

    if (Object.keys(body).length === 0) {
      return this.getEdition(collectionId, serial);
    }

    const updated = await this.client.update<RawEditionRow>(
      "drop_editions",
      {
        collection_id: `eq.${collectionId}`,
        serial: `eq.${serial}`,
      },
      body,
    );
    return updated[0] ? mapRawEdition(updated[0]) : null;
  }

  async getAllowlist(collectionId: string): Promise<DropAllowlistEntry[]> {
    const rows = await this.selectAll<RawAllowlistRow>("drop_allowlist", {
      filters: { collection_id: `eq.${collectionId}` },
      order: "address.asc",
    });
    return rows.map((r) => ({
      collectionId: r.collection_id,
      address: r.address,
      maxAllocation: r.max_allocation !== null && r.max_allocation !== undefined ? Number(r.max_allocation) : null,
      createdAt: r.created_at,
    }));
  }

  async getAllowlistEntry(collectionId: string, address: string): Promise<DropAllowlistEntry | null> {
    const rows = await this.client.select<RawAllowlistRow>("drop_allowlist", {
      filters: {
        collection_id: `eq.${collectionId}`,
        address: `eq.${address}`,
      },
      limit: 1,
    });
    const r = rows[0];
    if (!r) return null;
    return {
      collectionId: r.collection_id,
      address: r.address,
      maxAllocation: r.max_allocation !== null && r.max_allocation !== undefined ? Number(r.max_allocation) : null,
      createdAt: r.created_at,
    };
  }

  async getAllowlistCount(collectionId: string): Promise<number> {
    return this.client.count("drop_allowlist", {
      collection_id: `eq.${collectionId}`,
    });
  }

  async replaceAllowlist(collectionId: string, entries: DropAllowlistEntry[]): Promise<number> {
    await this.client.delete("drop_allowlist", {
      collection_id: `eq.${collectionId}`,
    });
    return this.mergeAllowlist(collectionId, entries);
  }

  async mergeAllowlist(collectionId: string, entries: DropAllowlistEntry[]): Promise<number> {
    const chunkSize = 500;
    for (let i = 0; i < entries.length; i += chunkSize) {
      const slice = entries.slice(i, i + chunkSize).map((e) => ({
        collection_id: collectionId,
        address: e.address,
        max_allocation: e.maxAllocation ?? null,
      }));
      await this.client.upsert("drop_allowlist", slice, "collection_id,address", {
        returning: false,
      });
    }
    return this.getAllowlistCount(collectionId);
  }

  async getActiveReservations(collectionId: string, nowIso: string): Promise<DropReservationRow[]> {
    const rows = await this.client.select<RawReservationRow>("drop_reservations", {
      filters: {
        collection_id: `eq.${collectionId}`,
        expires_at: `gt.${nowIso}`,
      },
    });
    return rows.map((r) => ({
      id: r.id,
      collectionId: r.collection_id,
      serial: Number(r.serial),
      buyerAddress: r.buyer_address,
      expiresAt: r.expires_at,
      createdAt: r.created_at,
    }));
  }

  async getPurchasedCountForBuyer(collectionId: string, buyerAddress: string): Promise<number> {
    return this.client.count("drop_editions", {
      collection_id: `eq.${collectionId}`,
      status: "eq.sold",
      buyer_address: `eq.${buyerAddress}`,
    });
  }

  async reserveEditions(params: {
    collectionId: string;
    buyerAddress: string;
    serials?: number[];
    quantity?: number;
    ttlSeconds?: number;
    nowIso: string;
  }): Promise<ReserveEditionsResult> {
    try {
      const rows = await this.client.rpc<
        Array<{
          reservation_id: string;
          serials: number[];
          expires_at: string;
          ask_micronoid: string;
        }>
      >("reserve_drop_editions", {
        p_collection_id: params.collectionId,
        p_buyer_address: params.buyerAddress,
        p_serials: params.serials && params.serials.length > 0 ? params.serials : null,
        p_quantity: params.quantity ?? null,
        p_ttl_seconds: params.ttlSeconds ?? DEFAULT_DROP_RESERVATION_TTL_SECONDS,
        p_now: params.nowIso,
      });
      const row = Array.isArray(rows) ? rows[0] : null;
      if (!row) {
        throw new DropStoreError("Reservation RPC returned no data", 502, "DB_ERROR");
      }
      return {
        reservationId: row.reservation_id,
        serials: row.serials.map(Number),
        expiresAt: row.expires_at,
        askMicronoid: String(row.ask_micronoid),
      };
    } catch (err: unknown) {
      if (err instanceof DropStoreError) throw err;
      throw translateReserveRpcError(err);
    }
  }

  async releaseReservation(params: {
    collectionId: string;
    reservationId: string;
    buyerAddress: string;
  }): Promise<void> {
    await this.client.delete("drop_reservations", {
      collection_id: `eq.${params.collectionId}`,
      id: `eq.${params.reservationId}`,
      buyer_address: `eq.${params.buyerAddress}`,
    });
  }

  async releaseReservationBySerial(collectionId: string, serial: number): Promise<void> {
    await this.client.delete("drop_reservations", {
      collection_id: `eq.${collectionId}`,
      serial: `eq.${serial}`,
    });
  }

  async getActivity(collectionId: string, limit = 50): Promise<DropActivityRecord[]> {
    const rows = await this.client.select<RawActivityRow>("drop_activity", {
      filters: { collection_id: `eq.${collectionId}` },
      order: "created_at.desc",
      limit,
    });
    return rows.map((r) => ({
      id: r.id,
      collectionId: r.collection_id,
      type: r.type,
      serial: r.serial !== null && r.serial !== undefined ? Number(r.serial) : null,
      actorAddress: r.actor_address ?? null,
      priceMicronoid: r.price_micronoid ? String(r.price_micronoid) : null,
      txid: r.txid ?? null,
      details: r.details ?? null,
      createdAt: r.created_at,
    }));
  }

  async addActivity(entry: {
    collectionId: string;
    type: DropActivityType;
    serial?: number | null;
    actorAddress?: string | null;
    priceMicronoid?: string | null;
    txid?: string | null;
    details?: Record<string, unknown> | null;
  }): Promise<DropActivityRecord> {
    const rows = await this.client.insert<RawActivityRow>("drop_activity", {
      collection_id: entry.collectionId,
      type: entry.type,
      serial: entry.serial ?? null,
      actor_address: entry.actorAddress ?? null,
      price_micronoid: entry.priceMicronoid ?? null,
      txid: entry.txid ?? null,
      details: entry.details ?? null,
    });
    const r = rows[0];
    if (!r) {
      throw new DropStoreError("Activity insert returned no row", 502, "DB_ERROR");
    }
    return {
      id: r.id,
      collectionId: r.collection_id,
      type: r.type,
      serial: r.serial !== null && r.serial !== undefined ? Number(r.serial) : null,
      actorAddress: r.actor_address ?? null,
      priceMicronoid: r.price_micronoid ? String(r.price_micronoid) : null,
      txid: r.txid ?? null,
      details: r.details ?? null,
      createdAt: r.created_at,
    };
  }
}

// --- In-Memory Store (for tests & local DI; mirrors Postgres RPC locking semantics) ---

export class MemoryDropsStore implements DropsStore {
  private readonly drops = new Map<string, DropDbRow>();
  private readonly editions = new Map<string, Map<number, DropEditionRecord>>();
  private readonly allowlist = new Map<string, Map<string, DropAllowlistEntry>>();
  private readonly reservations = new Map<string, Map<number, DropReservationRow>>();
  private readonly activity = new Map<string, DropActivityRecord[]>();
  private readonly reserveLocks = new Map<string, Promise<unknown>>();

  private async withReserveLock<T>(collectionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.reserveLocks.get(collectionId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    this.reserveLocks.set(collectionId, run.catch(() => undefined));
    return run;
  }

  async createDrop(row: Omit<DropDbRow, "createdAt" | "updatedAt">): Promise<DropDbRow> {
    if (this.drops.has(row.collectionId)) {
      throw new DropStoreError("A drop for this collection is already registered", 409, "DUPLICATE");
    }
    const now = new Date().toISOString();
    const stored: DropDbRow = { ...row, createdAt: now, updatedAt: now };
    this.drops.set(row.collectionId, stored);
    return { ...stored };
  }

  async getDropRow(collectionId: string): Promise<DropDbRow | null> {
    const row = this.drops.get(collectionId);
    return row ? { ...row } : null;
  }

  async listDropRows(options: { publishedOnly?: boolean } = {}): Promise<DropDbRow[]> {
    const all = [...this.drops.values()];
    const filtered = options.publishedOnly === false ? all : all.filter((d) => d.published);
    return filtered
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .map((d) => ({ ...d }));
  }

  async updateDrop(
    collectionId: string,
    patch: Partial<
      Omit<DropDbRow, "collectionId" | "creatorAddress" | "creatorTokenHash" | "createdAt" | "updatedAt">
    >,
  ): Promise<DropDbRow | null> {
    const existing = this.drops.get(collectionId);
    if (!existing) return null;
    const updated: DropDbRow = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.drops.set(collectionId, updated);
    return { ...updated };
  }

  async getEditions(collectionId: string): Promise<DropEditionRecord[]> {
    const map = this.editions.get(collectionId);
    if (!map) return [];
    return [...map.values()]
      .sort((a, b) => a.serial - b.serial)
      .map((e) => ({ ...e, attributes: [...e.attributes] }));
  }

  async getEdition(collectionId: string, serial: number): Promise<DropEditionRecord | null> {
    const ed = this.editions.get(collectionId)?.get(serial);
    return ed ? { ...ed, attributes: [...ed.attributes] } : null;
  }

  async upsertEditions(collectionId: string, editions: DropEditionRecord[]): Promise<void> {
    let map = this.editions.get(collectionId);
    if (!map) {
      map = new Map();
      this.editions.set(collectionId, map);
    }
    const now = new Date().toISOString();
    for (const ed of editions) {
      const prev = map.get(ed.serial);
      map.set(ed.serial, {
        ...ed,
        collectionId,
        attributes: [...(ed.attributes ?? [])],
        createdAt: prev?.createdAt ?? now,
        updatedAt: now,
      });
    }
  }

  async updateEdition(
    collectionId: string,
    serial: number,
    patch: Partial<Omit<DropEditionRecord, "collectionId" | "serial" | "createdAt" | "updatedAt">>,
  ): Promise<DropEditionRecord | null> {
    const map = this.editions.get(collectionId);
    const existing = map?.get(serial);
    if (!existing || !map) return null;
    const updated: DropEditionRecord = {
      ...existing,
      ...patch,
      attributes: patch.attributes ? [...patch.attributes] : [...existing.attributes],
      updatedAt: new Date().toISOString(),
    };
    map.set(serial, updated);
    return { ...updated, attributes: [...updated.attributes] };
  }

  async getAllowlist(collectionId: string): Promise<DropAllowlistEntry[]> {
    const map = this.allowlist.get(collectionId);
    if (!map) return [];
    return [...map.values()]
      .sort((a, b) => a.address.localeCompare(b.address))
      .map((e) => ({ ...e }));
  }

  async getAllowlistEntry(collectionId: string, address: string): Promise<DropAllowlistEntry | null> {
    const entry = this.allowlist.get(collectionId)?.get(address);
    return entry ? { ...entry } : null;
  }

  async getAllowlistCount(collectionId: string): Promise<number> {
    return this.allowlist.get(collectionId)?.size ?? 0;
  }

  async replaceAllowlist(collectionId: string, entries: DropAllowlistEntry[]): Promise<number> {
    this.allowlist.set(collectionId, new Map());
    return this.mergeAllowlist(collectionId, entries);
  }

  async mergeAllowlist(collectionId: string, entries: DropAllowlistEntry[]): Promise<number> {
    let map = this.allowlist.get(collectionId);
    if (!map) {
      map = new Map();
      this.allowlist.set(collectionId, map);
    }
    const now = new Date().toISOString();
    for (const entry of entries) {
      const prev = map.get(entry.address);
      map.set(entry.address, {
        collectionId,
        address: entry.address,
        maxAllocation: entry.maxAllocation ?? null,
        createdAt: prev?.createdAt ?? now,
      });
    }
    return map.size;
  }

  async getActiveReservations(collectionId: string, nowIso: string): Promise<DropReservationRow[]> {
    const map = this.reservations.get(collectionId);
    if (!map) return [];
    const nowMs = Date.parse(nowIso);
    const active: DropReservationRow[] = [];
    for (const [serial, res] of map.entries()) {
      if (Date.parse(res.expiresAt) <= nowMs) {
        map.delete(serial);
        continue;
      }
      active.push({ ...res });
    }
    return active;
  }

  async getPurchasedCountForBuyer(collectionId: string, buyerAddress: string): Promise<number> {
    const map = this.editions.get(collectionId);
    if (!map) return 0;
    let count = 0;
    for (const ed of map.values()) {
      if (ed.status === "sold" && ed.buyerAddress === buyerAddress) {
        count += 1;
      }
    }
    return count;
  }

  async reserveEditions(params: {
    collectionId: string;
    buyerAddress: string;
    serials?: number[];
    quantity?: number;
    ttlSeconds?: number;
    nowIso: string;
    currentHeight?: number | null;
  }): Promise<ReserveEditionsResult> {
    return this.withReserveLock(params.collectionId, async () => {
      const drop = this.drops.get(params.collectionId);
      if (!drop || !drop.published) {
        throw new DropStoreError("Drop not found", 404, "NOT_FOUND");
      }

      const nowMs = Date.parse(params.nowIso);
      const ttl = Math.max(15, Math.min(params.ttlSeconds ?? DEFAULT_DROP_RESERVATION_TTL_SECONDS, 900));
      const expiresAt = new Date(nowMs + ttl * 1000).toISOString();

      let resMap = this.reservations.get(params.collectionId);
      if (!resMap) {
        resMap = new Map();
        this.reservations.set(params.collectionId, resMap);
      }
      // Purge expired reservations.
      for (const [serial, res] of resMap.entries()) {
        if (Date.parse(res.expiresAt) <= nowMs) {
          resMap.delete(serial);
        }
      }

      const phase = deriveDropPhase(drop, nowMs, params.currentHeight ?? null);
      if (phase === "completed") {
        throw new DropStoreError("Drop is sold out", 409, "RULE_VIOLATION");
      }
      if (phase === "ended") {
        throw new DropStoreError("Drop has ended", 409, "RULE_VIOLATION");
      }
      if (phase === "upcoming") {
        throw new DropStoreError("Drop has not started yet", 409, "RULE_VIOLATION");
      }

      const allowlistEntry = this.allowlist.get(params.collectionId)?.get(params.buyerAddress) ?? null;
      if (phase === "allowlist" && !allowlistEntry) {
        throw new DropStoreError("Wallet is not on the allowlist for this phase", 403, "NOT_ALLOWLISTED");
      }

      const uniqueSerials =
        params.serials && params.serials.length > 0
          ? [...new Set(params.serials)].sort((a, b) => a - b)
          : null;
      const requested = uniqueSerials ? uniqueSerials.length : (params.quantity ?? 1);
      if (!Number.isSafeInteger(requested) || requested < 1) {
        throw new DropStoreError("Quantity must be at least 1", 400, "INVALID_INPUT");
      }
      if (requested > drop.maxPerTx) {
        throw new DropStoreError(`Quantity exceeds max per transaction (${drop.maxPerTx})`, 409, "RULE_VIOLATION");
      }

      let effectiveCap = drop.maxPerAddress;
      if (phase === "allowlist" && allowlistEntry?.maxAllocation != null) {
        effectiveCap =
          effectiveCap !== null
            ? Math.min(effectiveCap, allowlistEntry.maxAllocation)
            : allowlistEntry.maxAllocation;
      }

      if (effectiveCap !== null) {
        const purchased = await this.getPurchasedCountForBuyer(params.collectionId, params.buyerAddress);
        let activeReserved = 0;
        for (const res of resMap.values()) {
          if (res.buyerAddress === params.buyerAddress) {
            activeReserved += 1;
          }
        }
        if (purchased + activeReserved + requested > effectiveCap) {
          throw new DropStoreError(
            `Quantity exceeds wallet allocation cap (${effectiveCap})`,
            409,
            "RULE_VIOLATION",
          );
        }
      }

      const edMap = this.editions.get(params.collectionId) ?? new Map<number, DropEditionRecord>();
      let selected: number[];
      if (uniqueSerials) {
        for (const serial of uniqueSerials) {
          const ed = edMap.get(serial);
          if (!ed || ed.status !== "listed" || resMap.has(serial)) {
            throw new DropStoreError(
              "One or more requested editions are unavailable or already reserved",
              409,
              "CONFLICT",
            );
          }
        }
        selected = uniqueSerials;
      } else {
        const available = [...edMap.values()]
          .filter((ed) => ed.status === "listed" && !resMap!.has(ed.serial))
          .sort((a, b) => a.serial - b.serial)
          .slice(0, requested)
          .map((ed) => ed.serial);
        if (available.length < requested) {
          throw new DropStoreError(
            "Not enough listed editions available to reserve",
            409,
            "CONFLICT",
          );
        }
        selected = available;
      }

      const reservationId = randomUUID();
      for (const serial of selected) {
        resMap.set(serial, {
          id: reservationId,
          collectionId: params.collectionId,
          serial,
          buyerAddress: params.buyerAddress,
          expiresAt,
          createdAt: params.nowIso,
        });
      }

      const askMicronoid =
        phase === "allowlist" && drop.allowlistPriceMicronoid
          ? drop.allowlistPriceMicronoid
          : drop.mintPriceMicronoid;

      return {
        reservationId,
        serials: selected,
        expiresAt,
        askMicronoid,
      };
    });
  }

  async releaseReservation(params: {
    collectionId: string;
    reservationId: string;
    buyerAddress: string;
  }): Promise<void> {
    const resMap = this.reservations.get(params.collectionId);
    if (!resMap) return;
    for (const [serial, res] of resMap.entries()) {
      if (res.id === params.reservationId && res.buyerAddress === params.buyerAddress) {
        resMap.delete(serial);
      }
    }
  }

  async releaseReservationBySerial(collectionId: string, serial: number): Promise<void> {
    this.reservations.get(collectionId)?.delete(serial);
  }

  async getActivity(collectionId: string, limit = 50): Promise<DropActivityRecord[]> {
    const list = this.activity.get(collectionId) ?? [];
    return list.slice(0, limit).map((a) => ({ ...a }));
  }

  async addActivity(entry: {
    collectionId: string;
    type: DropActivityType;
    serial?: number | null;
    actorAddress?: string | null;
    priceMicronoid?: string | null;
    txid?: string | null;
    details?: Record<string, unknown> | null;
  }): Promise<DropActivityRecord> {
    let list = this.activity.get(entry.collectionId);
    if (!list) {
      list = [];
      this.activity.set(entry.collectionId, list);
    }
    const record: DropActivityRecord = {
      id: randomUUID(),
      collectionId: entry.collectionId,
      type: entry.type,
      serial: entry.serial ?? null,
      actorAddress: entry.actorAddress ?? null,
      priceMicronoid: entry.priceMicronoid ?? null,
      txid: entry.txid ?? null,
      details: entry.details ?? null,
      createdAt: new Date().toISOString(),
    };
    list.unshift(record);
    return { ...record };
  }
}
