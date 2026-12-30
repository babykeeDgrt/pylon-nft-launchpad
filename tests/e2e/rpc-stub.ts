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
const HEX64_RE = /^[0-9a-f]{64}$/;
const OWNER_RE = /^o1[a-z0-9]{6,126}$/;
const DECIMAL_RE = /^(?:0|[1-9][0-9]*)$/;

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

export interface StubReceiptVerifyResponse {
  merkle_valid: boolean;
  canonical: boolean;
  confirmed: boolean;
  error: string | null;
  authenticated_summary?: {
    txid: string;
    tx_hash: string;
    claimed_height: number;
    height: number;
    block_hash: string;
    confirmed_unix: number;
    tx_index: number;
    tx_position: number;
    tx_count: number;
    fee_micronoid: string;
    inputs: unknown[];
    outputs: unknown[];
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

export interface StubListingRecord {
  type: "listing";
  collection_id: string;
  serial: string;
  seller: string;
  ask_micronoid: string;
  expiry_height: number;
  metadata_hash: string;
}

export interface StubNftItemRecord {
  type: "nft";
  collection_id: string;
  serial: string;
  owner: string;
  metadata_hash: string;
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
      return {
        action,
        collectionId: req.collection_id,
        metadataHashes: [],
        serial: req.serial,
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
  let injectedTipChangedOnMint = Boolean(options.skipTipChangedInjection);
  let tipChangedInjections = 0;

  const collections = new Map<string, StubCollectionRecord>();
  const listings = new Map<string, StubListingRecord>();
  const holdingsByOwner = new Map<string, StubNftItemRecord[]>();

  function listingKey(collectionId: string, serial: string): string {
    return `${collectionId}:${serial}`;
  }

  function addHolding(item: StubNftItemRecord): void {
    const existing = holdingsByOwner.get(item.owner) ?? [];
    const filtered = existing.filter(
      (h) => !(h.collection_id === item.collection_id && h.serial === item.serial),
    );
    filtered.push(item);
    holdingsByOwner.set(item.owner, filtered);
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
        return {
          merkle_valid: true,
          canonical: true,
          confirmed: true,
          error: null,
          authenticated_summary: {
            txid: result.txid,
            tx_hash: result.txid,
            claimed_height: result.height ?? block.height,
            height: result.height ?? block.height,
            block_hash: block.hash,
            confirmed_unix: result.confirmed_unix ?? block.timestamp,
            tx_index: result.tx_index ?? tx.txIndex,
            tx_position: result.tx_index ?? tx.txIndex,
            tx_count: result.tx_count ?? block.txHashes.length,
            fee_micronoid: result.fee_micronoid ?? tx.feeMicronoid,
            inputs: [],
            outputs: [],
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

          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: structuredClone(realNativePlan),
          });
          return;
        }

        case "paranoid_submitTxIntent": {
          const hex = params[0];
          if (typeof hex !== "string" || !hex.toLowerCase().startsWith(NOIDNT21_PREFIX)) {
            throw { code: -32000, message: "Invalid NOIDNT21 intent hex" };
          }
          const decoded = Buffer.from(hex, "hex");
          if (decoded.byteLength < 10_000) {
            throw {
              code: -32000,
              message: `Expected real ZK-authorized intent (>= 10 KiB), got ${decoded.byteLength} bytes`,
            };
          }

          // Compute exact Poseidon2b logical_txid from the real NOIDNT21 intent!
          const txInfo = runChainHelper<{
            logical_txid: string;
            fee_micronoid: string;
          }>("logical-txid", { intent_hex: hex });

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

          const confirmedRecord: ConfirmedStubTx = {
            txid: txInfo.logical_txid,
            height: newBlock.height,
            blockHash: newBlock.hash,
            txIndex: 0,
            feeMicronoid: txInfo.fee_micronoid,
            action: lastPreparedAction,
            collectionId: lastPreparedCollectionId,
            metadataHashes: [...lastPreparedMetadataHashes],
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

          // Update stateful catalog/listings/holdings so Drops sync reflects confirmed intents.
          if (lastPreparedAction === "create_collection" && lastPreparedCollectionId && lastPreparedOwner) {
            collections.set(lastPreparedCollectionId, {
              type: "collection",
              collection_id: lastPreparedCollectionId,
              creator: lastPreparedOwner,
              maximum_items: lastPreparedMaxItems ?? "0",
              issued_items: "0",
              metadata_hash: lastPreparedMetadataHashes[0] ?? "0".repeat(64),
            });
          } else if (lastPreparedAction === "mint_nfts" && lastPreparedCollectionId && lastPreparedOwner) {
            const col = collections.get(lastPreparedCollectionId);
            const startSerial = col ? Number(col.issued_items) + 1 : 1;
            lastPreparedMetadataHashes.forEach((metaHash, idx) => {
              addHolding({
                type: "nft",
                collection_id: lastPreparedCollectionId!,
                serial: String(startSerial + idx),
                owner: lastPreparedOwner!,
                metadata_hash: metaHash,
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
            listings.set(listingKey(lastPreparedCollectionId, lastPreparedSerial), {
              type: "listing",
              collection_id: lastPreparedCollectionId,
              serial: lastPreparedSerial,
              seller: lastPreparedOwner,
              ask_micronoid: lastPreparedAskMicronoid,
              expiry_height: lastPreparedExpiryHeight,
              metadata_hash: held?.metadata_hash ?? "0".repeat(64),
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
            }
          }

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

        case "paranoid_getSlotsByOwner":
          sendJson(res, 200, { jsonrpc: "2.0", id, result: [] });
          return;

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
          const limit = Math.max(1, Math.min(64, Number(limitRaw ?? 64) || 64));
          const offset =
            typeof cursorRaw === "string" && /^\d+$/.test(cursorRaw)
              ? Number.parseInt(cursorRaw, 10)
              : 0;
          const allItems =
            kind === "collections"
              ? [...collections.values()]
              : kind === "nft_listings"
                ? [...listings.values()]
                : [];
          const page = allItems.slice(offset, offset + limit);
          const next = offset + limit < allItems.length ? String(offset + limit) : null;
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: {
              height: tipBlock.height,
              block_hash: tipBlock.hash,
              state_root: STUB_STATE_ROOT,
              items: page,
              next,
            },
          });
          return;
        }

        case "paranoid_getNativeHoldings": {
          const owner = typeof params[0] === "string" ? params[0] : "";
          const items = holdingsByOwner.get(owner) ?? [];
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id,
            result: {
              height: tipBlock.height,
              block_hash: tipBlock.hash,
              state_root: STUB_STATE_ROOT,
              items,
              next: null,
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
      });
    },
    seedHolding: (record) => {
      addHolding({ type: "nft", ...record });
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
