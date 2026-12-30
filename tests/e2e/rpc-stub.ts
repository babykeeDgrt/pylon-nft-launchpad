import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

const FIXTURE_PATH =
  "/home/michael/dev_/parano1d-prover-wasm/test/fixtures/fixture-create-collection.json";
const CHAIN_HELPER_BIN = path.resolve(
  process.cwd(),
  "tests/e2e/chain-helper/target/release/e2e-chain-helper",
);

const MAX_RPC_BODY_BYTES = 2_237_632;
const STUB_STATE_ROOT = "b".repeat(64);
const STUB_DIFFICULTY_TARGET = `0000${"f".repeat(60)}`;
const NOIDNT21_PREFIX = "4e4f49444e543231";
const PAGED_SPEND_PREFIX = "a3";
const NOIDAS21_MAGIC = Buffer.from("NOIDAS21", "ascii");
const NOIDAS21_VERSION = 1;
const KIND_NFT_COLLECTION = 4;
const KIND_NFT_LISTING_DEFINITION = 64;
const KIND_NFT_LISTING = 65;
const NFT_FEE_CREDIT_MICRONOID = 100_000n;
const FEE_BASE_MICRONOID = 5_000n;
const FEE_INPUT_MICRONOID = 100n;
const FEE_OUTPUT_MICRONOID = 700n;
const FEE_GROWTH_PRICE_MICRONOID = 1_000n;
const HEX64_RE = /^[0-9a-f]{64}$/;
const OWNER_RE = /^o1[a-z0-9]{6,126}$/;
const DECIMAL_RE = /^(?:0|[1-9][0-9]*)$/;

const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32M_CONST = 0x2bc830a3;
const BECH32_GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function bech32Polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i += 1) {
      if ((top >>> i) & 1) {
        chk ^= BECH32_GEN[i]!;
      }
    }
  }
  return chk;
}

function bech32HrpExpand(hrp: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < hrp.length; i += 1) {
    out.push(hrp.charCodeAt(i) >>> 5);
  }
  out.push(0);
  for (let i = 0; i < hrp.length; i += 1) {
    out.push(hrp.charCodeAt(i) & 31);
  }
  return out;
}

function convertBits(data: number[], fromBits: number, toBits: number, pad: boolean): number[] | null {
  let acc = 0;
  let bits = 0;
  const ret: number[] = [];
  const maxv = (1 << toBits) - 1;
  const maxAcc = (1 << (fromBits + toBits - 1)) - 1;
  for (const value of data) {
    if (value < 0 || value >> fromBits !== 0) return null;
    acc = ((acc << fromBits) | value) & maxAcc;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      ret.push((acc >>> bits) & maxv);
    }
  }
  if (pad) {
    if (bits > 0) ret.push((acc << (toBits - bits)) & maxv);
  } else if (bits >= fromBits || ((acc << (toBits - bits)) & maxv) !== 0) {
    return null;
  }
  return ret;
}

function validateBech32mAddress(
  raw: string,
): { valid: true; address: string; hrp: string; payloadHex: string } | { valid: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { valid: false, error: "Empty address" };
  if (trimmed.toLowerCase() !== trimmed && trimmed.toUpperCase() !== trimmed) {
    return { valid: false, error: "Mixed-case bech32m address" };
  }
  const lower = trimmed.toLowerCase();
  const pos = lower.lastIndexOf("1");
  if (pos < 1 || pos + 7 > lower.length) {
    return { valid: false, error: "Invalid bech32m separator or length" };
  }
  const hrp = lower.slice(0, pos);
  if (hrp !== "o") {
    return { valid: false, error: `Invalid address HRP '${hrp}' (expected 'o')` };
  }
  const dataPart = lower.slice(pos + 1);
  const words: number[] = [];
  for (let i = 0; i < dataPart.length; i += 1) {
    const idx = BECH32_CHARSET.indexOf(dataPart[i]!);
    if (idx === -1) {
      return { valid: false, error: "Invalid bech32m character" };
    }
    words.push(idx);
  }
  const polymod = bech32Polymod([...bech32HrpExpand(hrp), ...words]);
  if (polymod !== BECH32M_CONST) {
    return { valid: false, error: "Invalid bech32m checksum" };
  }
  const payload = convertBits(words.slice(0, -6), 5, 8, false);
  if (!payload || payload.length !== 32) {
    return { valid: false, error: "Address payload must be 32 bytes" };
  }
  return {
    valid: true,
    address: lower,
    hrp,
    payloadHex: Buffer.from(payload).toString("hex"),
  };
}

function addressToDigestBytes(addr: string): Buffer {
  return createHash("sha256").update(addr, "utf8").digest();
}

function makeNoidas21Header(kind: number): Buffer {
  const hdr = Buffer.alloc(12);
  NOIDAS21_MAGIC.copy(hdr, 0);
  hdr.writeUInt16LE(NOIDAS21_VERSION, 8);
  hdr.writeUInt16LE(kind, 10);
  return hdr;
}

function encodeNoidas21CollectionHex(record: StubCollectionRecord): string {
  const buf = Buffer.alloc(140);
  makeNoidas21Header(KIND_NFT_COLLECTION).copy(buf, 0);
  Buffer.from(record.collection_id, "hex").copy(buf, 12);
  addressToDigestBytes(record.creator).copy(buf, 44);
  buf.writeBigUInt64LE(BigInt(record.maximum_items), 76);
  buf.writeBigUInt64LE(BigInt(record.issued_items), 84);
  Buffer.from(record.metadata_hash, "hex").copy(buf, 92);
  return buf.toString("hex");
}

function encodeNoidas21ListingDefinitionHex(record: StubListingRecord): string {
  const buf = Buffer.alloc(140);
  makeNoidas21Header(KIND_NFT_LISTING_DEFINITION).copy(buf, 0);
  Buffer.from(record.collection_id, "hex").copy(buf, 12);
  addressToDigestBytes(record.seller).copy(buf, 44);
  Buffer.from(record.metadata_hash, "hex").copy(buf, 76);
  buf.writeBigUInt64LE(BigInt(record.serial), 108);
  buf.writeBigUInt64LE(1n, 116); // source_creation_id
  buf.writeBigUInt64LE(BigInt(record.ask_micronoid), 124);
  buf.writeBigUInt64LE(BigInt(record.expiry_height), 132);
  return buf.toString("hex");
}

function encodeNoidas21ListingStateHex(record: StubListingRecord, registeredHeight: number): string {
  const listingId = createHash("sha256")
    .update(`listing:${record.collection_id}:${record.serial}`, "utf8")
    .digest();
  const buf = Buffer.alloc(140);
  makeNoidas21Header(KIND_NFT_LISTING).copy(buf, 0);
  listingId.copy(buf, 12);
  Buffer.from(record.collection_id, "hex").copy(buf, 44);
  buf.writeBigUInt64LE(BigInt(record.serial), 76);
  buf.writeBigUInt64LE(1n, 84); // generation
  // f[5..7] (92..124): queue_root (zeros)
  buf.writeBigUInt64LE(BigInt(registeredHeight), 124);
  buf.writeUInt16LE(0, 132); // request_count
  buf.writeUInt8(0, 134); // phase: 0 = Idle
  return buf.toString("hex");
}

function makeCollectionCatalogKeyHex(collectionId: string): string {
  const prefix = Buffer.alloc(2);
  prefix.writeUInt16BE(KIND_NFT_COLLECTION, 0);
  return Buffer.concat([prefix, Buffer.from(collectionId, "hex")]).toString("hex");
}

function makeListingCatalogKeyHex(collectionId: string, serial: string): string {
  const prefix = Buffer.from([0x80, 0x01]);
  const serialBuf = Buffer.alloc(8);
  serialBuf.writeBigUInt64BE(BigInt(serial), 0);
  return Buffer.concat([prefix, Buffer.from(collectionId, "hex"), serialBuf]).toString("hex");
}

function makeRootHex(label: string): string {
  return createHash("sha256").update(label, "utf8").digest("hex");
}

interface ProverFixture {
  expected_address: string;
  secret_hex: string;
  operation_plan: {
    native_plan: {
      parent_header_hex: string;
      review: {
        collection_id: string;
        [key: string]: unknown;
      };
      [key: string]: unknown;
    };
  };
}

interface ChainBlock {
  hash: string;
  prevHash: string;
  txRoot: string;
  height: number;
  timestamp: number;
  headerHex: string;
  txHashes: string[];
}

export interface RecordedRpcRequest {
  method: string | null;
  params: unknown;
  rawBody: string;
  authHeader: string | undefined;
}

export interface RecordedSubmittedIntent {
  txid: string;
  byteLength: number;
  action: string | null;
  collectionId: string | null;
  metadataHashes: string[];
  height: number;
  blockHash: string;
}

export interface StubReceiptNftInfo {
  collection_id: string;
  serial: number;
  owner: string;
  metadata_hash: string;
  unlock_height: number;
  listed: boolean;
  ask_micronoid: number | null;
  expiry_height: number | null;
}

export interface StubReceiptNoidInfo {
  owner: string;
  amount_micronoid: string;
}

export interface StubReceiptCreatedInfo {
  kind: string;
  id: string;
  metadata_hash: string;
  supply_or_maximum: string;
}

export interface StubReceiptNativeInfo {
  operation: string;
  authority: string;
  token_inputs: unknown[];
  token_outputs: unknown[];
  nft_inputs: StubReceiptNftInfo[];
  nft_outputs: StubReceiptNftInfo[];
  noid_inputs: StubReceiptNoidInfo[];
  noid_outputs: StubReceiptNoidInfo[];
  reserves: unknown[];
  created: StubReceiptCreatedInfo[];
}

export interface StubReceiptVerifyResponse {
  merkle_valid: boolean;
  canonical: boolean;
  confirmed: boolean;
  error: string | null;
  authenticated_summary?: {
    txid: string;
    claimed_height: number;
    confirmed_unix: number;
    tx_index: number;
    tx_count: number;
    fee_micronoid: number;
    inputs: Array<{ slot_index: number; owner: string }>;
    outputs: Array<{ slot_index: number; amount_micronoid: number; owner: string }>;
    native?: StubReceiptNativeInfo;
  };
}

export interface StubCollectionRecord {
  type: "collection";
  collection_id: string;
  creator: string;
  maximum_items: string;
  issued_items: string;
  metadata_hash: string;
}

export interface StubSlotRecord {
  slot_index: number;
  value: string;
  creation_id: string;
  unlock_height: number;
  reserved: boolean;
}

export interface StubListingRecord {
  type: "listing";
  collection_id: string;
  serial: string;
  seller: string;
  ask_micronoid: string;
  expiry_height: number;
  metadata_hash: string;
  slot_index?: number;
  sequence?: number;
  source_sequence?: number;
}

export interface StubNftItemRecord {
  type: "nft";
  collection_id: string;
  serial: string;
  owner: string;
  metadata_hash: string;
  slot_index?: number;
  sequence?: number;
  unlock_height?: number;
}

export interface E2eRpcStub {
  readonly url: string;
  readonly port: number;
  readonly apiKey: string;
  readonly fixtureSecretHex: string;
  readonly fixtureAddress: string;
  readonly fixtureCollectionId: string;
  readonly requests: RecordedRpcRequest[];
  readonly submittedIntents: RecordedSubmittedIntent[];
  readonly tipChangedInjections: number;
  readonly chainTipHeight: number;
  verifyReceipt: (receiptHex: string) => StubReceiptVerifyResponse;
  getReceiptMetadataHashes: (receiptHex: string) => string[] | null;
  seedCollection: (record: Omit<StubCollectionRecord, "type">) => void;
  seedListing: (record: Omit<StubListingRecord, "type">) => void;
  seedHolding: (record: Omit<StubNftItemRecord, "type">) => void;
  seedSlots: (owner: string, slots: StubSlotRecord[]) => void;
  getSlots: (owner: string) => StubSlotRecord[];
  close: () => Promise<void>;
}

function runChainHelper<T>(subcommand: string, input: unknown): T {
  const stdout = execFileSync(CHAIN_HELPER_BIN, [subcommand], {
    input: JSON.stringify(input),
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
  return JSON.parse(stdout.trim()) as T;
}

function readFixture(): ProverFixture {
  return JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as ProverFixture;
}

async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_RPC_BODY_BYTES) {
      return null;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(payload));
}

interface ValidatedPrepareInfo {
  action: string;
  collectionId: string | null;
  metadataHashes: string[];
  maximumItems?: string;
  serial?: string;
  askMicronoid?: string;
  expiryHeight?: number;
  recipient?: string;
}

function validatePrepareRequest(raw: unknown): ValidatedPrepareInfo {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw { code: -32602, message: "Expected NativeWalletRequest object" };
  }
  const req = raw as Record<string, unknown>;
  const action = req.action;
  if (typeof action !== "string") {
    throw { code: -32602, message: "Missing action" };
  }

  switch (action) {
    case "create_collection": {
      if (typeof req.maximum_items !== "string" || !DECIMAL_RE.test(req.maximum_items)) {
        throw { code: -32602, message: "Invalid maximum_items" };
      }
      if (typeof req.metadata_hash !== "string" || !HEX64_RE.test(req.metadata_hash)) {
        throw { code: -32602, message: "Invalid metadata_hash" };
      }
      return {
        action,
        collectionId: null,
        metadataHashes: [req.metadata_hash],
        maximumItems: req.maximum_items,
      };
    }
    case "mint_nfts": {
      if (typeof req.collection_id !== "string" || !HEX64_RE.test(req.collection_id)) {
        throw { code: -32602, message: "Invalid collection_id" };
      }
      if (
        !Array.isArray(req.metadata_hashes) ||
        req.metadata_hashes.length < 1 ||
        req.metadata_hashes.length > 128 ||
        !req.metadata_hashes.every((h) => typeof h === "string" && HEX64_RE.test(h))
      ) {
        throw { code: -32602, message: "Invalid metadata_hashes" };
      }
      return {
        action,
        collectionId: req.collection_id,
        metadataHashes: req.metadata_hashes as string[],
      };
    }
    case "list_nft": {
      if (typeof req.collection_id !== "string" || !HEX64_RE.test(req.collection_id)) {
        throw { code: -32602, message: "Invalid collection_id" };
      }
      if (typeof req.serial !== "string" || !DECIMAL_RE.test(req.serial)) {
        throw { code: -32602, message: "Invalid serial" };
      }
      if (typeof req.ask_micronoid !== "string" || !DECIMAL_RE.test(req.ask_micronoid)) {
        throw { code: -32602, message: "Invalid ask_micronoid" };
      }
      if (
        typeof req.expiry_height !== "number" ||
        !Number.isInteger(req.expiry_height) ||
        req.expiry_height <= 0
      ) {
        throw { code: -32602, message: "Invalid expiry_height" };
      }
      return {
        action,
        collectionId: req.collection_id,
        metadataHashes: [],
        serial: req.serial,
        askMicronoid: req.ask_micronoid,
        expiryHeight: req.expiry_height,
      };
    }
    case "buy_nft": {
      if (typeof req.collection_id !== "string" || !HEX64_RE.test(req.collection_id)) {
        throw { code: -32602, message: "Invalid collection_id" };
      }
      if (typeof req.serial !== "string" || !DECIMAL_RE.test(req.serial)) {
        throw { code: -32602, message: "Invalid serial" };
      }
      if (
        typeof req.maximum_ask_micronoid !== "string" ||
        !DECIMAL_RE.test(req.maximum_ask_micronoid)
      ) {
        throw { code: -32602, message: "Invalid maximum_ask_micronoid" };
      }
      return {
        action,
        collectionId: req.collection_id,
        metadataHashes: [],
        serial: req.serial,
        askMicronoid: req.maximum_ask_micronoid,
      };
    }
    case "cancel_listing": {
      if (typeof req.collection_id !== "string" || !HEX64_RE.test(req.collection_id)) {
        throw { code: -32602, message: "Invalid collection_id" };
      }
      if (typeof req.serial !== "string" || !DECIMAL_RE.test(req.serial)) {
        throw { code: -32602, message: "Invalid serial" };
      }
      return {
        action,
        collectionId: req.collection_id,
        metadataHashes: [],
        serial: req.serial,
      };
    }
    case "transfer_nft": {
      if (typeof req.collection_id !== "string" || !HEX64_RE.test(req.collection_id)) {
        throw { code: -32602, message: "Invalid collection_id" };
      }
      if (typeof req.serial !== "string" || !DECIMAL_RE.test(req.serial)) {
        throw { code: -32602, message: "Invalid serial" };
      }
      if (typeof req.recipient !== "string") {
        throw { code: -32602, message: "Invalid recipient" };
      }
      const checked = validateBech32mAddress(req.recipient);
      if (!checked.valid) {
        throw { code: -32602, message: `Invalid recipient: ${checked.error}` };
      }
      return {
        action,
        collectionId: req.collection_id,
        metadataHashes: [],
        serial: req.serial,
        recipient: checked.address,
      };
    }
    default:
      throw { code: -32602, message: `Unsupported stub action: ${action}` };
  }
}

export async function startE2eRpcStub(options: {
  apiKey: string;
  skipTipChangedInjection?: boolean;
}): Promise<E2eRpcStub> {
  const fixture = readFixture();
  const realNativePlan = fixture.operation_plan.native_plan;
  const fixtureCollectionId = realNativePlan.review.collection_id;
  const requests: RecordedRpcRequest[] = [];
  const submittedIntents: RecordedSubmittedIntent[] = [];

  // Initialize real Poseidon2b-linked chain from the fixture parent header.
  const genesisParentInfo = runChainHelper<{
    hash: string;
    prev_hash: string;
    tx_root: string;
    height: number;
    timestamp: number;
  }>("header-info", { header_hex: realNativePlan.parent_header_hex });

  const genesisParentBlock: ChainBlock = {
    hash: genesisParentInfo.hash,
    prevHash: genesisParentInfo.prev_hash,
    txRoot: genesisParentInfo.tx_root,
    height: genesisParentInfo.height,
    timestamp: genesisParentInfo.timestamp,
    headerHex: realNativePlan.parent_header_hex,
    txHashes: [],
  };

  const blocksByHash = new Map<string, ChainBlock>([[genesisParentBlock.hash, genesisParentBlock]]);
  const blocksByHeight = new Map<number, ChainBlock>([
    [genesisParentBlock.height, genesisParentBlock],
  ]);
  let tipBlock: ChainBlock = genesisParentBlock;

  interface ConfirmedStubTx {
    txid: string;
    height: number;
    blockHash: string;
    txIndex: number;
    feeMicronoid: string;
    collectionId: string | null;
    action: string | null;
    metadataHashes: string[];
    authority: string | null;
    nativeSummary?: StubReceiptNativeInfo;
  }
  const txMap = new Map<string, ConfirmedStubTx>();
  const confirmedTxs: ConfirmedStubTx[] = [];
  // Remember metadata hashes directly by verified receiptHex so duplicate fixture txids
  // across blocks (e.g. create_collection at #280000 and mint_nfts at #280001) never collide.
  const verifiedReceiptToMeta = new Map<string, string[]>();

  let lastPreparedAction: string | null = null;
  let lastPreparedCollectionId: string | null = null;
  let lastPreparedMetadataHashes: string[] = [];
  let lastPreparedOwner: string | null = null;
  let lastPreparedMaxItems: string | null = null;
  let lastPreparedSerial: string | null = null;
  let lastPreparedAskMicronoid: string | null = null;
  let lastPreparedExpiryHeight: number | null = null;
  let lastPreparedRecipient: string | null = null;
  let prepareNonce = 0;
  let injectedTipChangedOnMint = Boolean(options.skipTipChangedInjection);
  let tipChangedInjections = 0;

  let nextNativeSlotIndex = 200;
  let nextNativeSequence = 500;
  let nextCoinCreationId = 2_000n;
  let nextSlotHintBase = 5_000;

  const collections = new Map<string, StubCollectionRecord>();
  const listings = new Map<string, StubListingRecord>();
  const holdingsByOwner = new Map<string, StubNftItemRecord[]>();
  const slotsByOwner = new Map<string, StubSlotRecord[]>([
    [
      fixture.expected_address,
      [
        {
          slot_index: 10,
          value: "150000000",
          creation_id: "1001",
          unlock_height: 0,
          reserved: false,
        },
        {
          slot_index: 11,
          value: "100000000",
          creation_id: "1002",
          unlock_height: 0,
          reserved: false,
        },
      ],
    ],
  ]);

  function allocateNativeSlot(): number {
    const slot = nextNativeSlotIndex;
    nextNativeSlotIndex += 1;
    return slot;
  }

  function allocateNativeSequence(): number {
    const seq = nextNativeSequence;
    nextNativeSequence += 1;
    return seq;
  }

  function collectUsedSlotIndices(): Set<number> {
    const used = new Set<number>();
    for (const slots of slotsByOwner.values()) {
      for (const s of slots) used.add(s.slot_index);
    }
    for (const items of holdingsByOwner.values()) {
      for (const item of items) {
        if (item.slot_index !== undefined) used.add(item.slot_index);
      }
    }
    for (const lst of listings.values()) {
      if (lst.slot_index !== undefined) used.add(lst.slot_index);
    }
    return used;
  }

  function listingKey(collectionId: string, serial: string): string {
    return `${collectionId}:${serial}`;
  }

  function addHolding(item: StubNftItemRecord): void {
    const normalized: StubNftItemRecord = {
      ...item,
      slot_index: item.slot_index ?? allocateNativeSlot(),
      sequence: item.sequence ?? allocateNativeSequence(),
      unlock_height: item.unlock_height ?? 0,
    };
    const existing = holdingsByOwner.get(normalized.owner) ?? [];
    const filtered = existing.filter(
      (h) => !(h.collection_id === normalized.collection_id && h.serial === normalized.serial),
    );
    filtered.push(normalized);
    holdingsByOwner.set(normalized.owner, filtered);
  }

  function removeHolding(owner: string, collectionId: string, serial: string): StubNftItemRecord | null {
    const existing = holdingsByOwner.get(owner);
    if (!existing) return null;
    const idx = existing.findIndex(
      (h) => h.collection_id === collectionId && h.serial === serial,
    );
    if (idx === -1) return null;
    const [removed] = existing.splice(idx, 1);
    return removed ?? null;
  }

  function verifyReceiptReal(receiptHex: string): StubReceiptVerifyResponse {
    const clean = receiptHex.trim().replace(/^0x/i, "").toLowerCase();
    // Try every confirmed tx across all stub blocks against the real Poseidon2b/bincode verifier.
    for (const tx of confirmedTxs) {
      const block = blocksByHeight.get(tx.height);
      if (!block) continue;
      const result = runChainHelper<{
        valid: boolean;
        error: string | null;
        txid: string | null;
        height: number | null;
        tx_index: number | null;
        tx_count: number | null;
        fee_micronoid: string | null;
        confirmed_unix: number | null;
      }>("verify-receipt", {
        receipt_hex: clean,
        expected_height: block.height,
        expected_tx_root: block.txRoot,
        expected_txid: tx.txid,
      });
      if (result.valid && result.txid) {
        verifiedReceiptToMeta.set(clean, [...tx.metadataHashes]);
        const feeNum = Number(result.fee_micronoid ?? tx.feeMicronoid);
        const owner = tx.authority ?? tx.nativeSummary?.authority ?? fixture.expected_address;
        const outputAmount = tx.nativeSummary?.noid_outputs?.[0]?.amount_micronoid;
        const outputAmountNum = outputAmount ? Number(outputAmount) : 0;
        const outputOwner = tx.nativeSummary?.noid_outputs?.[0]?.owner ?? owner;
        return {
          merkle_valid: true,
          canonical: true,
          confirmed: true,
          error: null,
          authenticated_summary: {
            txid: result.txid,
            claimed_height: result.height ?? block.height,
            confirmed_unix: result.confirmed_unix ?? block.timestamp,
            tx_index: result.tx_index ?? tx.txIndex,
            tx_count: result.tx_count ?? block.txHashes.length,
            fee_micronoid: Number.isSafeInteger(feeNum) && feeNum >= 0 ? feeNum : 0,
            inputs: [{ slot_index: 0, owner }],
            outputs:
              outputAmountNum > 0 && Number.isSafeInteger(outputAmountNum)
                ? [{ slot_index: 1, amount_micronoid: outputAmountNum, owner: outputOwner }]
                : [],
            ...(tx.nativeSummary ? { native: structuredClone(tx.nativeSummary) } : {}),
          },
        };
      }
    }

    return {
      merkle_valid: false,
      canonical: false,
      confirmed: false,
      error: "Receipt failed real NAR1 / Poseidon2b Merkle verification against stub chain",
    };
  }

  const server = http.createServer(async (req, res) => {
    if (req.method !== "POST") {
      sendJson(res, 405, {
        jsonrpc: "2.0",
        error: { code: -32600, message: "POST only" },
        id: null,
      });
      return;
    }

    const authHeader = req.headers.authorization;
    if (authHeader !== `Bearer ${options.apiKey}`) {
      sendJson(res, 401, {
        jsonrpc: "2.0",
        error: { code: -32091, message: "Unauthorized stub API key" },
        id: null,
      });
      return;
    }

    const rawBody = await readBody(req);
    if (rawBody === null) {
      sendJson(res, 413, {
        jsonrpc: "2.0",
        error: { code: -32095, message: "Payload too large" },
        id: null,
      });
      return;
    }

    let parsed: { id?: string | number | null; method?: string; params?: unknown };
    try {
      parsed = JSON.parse(rawBody) as {
        id?: string | number | null;
        method?: string;
        params?: unknown;
      };
    } catch {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        error: { code: -32700, message: "Parse error" },
        id: null,
      });
      return;
    }

    const id = parsed.id ?? null;
    const method = typeof parsed.method === "string" ? parsed.method : null;
    const params = Array.isArray(parsed.params) ? parsed.params : [];
    requests.push({ method, params, rawBody, authHeader });

    try {
      switch (method) {
        case "paranoid_getChainInfo":
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: {
              height: tipBlock.height,
              best_hash: tipBlock.hash,
              difficulty_target: STUB_DIFFICULTY_TARGET,
              active_slot_count: 1024,
              log_slots: 10,
              circulating_supply_micronoid: "250000000000000",
            },
          });
          return;

        case "paranoid_getPeerCount":
          sendJson(res, 200, { jsonrpc: "2.0", id, result: 6 });
          return;

        case "paranoid_getNativeProtocol":
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: {
              tip_height: tipBlock.height,
              activation_height: 279_370,
              active_at_next_block: true,
              runtime_available: true,
              initial_creator_purchase: true,
              nft_batch_limit: 128,
              token_decimals: 6,
              minimum_launch_whole_tokens: "1",
              maximum_launch_whole_tokens: "1000000000",
              minimum_backing_micronoid_per_whole_token: "1000",
              pages: 2,
              headers: 1,
              actions: 8,
              markets: 1,
              trade_policies: 4,
              trade_funding_inputs: 4,
            },
          });
          return;

        case "paranoid_prepareNativeIntent": {
          const [ownerRaw, requestRaw] = params;
          if (typeof ownerRaw !== "string" || !OWNER_RE.test(ownerRaw)) {
            throw { code: -32000, message: "Invalid owner address" };
          }
          const validated = validatePrepareRequest(requestRaw);

          // Inject a realistic HTTP 200 -32041 TipChanged error on the first mint_nfts prepare.
          if (validated.action === "mint_nfts" && !injectedTipChangedOnMint) {
            injectedTipChangedOnMint = true;
            tipChangedInjections += 1;
            sendJson(res, 200, {
              jsonrpc: "2.0",
              id,
              error: {
                code: -32041,
                message: "native planning State changed; prepare the operation again",
                data: {
                  height: tipBlock.height,
                  block_hash: tipBlock.hash,
                },
              },
            });
            return;
          }

          lastPreparedAction = validated.action;
          lastPreparedCollectionId =
            validated.action === "create_collection"
              ? fixtureCollectionId
              : validated.collectionId;
          lastPreparedMetadataHashes = [...validated.metadataHashes];
          lastPreparedOwner = ownerRaw;
          lastPreparedMaxItems = validated.maximumItems ?? null;
          lastPreparedSerial = validated.serial ?? null;
          lastPreparedAskMicronoid = validated.askMicronoid ?? null;
          lastPreparedExpiryHeight = validated.expiryHeight ?? null;
          lastPreparedRecipient = validated.recipient ?? null;

          prepareNonce += 1;
          const bumpedPlan = structuredClone(realNativePlan) as unknown as Record<string, unknown> & {
            parent_header_hex: string;
            owner: string;
            chain_id: string;
            epoch_anchor: string;
            unsigned_intent_hex: string;
            intent_id: string;
            plan_id: string;
            review: { request: unknown; [key: string]: unknown };
          };
          const bumped = runChainHelper<{
            unsigned_intent_hex: string;
            intent_id: string;
            plan_id: string;
          }>("bump-plan", {
            parent_header_hex: bumpedPlan.parent_header_hex,
            owner: bumpedPlan.owner,
            chain_id: bumpedPlan.chain_id,
            epoch_anchor: bumpedPlan.epoch_anchor,
            request_json: JSON.stringify(bumpedPlan.review.request),
            unsigned_intent_hex: bumpedPlan.unsigned_intent_hex,
            nonce: prepareNonce,
          });
          bumpedPlan.unsigned_intent_hex = bumped.unsigned_intent_hex;
          bumpedPlan.intent_id = bumped.intent_id;
          bumpedPlan.plan_id = bumped.plan_id;

          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: bumpedPlan,
          });
          return;
        }

        case "paranoid_submitTxIntent": {
          const hex = params[0];
          if (typeof hex !== "string" || hex.trim().length === 0) {
            throw { code: -32000, message: "Invalid tx intent hex" };
          }
          const cleanHex = hex.trim().replace(/^0x/i, "").toLowerCase();
          const isPagedSpend = cleanHex.startsWith(PAGED_SPEND_PREFIX);
          const isNativeIntent = cleanHex.startsWith(NOIDNT21_PREFIX);
          if (!isPagedSpend && !isNativeIntent) {
            throw { code: -32000, message: "Invalid NOIDNT21 or 0xA3 PagedSpend intent hex" };
          }
          const decoded = Buffer.from(cleanHex, "hex");
          if (decoded.byteLength < 10_000) {
            throw {
              code: -32000,
              message: `Expected real ZK-authorized intent (>= 10 KiB), got ${decoded.byteLength} bytes`,
            };
          }

          if (isPagedSpend) {
            const pagedInfo = runChainHelper<{
              logical_txid: string;
              fee_micronoid: string;
              input_owner: string;
              inputs: Array<{ slot_index: number; amount: string; creation_id: string }>;
              outputs: Array<{ slot_index: number; amount: string; owner: string }>;
            }>("paged-txid", { intent_hex: cleanHex });

            const ownerSlots = [...(slotsByOwner.get(pagedInfo.input_owner) ?? [])];
            for (const inp of pagedInfo.inputs) {
              const idx = ownerSlots.findIndex(
                (s) => s.slot_index === inp.slot_index && s.creation_id === inp.creation_id,
              );
              if (idx === -1) {
                throw {
                  code: -32000,
                  message: `Input slot ${inp.slot_index} (creation_id=${inp.creation_id}) not found for ${pagedInfo.input_owner}`,
                };
              }
              if (ownerSlots[idx]!.value !== inp.amount) {
                throw {
                  code: -32000,
                  message: `Input slot ${inp.slot_index} amount mismatch: expected ${ownerSlots[idx]!.value}, got ${inp.amount}`,
                };
              }
              ownerSlots.splice(idx, 1);
            }
            slotsByOwner.set(pagedInfo.input_owner, ownerSlots);

            for (const out of pagedInfo.outputs) {
              const recipientSlots = [...(slotsByOwner.get(out.owner) ?? [])];
              recipientSlots.push({
                slot_index: out.slot_index,
                value: out.amount,
                creation_id: (nextCoinCreationId++).toString(),
                unlock_height: 0,
                reserved: false,
              });
              slotsByOwner.set(out.owner, recipientSlots);
            }

            const mined = runChainHelper<{
              parent_hash: string;
              block_hash: string;
              height: number;
              parent_height: number;
              header_hex: string;
              tx_root: string;
              timestamp: number;
            }>("build-block", {
              parent_header_hex: tipBlock.headerHex,
              tx_hashes: [pagedInfo.logical_txid],
            });

            const newBlock: ChainBlock = {
              hash: mined.block_hash,
              prevHash: mined.parent_hash,
              txRoot: mined.tx_root,
              height: mined.height,
              timestamp: mined.timestamp,
              headerHex: mined.header_hex,
              txHashes: [pagedInfo.logical_txid],
            };
            blocksByHash.set(newBlock.hash, newBlock);
            blocksByHeight.set(newBlock.height, newBlock);
            tipBlock = newBlock;

            const confirmedRecord: ConfirmedStubTx = {
              txid: pagedInfo.logical_txid,
              height: newBlock.height,
              blockHash: newBlock.hash,
              txIndex: 0,
              feeMicronoid: pagedInfo.fee_micronoid,
              action: "paged_spend",
              collectionId: null,
              metadataHashes: [],
              authority: pagedInfo.input_owner,
            };
            txMap.set(pagedInfo.logical_txid, confirmedRecord);
            confirmedTxs.push(confirmedRecord);
            submittedIntents.push({
              txid: pagedInfo.logical_txid,
              byteLength: decoded.byteLength,
              action: "paged_spend",
              collectionId: null,
              metadataHashes: [],
              height: newBlock.height,
              blockHash: newBlock.hash,
            });

            sendJson(res, 200, { jsonrpc: "2.0", id, result: pagedInfo.logical_txid });
            return;
          }

          // Compute exact Poseidon2b logical_txid from the real NOIDNT21 intent!
          const txInfo = runChainHelper<{
            logical_txid: string;
            fee_micronoid: string;
          }>("logical-txid", { intent_hex: cleanHex });

          // Mine a new immutable linked child block with genuine Poseidon2b tx_root & block_id!
          const mined = runChainHelper<{
            parent_hash: string;
            block_hash: string;
            height: number;
            parent_height: number;
            header_hex: string;
            tx_root: string;
            timestamp: number;
          }>("build-block", {
            parent_header_hex: tipBlock.headerHex,
            tx_hashes: [txInfo.logical_txid],
          });

          const newBlock: ChainBlock = {
            hash: mined.block_hash,
            prevHash: mined.parent_hash,
            txRoot: mined.tx_root,
            height: mined.height,
            timestamp: mined.timestamp,
            headerHex: mined.header_hex,
            txHashes: [txInfo.logical_txid],
          };
          blocksByHash.set(newBlock.hash, newBlock);
          blocksByHeight.set(newBlock.height, newBlock);
          tipBlock = newBlock;

          // Update stateful catalog/listings/holdings AND construct exact upstream
          // authenticated_summary.native before mutating listing/holding maps.
          let nativeSummary: StubReceiptNativeInfo | undefined;
          const emptyNative = (operation: string, authority: string): StubReceiptNativeInfo => ({
            operation,
            authority,
            token_inputs: [],
            token_outputs: [],
            nft_inputs: [],
            nft_outputs: [],
            noid_inputs: [],
            noid_outputs: [],
            reserves: [],
            created: [],
          });

          if (lastPreparedAction === "create_collection" && lastPreparedCollectionId && lastPreparedOwner) {
            const maxItems = lastPreparedMaxItems ?? "0";
            const metaHash = lastPreparedMetadataHashes[0] ?? "0".repeat(64);
            collections.set(lastPreparedCollectionId, {
              type: "collection",
              collection_id: lastPreparedCollectionId,
              creator: lastPreparedOwner,
              maximum_items: maxItems,
              issued_items: "0",
              metadata_hash: metaHash,
            });
            nativeSummary = emptyNative("create_collection", lastPreparedOwner);
            nativeSummary.created.push({
              kind: "collection",
              id: lastPreparedCollectionId,
              metadata_hash: metaHash,
              supply_or_maximum: maxItems,
            });
          } else if (lastPreparedAction === "mint_nfts" && lastPreparedCollectionId && lastPreparedOwner) {
            const col = collections.get(lastPreparedCollectionId);
            const startSerial = col ? Number(col.issued_items) + 1 : 1;
            nativeSummary = emptyNative("mint_nft", lastPreparedOwner);
            lastPreparedMetadataHashes.forEach((metaHash, idx) => {
              const serialNum = startSerial + idx;
              addHolding({
                type: "nft",
                collection_id: lastPreparedCollectionId!,
                serial: String(serialNum),
                owner: lastPreparedOwner!,
                metadata_hash: metaHash,
              });
              nativeSummary!.nft_outputs.push({
                collection_id: lastPreparedCollectionId!,
                serial: serialNum,
                owner: lastPreparedOwner!,
                metadata_hash: metaHash,
                unlock_height: 0,
                listed: false,
                ask_micronoid: null,
                expiry_height: null,
              });
            });
            if (col) {
              col.issued_items = String(Number(col.issued_items) + lastPreparedMetadataHashes.length);
            }
          } else if (
            lastPreparedAction === "list_nft" &&
            lastPreparedCollectionId &&
            lastPreparedOwner &&
            lastPreparedSerial &&
            lastPreparedAskMicronoid &&
            lastPreparedExpiryHeight
          ) {
            const held = removeHolding(lastPreparedOwner, lastPreparedCollectionId, lastPreparedSerial);
            const metaHash = held?.metadata_hash ?? "0".repeat(64);
            const serialNum = Number(lastPreparedSerial);
            const askNum = Number(lastPreparedAskMicronoid);
            listings.set(listingKey(lastPreparedCollectionId, lastPreparedSerial), {
              type: "listing",
              collection_id: lastPreparedCollectionId,
              serial: lastPreparedSerial,
              seller: lastPreparedOwner,
              ask_micronoid: lastPreparedAskMicronoid,
              expiry_height: lastPreparedExpiryHeight,
              metadata_hash: metaHash,
              slot_index: allocateNativeSlot(),
              sequence: allocateNativeSequence(),
              source_sequence: held?.sequence ?? allocateNativeSequence(),
            });
            nativeSummary = emptyNative("list_nft", lastPreparedOwner);
            nativeSummary.nft_inputs.push({
              collection_id: lastPreparedCollectionId,
              serial: serialNum,
              owner: lastPreparedOwner,
              metadata_hash: metaHash,
              unlock_height: 0,
              listed: false,
              ask_micronoid: null,
              expiry_height: null,
            });
            nativeSummary.nft_outputs.push({
              collection_id: lastPreparedCollectionId,
              serial: serialNum,
              owner: lastPreparedOwner,
              metadata_hash: metaHash,
              unlock_height: 0,
              listed: true,
              ask_micronoid: askNum,
              expiry_height: lastPreparedExpiryHeight,
            });
          } else if (
            lastPreparedAction === "buy_nft" &&
            lastPreparedCollectionId &&
            lastPreparedOwner &&
            lastPreparedSerial
          ) {
            const key = listingKey(lastPreparedCollectionId, lastPreparedSerial);
            const listing = listings.get(key);
            if (listing) {
              listings.delete(key);
              addHolding({
                type: "nft",
                collection_id: lastPreparedCollectionId,
                serial: lastPreparedSerial,
                owner: lastPreparedOwner,
                metadata_hash: listing.metadata_hash,
              });
              const serialNum = Number(lastPreparedSerial);
              const askBig = BigInt(listing.ask_micronoid);
              const askNum = Number(askBig);
              nativeSummary = emptyNative("buy_nft", lastPreparedOwner);
              nativeSummary.nft_inputs.push({
                collection_id: lastPreparedCollectionId,
                serial: serialNum,
                owner: listing.seller,
                metadata_hash: listing.metadata_hash,
                unlock_height: 0,
                listed: true,
                ask_micronoid: askNum,
                expiry_height: listing.expiry_height,
              });
              nativeSummary.nft_outputs.push({
                collection_id: lastPreparedCollectionId,
                serial: serialNum,
                owner: lastPreparedOwner,
                metadata_hash: listing.metadata_hash,
                unlock_height: 0,
                listed: false,
                ask_micronoid: null,
                expiry_height: null,
              });
              nativeSummary.noid_outputs.push({
                owner: listing.seller,
                amount_micronoid: (askBig + NFT_FEE_CREDIT_MICRONOID).toString(),
              });
            }
          } else if (
            lastPreparedAction === "cancel_listing" &&
            lastPreparedCollectionId &&
            lastPreparedOwner &&
            lastPreparedSerial
          ) {
            const key = listingKey(lastPreparedCollectionId, lastPreparedSerial);
            const listing = listings.get(key);
            if (listing) {
              listings.delete(key);
              addHolding({
                type: "nft",
                collection_id: lastPreparedCollectionId,
                serial: lastPreparedSerial,
                owner: listing.seller,
                metadata_hash: listing.metadata_hash,
              });
              const serialNum = Number(lastPreparedSerial);
              const askNum = Number(listing.ask_micronoid);
              nativeSummary = emptyNative("cancel_listing", lastPreparedOwner);
              nativeSummary.nft_inputs.push({
                collection_id: lastPreparedCollectionId,
                serial: serialNum,
                owner: listing.seller,
                metadata_hash: listing.metadata_hash,
                unlock_height: 0,
                listed: true,
                ask_micronoid: askNum,
                expiry_height: listing.expiry_height,
              });
              nativeSummary.nft_outputs.push({
                collection_id: lastPreparedCollectionId,
                serial: serialNum,
                owner: listing.seller,
                metadata_hash: listing.metadata_hash,
                unlock_height: 0,
                listed: false,
                ask_micronoid: null,
                expiry_height: null,
              });
            }
          } else if (
            lastPreparedAction === "transfer_nft" &&
            lastPreparedCollectionId &&
            lastPreparedOwner &&
            lastPreparedSerial &&
            lastPreparedRecipient
          ) {
            const held = removeHolding(lastPreparedOwner, lastPreparedCollectionId, lastPreparedSerial);
            const metaHash = held?.metadata_hash ?? "0".repeat(64);
            const serialNum = Number(lastPreparedSerial);
            addHolding({
              type: "nft",
              collection_id: lastPreparedCollectionId,
              serial: lastPreparedSerial,
              owner: lastPreparedRecipient,
              metadata_hash: metaHash,
            });
            nativeSummary = emptyNative("transfer_nft", lastPreparedOwner);
            nativeSummary.nft_inputs.push({
              collection_id: lastPreparedCollectionId,
              serial: serialNum,
              owner: lastPreparedOwner,
              metadata_hash: metaHash,
              unlock_height: 0,
              listed: false,
              ask_micronoid: null,
              expiry_height: null,
            });
            nativeSummary.nft_outputs.push({
              collection_id: lastPreparedCollectionId,
              serial: serialNum,
              owner: lastPreparedRecipient,
              metadata_hash: metaHash,
              unlock_height: 0,
              listed: false,
              ask_micronoid: null,
              expiry_height: null,
            });
          }

          const confirmedRecord: ConfirmedStubTx = {
            txid: txInfo.logical_txid,
            height: newBlock.height,
            blockHash: newBlock.hash,
            txIndex: 0,
            feeMicronoid: txInfo.fee_micronoid,
            action: lastPreparedAction,
            collectionId: lastPreparedCollectionId,
            metadataHashes: [...lastPreparedMetadataHashes],
            authority: lastPreparedOwner,
            ...(nativeSummary ? { nativeSummary } : {}),
          };
          txMap.set(txInfo.logical_txid, confirmedRecord);
          confirmedTxs.push(confirmedRecord);
          submittedIntents.push({
            txid: txInfo.logical_txid,
            byteLength: decoded.byteLength,
            action: lastPreparedAction,
            collectionId: lastPreparedCollectionId,
            metadataHashes: [...lastPreparedMetadataHashes],
            height: newBlock.height,
            blockHash: newBlock.hash,
          });

          sendJson(res, 200, { jsonrpc: "2.0", id, result: txInfo.logical_txid });
          return;
        }

        case "paranoid_getTx": {
          const txid = params[0];
          const record = typeof txid === "string" ? txMap.get(txid) : undefined;
          if (!record) {
            sendJson(res, 200, { jsonrpc: "2.0", id, result: null });
            return;
          }
          // Deliberately NO receipt_hex so Chromium MUST run the full client-side
          // getHeaderByHash -> parent header -> getBlockDetails -> buildReceipt -> verifyReceipt flow!
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: {
              txid: record.txid,
              tx_hash: record.txid,
              confirmed: true,
              confirmations: Math.max(1, tipBlock.height - record.height + 1),
              height: record.height,
              block_height: record.height,
              block_hash: record.blockHash,
              tx_position: record.txIndex,
              state_root: STUB_STATE_ROOT,
              ...(record.collectionId ? { collection_id: record.collectionId } : {}),
            },
          });
          return;
        }

        case "paranoid_getHeaderByHash": {
          const hash = typeof params[0] === "string" ? params[0].toLowerCase() : "";
          const block = blocksByHash.get(hash);
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: block ? block.headerHex : null,
          });
          return;
        }

        case "paranoid_getHeaderByHeight": {
          const reqHeight = Number(params[0]);
          const block = blocksByHeight.get(reqHeight);
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: block ? block.headerHex : null,
          });
          return;
        }

        case "paranoid_getBlockDetails": {
          const reqHeight = Number(params[0]);
          const block = blocksByHeight.get(reqHeight);
          if (!block) {
            sendJson(res, 200, { jsonrpc: "2.0", id, result: null });
            return;
          }
          const transactions = block.txHashes.map((txHash, position) => {
            const tx = txMap.get(txHash);
            return {
              position,
              tx_position: position,
              txid: txHash,
              tx_hash: txHash,
              fee_micronoid: tx?.feeMicronoid ?? "1000000",
              input_sum_micronoid: "10000000",
              output_sum_micronoid: "9000000",
              input_count: 1,
              output_count: 2,
            };
          });
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: {
              hash: block.hash,
              height: block.height,
              prev_hash: block.prevHash,
              timestamp: block.timestamp,
              total_fees_micronoid: String(transactions.length * 1_000_000),
              input_sum_micronoid: String(transactions.length * 10_000_000),
              output_sum_micronoid: String(transactions.length * 9_000_000),
              header: {
                hash: block.hash,
                prev_hash: block.prevHash,
                height: block.height,
                tx_root: block.txRoot,
                timestamp: block.timestamp,
                header_hex: block.headerHex,
              },
              retained: {
                height: block.height,
                hash: block.hash,
                prev_hash: block.prevHash,
                tx_hashes: block.txHashes,
                transactions,
              },
              transactions,
            },
          });
          return;
        }

        case "paranoid_verifyReceipt": {
          const receiptHex = typeof params[0] === "string" ? params[0] : "";
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: verifyReceiptReal(receiptHex),
          });
          return;
        }

        case "paranoid_getMempoolEntry":
          sendJson(res, 200, { jsonrpc: "2.0", id, result: null });
          return;

        case "paranoid_getSlotsByOwner": {
          const ownerRaw = typeof params[0] === "string" ? params[0].trim().toLowerCase() : "";
          const slots = (slotsByOwner.get(ownerRaw) ?? [])
            .map((s) => ({
              slot_index: s.slot_index,
              value: s.value,
              creation_id: s.creation_id,
              unlock_height: s.unlock_height,
              reserved: s.reserved,
            }))
            .sort((a, b) => a.slot_index - b.slot_index);
          sendJson(res, 200, { jsonrpc: "2.0", id, result: slots });
          return;
        }

        case "paranoid_getSlotHints": {
          const countRaw = params[0] !== undefined ? Number(params[0]) : 16;
          if (!Number.isInteger(countRaw) || countRaw < 1 || countRaw > 512) {
            throw { code: -32602, message: "Invalid slot hint count (expected 1..=512)" };
          }
          const used = collectUsedSlotIndices();
          const hints: number[] = [];
          let candidate = nextSlotHintBase;
          while (hints.length < countRaw) {
            if (!used.has(candidate)) {
              hints.push(candidate);
            }
            candidate += 1;
          }
          nextSlotHintBase = candidate;
          sendJson(res, 200, { jsonrpc: "2.0", id, result: hints });
          return;
        }

        case "paranoid_getEpochAnchor":
          sendJson(res, 200, { jsonrpc: "2.0", id, result: tipBlock.hash });
          return;

        case "paranoid_estimateFeeDetailed": {
          const nInputs = Number(params[0]);
          const nOutputs = Number(params[1]);
          if (
            !Number.isInteger(nInputs) ||
            nInputs < 0 ||
            !Number.isInteger(nOutputs) ||
            nOutputs < 0
          ) {
            throw { code: -32602, message: "Expected non-negative integer [n_inputs, n_outputs]" };
          }
          const netNewSlots = BigInt(Math.max(0, nOutputs - nInputs));
          const baseFee = FEE_BASE_MICRONOID;
          const inputFee = FEE_INPUT_MICRONOID * BigInt(nInputs);
          const outputFee = FEE_OUTPUT_MICRONOID * BigInt(nOutputs);
          const growthFee = FEE_GROWTH_PRICE_MICRONOID * netNewSlots;
          const consensusMin = baseFee + inputFee + outputFee + growthFee;
          const relayFloor = consensusMin;
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: {
              fee_micronoid: consensusMin.toString(),
              consensus_minimum_micronoid: consensusMin.toString(),
              relay_floor_micronoid: relayFloor.toString(),
              net_new_slots: netNewSlots.toString(),
              active_slot_count: "1024",
              growth_price_micronoid: FEE_GROWTH_PRICE_MICRONOID.toString(),
              breakdown: {
                base_fee_micronoid: baseFee.toString(),
                input_fee_micronoid: inputFee.toString(),
                output_fee_micronoid: outputFee.toString(),
                growth_fee_micronoid: growthFee.toString(),
                consensus_minimum_micronoid: consensusMin.toString(),
                relay_floor_micronoid: relayFloor.toString(),
              },
            },
          });
          return;
        }

        case "paranoid_validateAddress": {
          const rawAddr = typeof params[0] === "string" ? params[0] : "";
          const checked = validateBech32mAddress(rawAddr);
          if (!checked.valid) {
            sendJson(res, 200, {
              jsonrpc: "2.0",
              id,
              result: {
                valid: false,
                error: checked.error,
              },
            });
            return;
          }
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: {
              valid: true,
              address: checked.address,
              hrp: checked.hrp,
              payload_hex: checked.payloadHex,
            },
          });
          return;
        }

        case "paranoid_getContractProtocol":
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: {
              next_block_time_seconds: 10,
              tip_height: tipBlock.height,
            },
          });
          return;

        case "paranoid_getNativeCatalog": {
          const [kind, cursorRaw, limitRaw] = params;
          if (kind !== "collections" && kind !== "nft_listings" && kind !== "markets") {
            throw { code: -32602, message: `Invalid catalog kind: ${String(kind)}` };
          }
          const limitNum = Number(limitRaw);
          if (!Number.isInteger(limitNum) || limitNum < 1 || limitNum > 64) {
            throw { code: -32000, message: "native catalogue page limit must be 1..=64" };
          }

          let afterKey = "";
          if (cursorRaw !== null && cursorRaw !== undefined) {
            if (typeof cursorRaw !== "object" || Array.isArray(cursorRaw)) {
              throw { code: -32602, message: "native catalogue cursor must be an object or null" };
            }
            const cur = cursorRaw as Record<string, unknown>;
            if (
              cur.kind !== kind ||
              typeof cur.after_key !== "string" ||
              typeof cur.block_hash !== "string" ||
              typeof cur.height !== "number"
            ) {
              throw { code: -32000, message: "native catalogue cursor binding" };
            }
            afterKey = cur.after_key.toLowerCase();
          }

          const entries =
            kind === "collections"
              ? [...collections.values()]
                  .map((col) => ({
                    key: makeCollectionCatalogKeyHex(col.collection_id),
                    item: {
                      key: makeCollectionCatalogKeyHex(col.collection_id),
                      primary: {
                        root: makeRootHex(`col:${col.collection_id}`),
                        kind: KIND_NFT_COLLECTION,
                        opening_hex: encodeNoidas21CollectionHex(col),
                        dependency_hex: null,
                        slot_index: 0,
                        creation_id: "1",
                        amount_micronoid: "0",
                        unlock_height: 0,
                        reserved: false,
                      },
                      related: [],
                    },
                  }))
                  .sort((a, b) => a.key.localeCompare(b.key))
              : kind === "nft_listings"
                ? [...listings.values()]
                    .map((lst) => {
                      const keyHex = makeListingCatalogKeyHex(lst.collection_id, lst.serial);
                      return {
                        key: keyHex,
                        item: {
                          key: keyHex,
                          primary: {
                            root: makeRootHex(`lst:${lst.collection_id}:${lst.serial}`),
                            kind: KIND_NFT_LISTING,
                            opening_hex: encodeNoidas21ListingStateHex(lst, tipBlock.height),
                            dependency_hex: encodeNoidas21ListingDefinitionHex(lst),
                            slot_index: 0,
                            creation_id: "1",
                            amount_micronoid: "100000",
                            unlock_height: 0,
                            reserved: false,
                          },
                          related: [],
                        },
                      };
                    })
                    .sort((a, b) => a.key.localeCompare(b.key))
                : [];

          const filtered = afterKey ? entries.filter((e) => e.key > afterKey) : entries;
          const page = filtered.slice(0, limitNum);
          const hasMore = filtered.length > limitNum;
          const next =
            hasMore && page.length > 0
              ? {
                  kind,
                  height: tipBlock.height,
                  block_hash: tipBlock.hash,
                  after_key: page[page.length - 1]!.key,
                }
              : null;

          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: {
              kind,
              height: tipBlock.height,
              block_hash: tipBlock.hash,
              state_root: STUB_STATE_ROOT,
              scanned: page.length,
              items: page.map((e) => e.item),
              next,
            },
          });
          return;
        }

        case "paranoid_getNativeHoldings": {
          const [ownerRaw, cursorRaw, limitRaw] = params;
          const owner = typeof ownerRaw === "string" ? ownerRaw.trim().toLowerCase() : "";
          const limitNum = limitRaw !== undefined ? Number(limitRaw) : 128;
          if (!Number.isInteger(limitNum) || limitNum < 1 || limitNum > 128) {
            throw { code: -32000, message: "native holdings page limit must be 1..=128" };
          }
          let afterSlot = -1;
          if (cursorRaw !== null && cursorRaw !== undefined) {
            if (typeof cursorRaw !== "object" || Array.isArray(cursorRaw)) {
              throw { code: -32602, message: "native holdings cursor must be an object or null" };
            }
            const cur = cursorRaw as Record<string, unknown>;
            if (
              cur.owner !== owner ||
              cur.height !== tipBlock.height ||
              cur.block_hash !== tipBlock.hash
            ) {
              throw { code: -32000, message: "native holdings cursor binding mismatch" };
            }
            if (typeof cur.after_slot === "number" && Number.isInteger(cur.after_slot)) {
              afterSlot = cur.after_slot;
            }
          }

          interface EncodedHolding {
            root: string;
            kind: number;
            opening_hex: string;
            dependency_hex: string | null;
            slot_index: number;
            creation_id: string;
            amount_micronoid: string;
            unlock_height: number;
            reserved: boolean;
          }

          const allEntries: EncodedHolding[] = [];
          const nftRecords = holdingsByOwner.get(owner) ?? [];
          for (const rec of nftRecords) {
            const slotIdx = rec.slot_index ?? allocateNativeSlot();
            const seq = rec.sequence ?? allocateNativeSequence();
            rec.slot_index = slotIdx;
            rec.sequence = seq;
            allEntries.push(
              runChainHelper<EncodedHolding>("native-nft-holding", {
                collection_id: rec.collection_id,
                serial: Number(rec.serial),
                owner: rec.owner,
                metadata_hash: rec.metadata_hash,
                slot_index: slotIdx,
                sequence: seq,
                unlock_height: rec.unlock_height ?? 0,
              }),
            );
          }

          for (const lst of listings.values()) {
            if (lst.seller.toLowerCase() !== owner) continue;
            const slotIdx = lst.slot_index ?? allocateNativeSlot();
            const seq = lst.sequence ?? allocateNativeSequence();
            const srcSeq = lst.source_sequence ?? allocateNativeSequence();
            lst.slot_index = slotIdx;
            lst.sequence = seq;
            lst.source_sequence = srcSeq;
            allEntries.push(
              runChainHelper<EncodedHolding>("native-listing-holding", {
                collection_id: lst.collection_id,
                serial: Number(lst.serial),
                seller: lst.seller,
                ask_micronoid: Number(lst.ask_micronoid),
                expiry_height: lst.expiry_height,
                metadata_hash: lst.metadata_hash,
                slot_index: slotIdx,
                sequence: seq,
                source_sequence: srcSeq,
              }),
            );
          }

          allEntries.sort((a, b) => a.slot_index - b.slot_index);
          const filtered = afterSlot >= 0 ? allEntries.filter((e) => e.slot_index > afterSlot) : allEntries;
          const page = filtered.slice(0, limitNum);
          const hasMore = filtered.length > limitNum;
          const next =
            hasMore && page.length > 0
              ? {
                  owner,
                  height: tipBlock.height,
                  block_hash: tipBlock.hash,
                  after_slot: page[page.length - 1]!.slot_index,
                }
              : null;

          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: {
              owner,
              height: tipBlock.height,
              block_hash: tipBlock.hash,
              state_root: STUB_STATE_ROOT,
              holdings: page,
              next,
            },
          });
          return;
        }

        default:
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Method not found: ${method}` },
          });
      }
    } catch (err) {
      const rpcErr = err as { code?: number; message?: string };
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id,
        error: {
          code: rpcErr.code ?? -32000,
          message: rpcErr.message ?? "RPC stub error",
        },
      });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}/`,
    port: addr.port,
    apiKey: options.apiKey,
    fixtureSecretHex: fixture.secret_hex,
    fixtureAddress: fixture.expected_address,
    fixtureCollectionId,
    requests,
    submittedIntents,
    get tipChangedInjections() {
      return tipChangedInjections;
    },
    get chainTipHeight() {
      return tipBlock.height;
    },
    verifyReceipt: verifyReceiptReal,
    getReceiptMetadataHashes: (receiptHex: string) => {
      const clean = receiptHex.trim().replace(/^0x/i, "").toLowerCase();
      let hashes = verifiedReceiptToMeta.get(clean);
      if (!hashes) {
        verifyReceiptReal(clean);
        hashes = verifiedReceiptToMeta.get(clean);
      }
      return hashes ?? null;
    },
    seedCollection: (record) => {
      collections.set(record.collection_id, { type: "collection", ...record });
    },
    seedListing: (record) => {
      listings.set(listingKey(record.collection_id, record.serial), {
        type: "listing",
        ...record,
        slot_index: record.slot_index ?? allocateNativeSlot(),
        sequence: record.sequence ?? allocateNativeSequence(),
        source_sequence: record.source_sequence ?? allocateNativeSequence(),
      });
    },
    seedHolding: (record) => {
      addHolding({ type: "nft", ...record });
    },
    seedSlots: (owner, slots) => {
      slotsByOwner.set(
        owner.trim().toLowerCase(),
        slots.map((s) => ({ ...s })),
      );
    },
    getSlots: (owner) =>
      (slotsByOwner.get(owner.trim().toLowerCase()) ?? []).map((s) => ({ ...s })),
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
