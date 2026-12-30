/**
 * Canonical 323-byte `TxPage` (`Tx8x2`) wire encoder, largest-first coin selector,
 * RPC helpers, local proving (spend & master modes), and submission/polling flow.
 * Matches pinned `parano1d-sdk` `vendor/noid_tx/src/{paged_spend.rs,wire.rs,types.rs}`.
 */

import { MAX_U64 } from "@pylon-launchpad/shared";
import type { Operation, ProverClient } from "parano1d-prover-wasm";
import { callRpc } from "../api.js";
import { bytesToHexLower, hexToBytes } from "../launch/media.js";
import type { CallRpcFn } from "../launch/rpc.js";
import { validateAddressIndexInput, wipeBytes } from "../launch/wallet.js";
import { getProverClient } from "../prover.js";
import {
  decodeParanoidAddress,
  isValidParanoidAddress,
  normalizeParanoidAddress,
} from "./bech32m.js";

export const TX_BODY_WIRE_SIZE = 323;
export const TX_INPUTS_PER_PAGE = 8;
export const TX_OUTPUTS_PER_PAGE = 2;
export const TX_INPUT_WIRE_SIZE = 20; // slot_index(4) + amount(8) + creation_id(8)
export const TX_OUTPUT_WIRE_SIZE = 44; // slot_index(4) + amount(8) + owner(32)

export const PAGED_SPEND_START_BIT = 1 << 10;
export const PAGED_SPEND_END_BIT = 1 << 11;

/** Practical wallet input cap (63 pages × 8 inputs = 504). */
export const WALLET_MAX_INPUTS = 504;
export const MAX_PAGED_SPEND_OUTPUTS = 256;
export const MAX_PAGED_SPEND_PAGES = 128;

export const NATIVE_CREATION_TAG = 1n << 62n;
export const COINBASE_CREATION_BIT = 1n << 63n;

export const BASE_FEE_MICRONOID = 5_000n;
export const INPUT_FEE_MICRONOID = 100n;
export const OUTPUT_FEE_MICRONOID = 700n;

const MAX_U32 = 0xffff_ffff;
const HEX_64_RE = /^[0-9a-fA-F]{64}$/;

export interface WalletSlot {
  slot_index: number;
  amount_micronoid: string;
  creation_id: string;
  owner?: string;
  unlock_height?: number;
  reserved?: boolean;
  kind?: number;
}

export interface TxInputSpec {
  slot_index: number;
  amount_micronoid: bigint | string;
  creation_id: bigint | string;
}

export interface TxOutputSpec {
  slot_index: number;
  amount_micronoid: bigint | string;
  owner: string; // bech32m `o1…` address or 64-char raw hex
}

export interface BuildPagedSpendInput {
  epoch_anchor: string; // 64-char hex
  input_owner: string; // bech32m `o1…` address or 64-char raw hex
  fee_micronoid: bigint | string;
  inputs: TxInputSpec[];
  outputs: TxOutputSpec[];
}

export interface EncodedPagedSpend {
  pagesHex: string;
  pagesBytes: Uint8Array[];
  pageCount: number;
  totalBytes: number;
  inputCount: number;
  outputCount: number;
  feeMicronoid: string;
  inputSumMicronoid: string;
  outputSumMicronoid: string;
}

export interface DecodedTxPage {
  epochAnchorHex: string;
  feeMicronoid: bigint;
  inputOwnerBytes: Uint8Array;
  inputs: Array<{ slot_index: number; amount_micronoid: bigint; creation_id: bigint }>;
  outputs: Array<{ slot_index: number; amount_micronoid: bigint; ownerBytes: Uint8Array }>;
  validityBitmap: number;
  isCoinbase: boolean;
}

export interface FeeEstimate {
  feeMicronoid: string;
  consensusMinMicronoid: string;
  relayMinMicronoid: string;
  growthPriceMicronoid: string;
  inputCount: number;
  outputCount: number;
}

export interface AddressValidationResult {
  valid: boolean;
  address: string | null;
  error: string | null;
}

export interface SlotSelectionResult {
  selected: WalletSlot[];
  inputSumMicronoid: bigint;
  feeMicronoid: bigint;
  changeMicronoid: bigint;
  outputCount: number;
  feeEstimate: FeeEstimate;
}

export interface MaxSendableResult {
  maxSendableMicronoid: bigint;
  selected: WalletSlot[];
  inputSumMicronoid: bigint;
  feeMicronoid: bigint;
  feeEstimate: FeeEstimate;
}

export interface WalletAuthParams {
  mode: "spend" | "master";
  secret: Uint8Array;
  addressIndex: number;
  address: string;
}

export interface PreparedTransferReview {
  sender: string;
  recipient: string;
  amountMicronoid: string;
  feeMicronoid: string;
  changeMicronoid: string;
  netSpendMicronoid: string;
  inputCount: number;
  outputCount: number;
  pageCount: number;
  epochAnchor: string;
  inputs: TxInputSpec[];
  outputs: TxOutputSpec[];
  operation: Operation;
  txid: string;
}

export interface SubmitTransferResult {
  txid: string;
  authorizedIntentHex: string;
  provingMs: number;
  confirmed: boolean;
  height: number | null;
  blockHash: string | null;
  status: "confirmed" | "pending";
}

function defaultCallRpc<T = unknown>(method: string, params?: unknown[]): Promise<T> {
  return callRpc<T>(method, params);
}

function toBigIntU64(value: bigint | string, label: string): bigint {
  const n = typeof value === "bigint" ? value : BigInt(value.trim());
  if (n < 0n || n > MAX_U64) {
    throw new Error(`${label} must be a u64 value.`);
  }
  return n;
}

function parseAddressOrHex32(value: string, label: string): Uint8Array {
  const trimmed = value.trim();
  if (isValidParanoidAddress(trimmed)) {
    return decodeParanoidAddress(trimmed);
  }
  const cleanHex = trimmed.replace(/^0x/i, "");
  if (HEX_64_RE.test(cleanHex)) {
    return hexToBytes(cleanHex);
  }
  throw new Error(`${label} must be a valid o1… bech32m address.`);
}

function parseEpochAnchorHex(raw: string): Uint8Array {
  const clean = raw.trim().replace(/^0x/i, "");
  if (!HEX_64_RE.test(clean)) {
    throw new Error("Epoch anchor must be a 64-character hex string.");
  }
  return hexToBytes(clean);
}

/**
 * Consensus minimum fee formula:
 * `5000 + 100 * inputs + 700 * outputs + growth_price * max(0, outputs - inputs)` μNOID.
 */
export function estimateConsensusFeeMicronoid(
  inputCount: number,
  outputCount: number,
  growthPriceMicronoid: bigint = 0n,
): bigint {
  const nIn = Math.max(0, Math.floor(inputCount));
  const nOut = Math.max(0, Math.floor(outputCount));
  const growth = BigInt(Math.max(0, nOut - nIn));
  return (
    BASE_FEE_MICRONOID +
    INPUT_FEE_MICRONOID * BigInt(nIn) +
    OUTPUT_FEE_MICRONOID * BigInt(nOut) +
    growthPriceMicronoid * growth
  );
}

/**
 * Build a local fallback `FeeEstimate` using the exact consensus formula.
 */
export function makeLocalFeeEstimate(
  inputCount: number,
  outputCount: number,
  growthPriceMicronoid: bigint = 0n,
): FeeEstimate {
  const fee = estimateConsensusFeeMicronoid(inputCount, outputCount, growthPriceMicronoid);
  return {
    feeMicronoid: fee.toString(10),
    consensusMinMicronoid: fee.toString(10),
    relayMinMicronoid: fee.toString(10),
    growthPriceMicronoid: growthPriceMicronoid.toString(10),
    inputCount,
    outputCount,
  };
}

/**
 * Returns true if a slot is a spendable plain NOID UTXO (not reserved, not a
 * native asset/NFT/listing slot, positive amount, and unlocked at `tipHeight`).
 */
export function isSpendableCoinSlot(
  slot: WalletSlot,
  tipHeight: number | null = null,
): boolean {
  if (slot.reserved === true) return false;
  if (slot.kind !== undefined && slot.kind !== 0) return false;
  let amount: bigint;
  let creationId: bigint;
  try {
    amount = BigInt(slot.amount_micronoid.trim());
    creationId = BigInt(slot.creation_id.trim());
  } catch {
    return false;
  }
  if (amount <= 0n) return false;
  if ((creationId & NATIVE_CREATION_TAG) !== 0n) return false;
  if (
    tipHeight !== null &&
    Number.isFinite(tipHeight) &&
    slot.unlock_height !== undefined &&
    slot.unlock_height > tipHeight
  ) {
    return false;
  }
  return true;
}

/**
 * Encode one or more `TxPage` (`Tx8x2`) 323-byte wire pages with strict density,
 * slot uniqueness, non-overlap, continuation-fee-zero, and balance invariants.
 */
export function encodeTxPages(input: BuildPagedSpendInput): EncodedPagedSpend {
  const epochAnchor = parseEpochAnchorHex(input.epoch_anchor);
  const inputOwner = parseAddressOrHex32(input.input_owner, "Input owner");
  const fee = toBigIntU64(input.fee_micronoid, "Fee");

  if (input.inputs.length === 0) {
    throw new Error("Transaction requires at least 1 live input.");
  }
  if (input.inputs.length > WALLET_MAX_INPUTS) {
    throw new Error(
      `Too many inputs (${input.inputs.length}); wallet cap is ${WALLET_MAX_INPUTS}.`,
    );
  }
  if (input.outputs.length > MAX_PAGED_SPEND_OUTPUTS) {
    throw new Error(
      `Too many outputs (${input.outputs.length}); max is ${MAX_PAGED_SPEND_OUTPUTS}.`,
    );
  }

  const inputSlots = new Set<number>();
  const outputSlots = new Set<number>();
  const parsedInputs: Array<{ slot_index: number; amount: bigint; creation_id: bigint }> = [];
  const parsedOutputs: Array<{ slot_index: number; amount: bigint; owner: Uint8Array }> = [];

  let inputSum = 0n;
  for (const item of input.inputs) {
    if (!Number.isInteger(item.slot_index) || item.slot_index < 0 || item.slot_index > MAX_U32) {
      throw new Error(`Invalid input slot index: ${item.slot_index}`);
    }
    if (inputSlots.has(item.slot_index)) {
      throw new Error(`Duplicate input slot index: ${item.slot_index}`);
    }
    const amount = toBigIntU64(item.amount_micronoid, "Input amount");
    if (amount === 0n) {
      throw new Error(`Input slot ${item.slot_index} must have a positive amount.`);
    }
    const creationId = toBigIntU64(item.creation_id, "Input creation_id");
    inputSlots.add(item.slot_index);
    parsedInputs.push({ slot_index: item.slot_index, amount, creation_id: creationId });
    inputSum += amount;
  }

  let outputSum = 0n;
  for (const item of input.outputs) {
    if (!Number.isInteger(item.slot_index) || item.slot_index < 0 || item.slot_index > MAX_U32) {
      throw new Error(`Invalid output slot index: ${item.slot_index}`);
    }
    if (outputSlots.has(item.slot_index)) {
      throw new Error(`Duplicate output slot index: ${item.slot_index}`);
    }
    if (inputSlots.has(item.slot_index)) {
      throw new Error(`Input/output slot overlap at slot ${item.slot_index}.`);
    }
    const amount = toBigIntU64(item.amount_micronoid, "Output amount");
    if (amount === 0n) {
      throw new Error(`Output slot ${item.slot_index} must have a positive amount.`);
    }
    const owner = parseAddressOrHex32(item.owner, "Output owner");
    outputSlots.add(item.slot_index);
    parsedOutputs.push({ slot_index: item.slot_index, amount, owner });
    outputSum += amount;
  }

  if (inputSum !== outputSum + fee) {
    throw new Error(
      `Balance mismatch: inputs (${inputSum}) != outputs (${outputSum}) + fee (${fee}).`,
    );
  }

  const pageCount = Math.max(
    1,
    Math.ceil(parsedInputs.length / TX_INPUTS_PER_PAGE),
    Math.ceil(parsedOutputs.length / TX_OUTPUTS_PER_PAGE),
  );
  if (pageCount > MAX_PAGED_SPEND_PAGES) {
    throw new Error(`Transaction requires ${pageCount} pages (max ${MAX_PAGED_SPEND_PAGES}).`);
  }

  const pagesBytes: Uint8Array[] = [];
  const allBytes = new Uint8Array(pageCount * TX_BODY_WIRE_SIZE);

  for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
    const buf = new Uint8Array(TX_BODY_WIRE_SIZE);
    const view = new DataView(buf.buffer);

    // [0..32] epoch_anchor
    buf.set(epochAnchor, 0);
    // [32..40] fee u64 LE (page 0 only; 0 on continuation pages)
    view.setBigUint64(32, pageIndex === 0 ? fee : 0n, true);
    // [40..72] input_owner (32 bytes, shared across pages)
    buf.set(inputOwner, 40);

    let bitmap = 0;

    // [72..232] 8 × TxInput (20 bytes each) — packed densely from index 0 across pages
    for (let slot = 0; slot < TX_INPUTS_PER_PAGE; slot += 1) {
      const idx = pageIndex * TX_INPUTS_PER_PAGE + slot;
      if (idx < parsedInputs.length) {
        const inp = parsedInputs[idx]!;
        const off = 72 + slot * TX_INPUT_WIRE_SIZE;
        view.setUint32(off, inp.slot_index, true);
        view.setBigUint64(off + 4, inp.amount, true);
        view.setBigUint64(off + 12, inp.creation_id, true);
        bitmap |= 1 << slot;
      }
    }

    // [232..320] 2 × TxOutput (44 bytes each) — packed densely from index 0 across pages
    for (let slot = 0; slot < TX_OUTPUTS_PER_PAGE; slot += 1) {
      const idx = pageIndex * TX_OUTPUTS_PER_PAGE + slot;
      if (idx < parsedOutputs.length) {
        const out = parsedOutputs[idx]!;
        const off = 232 + slot * TX_OUTPUT_WIRE_SIZE;
        view.setUint32(off, out.slot_index, true);
        view.setBigUint64(off + 4, out.amount, true);
        buf.set(out.owner, off + 12);
        bitmap |= 1 << (TX_INPUTS_PER_PAGE + slot);
      }
    }

    if (pageIndex === 0) {
      bitmap |= PAGED_SPEND_START_BIT;
    }
    if (pageIndex === pageCount - 1) {
      bitmap |= PAGED_SPEND_END_BIT;
    }

    // [320..322] validity_bitmap u16 LE
    view.setUint16(320, bitmap, true);
    // [322] is_coinbase = 0
    buf[322] = 0;

    pagesBytes.push(buf);
    allBytes.set(buf, pageIndex * TX_BODY_WIRE_SIZE);
  }

  return {
    pagesHex: bytesToHexLower(allBytes),
    pagesBytes,
    pageCount,
    totalBytes: allBytes.byteLength,
    inputCount: parsedInputs.length,
    outputCount: parsedOutputs.length,
    feeMicronoid: fee.toString(10),
    inputSumMicronoid: inputSum.toString(10),
    outputSumMicronoid: outputSum.toString(10),
  };
}

/**
 * Decode a single 323-byte `TxPage` (`Tx8x2`) buffer for inspection/tests.
 */
export function decodeTxPage(bytes: Uint8Array): DecodedTxPage {
  if (bytes.byteLength !== TX_BODY_WIRE_SIZE) {
    throw new Error(`Expected ${TX_BODY_WIRE_SIZE}-byte TxPage, got ${bytes.byteLength}.`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const epochAnchorHex = bytesToHexLower(bytes.slice(0, 32));
  const feeMicronoid = view.getBigUint64(32, true);
  const inputOwnerBytes = bytes.slice(40, 72);
  const inputs: DecodedTxPage["inputs"] = [];
  for (let slot = 0; slot < TX_INPUTS_PER_PAGE; slot += 1) {
    const off = 72 + slot * TX_INPUT_WIRE_SIZE;
    inputs.push({
      slot_index: view.getUint32(off, true),
      amount_micronoid: view.getBigUint64(off + 4, true),
      creation_id: view.getBigUint64(off + 12, true),
    });
  }
  const outputs: DecodedTxPage["outputs"] = [];
  for (let slot = 0; slot < TX_OUTPUTS_PER_PAGE; slot += 1) {
    const off = 232 + slot * TX_OUTPUT_WIRE_SIZE;
    outputs.push({
      slot_index: view.getUint32(off, true),
      amount_micronoid: view.getBigUint64(off + 4, true),
      ownerBytes: bytes.slice(off + 12, off + 44),
    });
  }
  const validityBitmap = view.getUint16(320, true);
  const isCoinbase = bytes[322] !== 0;

  return {
    epochAnchorHex,
    feeMicronoid,
    inputOwnerBytes,
    inputs,
    outputs,
    validityBitmap,
    isCoinbase,
  };
}

/**
 * Largest-first coin selection with fee convergence for 1-output (exact) or 2-output (with change).
 */
export function selectSlotsLargestFirst(params: {
  slots: WalletSlot[];
  sendAmountMicronoid: bigint;
  estimateFee?: (nIn: number, nOut: number) => FeeEstimate;
  tipHeight?: number | null;
  maxInputs?: number;
}): SlotSelectionResult {
  const { sendAmountMicronoid, tipHeight = null, maxInputs = WALLET_MAX_INPUTS } = params;
  const estimateFee = params.estimateFee ?? ((nIn, nOut) => makeLocalFeeEstimate(nIn, nOut));

  if (sendAmountMicronoid <= 0n) {
    throw new Error("Send amount must be greater than 0 NOID.");
  }

  const spendable = params.slots
    .filter((s) => isSpendableCoinSlot(s, tipHeight))
    .sort((a, b) => {
      const diff = BigInt(b.amount_micronoid) - BigInt(a.amount_micronoid);
      if (diff > 0n) return 1;
      if (diff < 0n) return -1;
      return a.slot_index - b.slot_index;
    });

  if (spendable.length === 0) {
    throw new Error("No spendable NOID balance is available in this wallet.");
  }

  const limit = Math.min(WALLET_MAX_INPUTS, Math.max(1, maxInputs), spendable.length);
  const selected: WalletSlot[] = [];
  let sum = 0n;

  for (let i = 0; i < limit; i += 1) {
    const slot = spendable[i]!;
    selected.push(slot);
    sum += BigInt(slot.amount_micronoid);

    const nIn = selected.length;
    const est1 = estimateFee(nIn, 1);
    const fee1 = BigInt(est1.feeMicronoid);
    if (sum === sendAmountMicronoid + fee1) {
      return {
        selected,
        inputSumMicronoid: sum,
        feeMicronoid: fee1,
        changeMicronoid: 0n,
        outputCount: 1,
        feeEstimate: est1,
      };
    }

    const est2 = estimateFee(nIn, 2);
    const fee2 = BigInt(est2.feeMicronoid);
    if (sum > sendAmountMicronoid + fee2) {
      return {
        selected,
        inputSumMicronoid: sum,
        feeMicronoid: fee2,
        changeMicronoid: sum - sendAmountMicronoid - fee2,
        outputCount: 2,
        feeEstimate: est2,
      };
    }

    // Edge case: enough for 1 output + fee1, leftover is smaller than extra output fee.
    // Don't create dust; wait for more inputs if available or finalize on last slot only if exact.
  }

  if (spendable.length > limit) {
    throw new Error(
      `Insufficient balance within the ${limit}-input transaction limit.`,
    );
  }
  const finalEst = estimateFee(selected.length, 2);
  const finalFee = BigInt(finalEst.feeMicronoid);
  const needed = sendAmountMicronoid + finalFee;
  throw new Error(
    `Insufficient balance: have ${sum.toString(10)} μNOID, need ${needed.toString(10)} μNOID (including fee).`,
  );
}

/**
 * Compute the maximum sendable μNOID amount (1 output, 0 change) across all spendable slots
 * up to `maxInputs` (largest-first).
 */
export function computeMaxSendableMicronoid(params: {
  slots: WalletSlot[];
  estimateFee?: (nIn: number, nOut: number) => FeeEstimate;
  tipHeight?: number | null;
  maxInputs?: number;
}): MaxSendableResult {
  const { tipHeight = null, maxInputs = WALLET_MAX_INPUTS } = params;
  const estimateFee = params.estimateFee ?? ((nIn, nOut) => makeLocalFeeEstimate(nIn, nOut));

  const spendable = params.slots
    .filter((s) => isSpendableCoinSlot(s, tipHeight))
    .sort((a, b) => {
      const diff = BigInt(b.amount_micronoid) - BigInt(a.amount_micronoid);
      if (diff > 0n) return 1;
      if (diff < 0n) return -1;
      return a.slot_index - b.slot_index;
    });

  const limit = Math.min(WALLET_MAX_INPUTS, Math.max(1, maxInputs), spendable.length);
  const selected = spendable.slice(0, limit);
  if (selected.length === 0) {
    const emptyEst = estimateFee(1, 1);
    return {
      maxSendableMicronoid: 0n,
      selected: [],
      inputSumMicronoid: 0n,
      feeMicronoid: BigInt(emptyEst.feeMicronoid),
      feeEstimate: emptyEst,
    };
  }

  let inputSum = 0n;
  for (const s of selected) {
    inputSum += BigInt(s.amount_micronoid);
  }
  const est = estimateFee(selected.length, 1);
  const fee = BigInt(est.feeMicronoid);
  const maxSendable = inputSum > fee ? inputSum - fee : 0n;

  return {
    maxSendableMicronoid: maxSendable,
    selected,
    inputSumMicronoid: inputSum,
    feeMicronoid: fee,
    feeEstimate: est,
  };
}

export async function fetchEpochAnchor(
  callRpcFn: CallRpcFn = defaultCallRpc,
): Promise<string> {
  const raw = await callRpcFn<unknown>("paranoid_getEpochAnchor", []);
  if (typeof raw === "string") {
    const clean = raw.trim().replace(/^0x/i, "").toLowerCase();
    if (HEX_64_RE.test(clean)) return clean;
  }
  if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    const candidate = rec.epoch_anchor ?? rec.anchor ?? rec.hash;
    if (typeof candidate === "string") {
      const clean = candidate.trim().replace(/^0x/i, "").toLowerCase();
      if (HEX_64_RE.test(clean)) return clean;
    }
  }
  throw new Error("Invalid epoch anchor returned by node.");
}

export async function fetchSlotHints(
  count: number,
  callRpcFn: CallRpcFn = defaultCallRpc,
): Promise<number[]> {
  const safeCount = Math.max(1, Math.floor(count));
  const raw = await callRpcFn<unknown>("paranoid_getSlotHints", [safeCount]);
  const arr = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).slots)
      ? ((raw as Record<string, unknown>).slots as unknown[])
      : raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).hints)
        ? ((raw as Record<string, unknown>).hints as unknown[])
        : null;

  if (!arr) {
    throw new Error("Invalid slot hints returned by node.");
  }
  return arr
    .map((v) => (typeof v === "number" ? v : Number(v)))
    .filter((n) => Number.isInteger(n) && n >= 0 && n <= MAX_U32);
}

function parseFeeBigInt(value: unknown): bigint | null {
  if (typeof value === "bigint") return value >= 0n ? value : null;
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return BigInt(Math.floor(value));
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return BigInt(value.trim());
  }
  return null;
}

export async function fetchFeeEstimateDetailed(
  inputCount: number,
  outputCount: number,
  callRpcFn: CallRpcFn = defaultCallRpc,
): Promise<FeeEstimate> {
  const nIn = Math.max(1, Math.floor(inputCount));
  const nOut = Math.max(1, Math.floor(outputCount));
  const raw = await callRpcFn<unknown>("paranoid_estimateFeeDetailed", [nIn, nOut]);

  if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    const growthPrice = parseFeeBigInt(rec.growth_price_micronoid ?? rec.growth_price) ?? 0n;
    const localMin = estimateConsensusFeeMicronoid(nIn, nOut, growthPrice);
    const consensusMin =
      parseFeeBigInt(
        rec.consensus_min_micronoid ?? rec.consensus_min_fee ?? rec.consensus_min,
      ) ?? localMin;
    const relayMin =
      parseFeeBigInt(
        rec.relay_min_micronoid ?? rec.relay_min_fee ?? rec.relay_floor ?? rec.relay_min,
      ) ?? consensusMin;
    const directFee =
      parseFeeBigInt(rec.fee_micronoid ?? rec.total_fee ?? rec.recommended_fee ?? rec.fee) ??
      (relayMin > consensusMin ? relayMin : consensusMin);
    const finalFee = directFee >= consensusMin ? directFee : consensusMin;

    return {
      feeMicronoid: finalFee.toString(10),
      consensusMinMicronoid: consensusMin.toString(10),
      relayMinMicronoid: relayMin.toString(10),
      growthPriceMicronoid: growthPrice.toString(10),
      inputCount: nIn,
      outputCount: nOut,
    };
  }

  const direct = parseFeeBigInt(raw);
  const localMin = estimateConsensusFeeMicronoid(nIn, nOut);
  const finalFee = direct !== null && direct >= localMin ? direct : localMin;
  return {
    feeMicronoid: finalFee.toString(10),
    consensusMinMicronoid: localMin.toString(10),
    relayMinMicronoid: finalFee.toString(10),
    growthPriceMicronoid: "0",
    inputCount: nIn,
    outputCount: nOut,
  };
}

export async function validateAddressRemote(
  address: string,
  callRpcFn: CallRpcFn = defaultCallRpc,
): Promise<AddressValidationResult> {
  const trimmed = address.trim();
  if (!trimmed) {
    return { valid: false, address: null, error: "Recipient address is required." };
  }
  if (!isValidParanoidAddress(trimmed)) {
    return {
      valid: false,
      address: null,
      error: "Enter a valid Parano1d bech32m address (o1…).",
    };
  }
  try {
    const raw = await callRpcFn<unknown>("paranoid_validateAddress", [trimmed]);
    if (typeof raw === "boolean") {
      return raw
        ? { valid: true, address: normalizeParanoidAddress(trimmed), error: null }
        : { valid: false, address: null, error: "Address was rejected by the node." };
    }
    if (raw && typeof raw === "object") {
      const rec = raw as Record<string, unknown>;
      if (rec.valid === true) {
        const canonical =
          typeof rec.address === "string" && isValidParanoidAddress(rec.address)
            ? normalizeParanoidAddress(rec.address)
            : normalizeParanoidAddress(trimmed);
        return { valid: true, address: canonical, error: null };
      }
      return {
        valid: false,
        address: null,
        error:
          typeof rec.error === "string" && rec.error.trim()
            ? rec.error.trim()
            : "Address was rejected by the node.",
      };
    }
    return { valid: true, address: normalizeParanoidAddress(trimmed), error: null };
  } catch (err: unknown) {
    return {
      valid: false,
      address: null,
      error: err instanceof Error ? err.message : "Could not validate address.",
    };
  }
}

/**
 * Prepare and locally validate a plain NOID `PagedSpend` transfer using live node
 * fee estimates, epoch anchor, and non-overlapping output slot hints.
 */
export async function prepareTransferOperation(params: {
  sender: string;
  recipient: string;
  amountMicronoid: bigint;
  slots: WalletSlot[];
  tipHeight?: number | null;
  prover?: ProverClient;
  callRpcFn?: CallRpcFn;
}): Promise<PreparedTransferReview> {
  const callRpcFn = params.callRpcFn ?? defaultCallRpc;
  const sender = normalizeParanoidAddress(params.sender);
  const recipient = normalizeParanoidAddress(params.recipient);

  // Start with a local fee estimate to pick candidate inputs, then refine with node RPC.
  const preliminary = selectSlotsLargestFirst({
    slots: params.slots,
    sendAmountMicronoid: params.amountMicronoid,
    tipHeight: params.tipHeight ?? null,
  });

  const remoteFee = await fetchFeeEstimateDetailed(
    preliminary.selected.length,
    preliminary.outputCount,
    callRpcFn,
  );
  const growthPrice = BigInt(remoteFee.growthPriceMicronoid);

  // Re-run selection using the node's growth price & relay floor.
  const selection = selectSlotsLargestFirst({
    slots: params.slots,
    sendAmountMicronoid: params.amountMicronoid,
    tipHeight: params.tipHeight ?? null,
    estimateFee: (nIn, nOut) => {
      if (nIn === preliminary.selected.length && nOut === preliminary.outputCount) {
        return remoteFee;
      }
      return makeLocalFeeEstimate(nIn, nOut, growthPrice);
    },
  });

  // If input/output count changed after applying node fee, confirm final fee with RPC.
  let finalFee = selection.feeMicronoid;
  let finalChange = selection.changeMicronoid;
  if (
    selection.selected.length !== preliminary.selected.length ||
    selection.outputCount !== preliminary.outputCount
  ) {
    const refined = await fetchFeeEstimateDetailed(
      selection.selected.length,
      selection.outputCount,
      callRpcFn,
    );
    const refinedFee = BigInt(refined.feeMicronoid);
    if (refinedFee > selection.inputSumMicronoid - params.amountMicronoid) {
      throw new Error("Insufficient balance after applying updated network fee.");
    }
    finalFee = refinedFee;
    finalChange = selection.inputSumMicronoid - params.amountMicronoid - finalFee;
  }

  const outputCount = finalChange > 0n ? 2 : 1;
  const inputSlotSet = new Set(selection.selected.map((s) => s.slot_index));

  // Fetch epoch anchor and extra slot hints so filtering out live input slots still leaves enough.
  const [epochAnchor, rawHints] = await Promise.all([
    fetchEpochAnchor(callRpcFn),
    fetchSlotHints(outputCount + Math.min(16, selection.selected.length), callRpcFn),
  ]);

  const chosenOutputSlots: number[] = [];
  for (const hint of rawHints) {
    if (!inputSlotSet.has(hint) && !chosenOutputSlots.includes(hint)) {
      chosenOutputSlots.push(hint);
      if (chosenOutputSlots.length === outputCount) break;
    }
  }
  if (chosenOutputSlots.length < outputCount) {
    const extraHints = await fetchSlotHints(outputCount + selection.selected.length + 32, callRpcFn);
    for (const hint of extraHints) {
      if (!inputSlotSet.has(hint) && !chosenOutputSlots.includes(hint)) {
        chosenOutputSlots.push(hint);
        if (chosenOutputSlots.length === outputCount) break;
      }
    }
  }
  if (chosenOutputSlots.length < outputCount) {
    throw new Error("Node did not return enough unused slot hints for this transfer.");
  }

  const inputs: TxInputSpec[] = selection.selected.map((s) => ({
    slot_index: s.slot_index,
    amount_micronoid: s.amount_micronoid,
    creation_id: s.creation_id,
  }));

  const outputs: TxOutputSpec[] = [
    {
      slot_index: chosenOutputSlots[0]!,
      amount_micronoid: params.amountMicronoid,
      owner: recipient,
    },
  ];
  if (finalChange > 0n) {
    outputs.push({
      slot_index: chosenOutputSlots[1]!,
      amount_micronoid: finalChange,
      owner: sender,
    });
  }

  const encoded = encodeTxPages({
    epoch_anchor: epochAnchor,
    input_owner: sender,
    fee_micronoid: finalFee,
    inputs,
    outputs,
  });

  const operation: Operation = {
    pages_hex: encoded.pagesHex,
  };

  // Validate encoded pages locally against parano1d-prover-wasm before proving.
  const prover = params.prover ?? (await getProverClient());
  await prover.operationPages(operation);
  const review = await prover.operationReview(operation);

  return {
    sender,
    recipient,
    amountMicronoid: params.amountMicronoid.toString(10),
    feeMicronoid: finalFee.toString(10),
    changeMicronoid: finalChange.toString(10),
    netSpendMicronoid: (params.amountMicronoid + finalFee).toString(10),
    inputCount: inputs.length,
    outputCount: outputs.length,
    pageCount: encoded.pageCount,
    epochAnchor,
    inputs,
    outputs,
    operation,
    txid: review.txid,
  };
}

/**
 * Prove a prepared plain NOID `Operation` locally inside the WASM Worker.
 * - `spend` mode: `prover.proveOperation(secret, operation)`
 * - `master` mode: `prepareOperationFromMaster` → `beginPrepared` → `proveJob` → `finishPending`
 *   (always drops any live WASM handle in `finally`).
 */
export async function provePreparedTransfer(params: {
  operation: Operation;
  auth: WalletAuthParams;
  prover?: ProverClient;
}): Promise<{ txid: string; authorizedIntentHex: string; provingMs: number }> {
  const prover = params.prover ?? (await getProverClient());
  const { auth, operation } = params;
  const secretCopy = new Uint8Array(auth.secret);

  try {
    if (auth.mode === "spend") {
      const result = await prover.proveOperation(secretCopy, operation);
      return {
        txid: result.txid,
        authorizedIntentHex: result.authorized_intent_hex,
        provingMs: result.proving_ms,
      };
    }

    const idx = validateAddressIndexInput(auth.addressIndex);
    const startMs = typeof performance !== "undefined" ? performance.now() : Date.now();
    let preparedHandle: number | null = null;
    let pendingHandle: number | null = null;

    try {
      const review = await prover.operationReview(operation);
      preparedHandle = await prover.prepareOperationFromMaster(secretCopy, idx, operation);
      const began = await prover.beginPrepared(preparedHandle);
      preparedHandle = null;
      pendingHandle = began.pending_id;

      const proofBytes = await prover.proveJob(began.job_bytes);
      const intentBytes = await prover.finishPending(pendingHandle, proofBytes);
      pendingHandle = null;

      const endMs = typeof performance !== "undefined" ? performance.now() : Date.now();
      return {
        txid: review.txid,
        authorizedIntentHex: bytesToHexLower(intentBytes),
        provingMs: Math.max(0, Math.round(endMs - startMs)),
      };
    } finally {
      if (preparedHandle !== null) {
        await prover.dropHandle(preparedHandle).catch(() => {});
      }
      if (pendingHandle !== null) {
        await prover.dropHandle(pendingHandle).catch(() => {});
      }
    }
  } finally {
    wipeBytes(secretCopy);
  }
}

function extractTxid(submitResult: unknown, fallback?: string): string {
  if (typeof submitResult === "string" && submitResult.trim()) {
    return submitResult.trim();
  }
  if (submitResult && typeof submitResult === "object") {
    const rec = submitResult as Record<string, unknown>;
    const candidate = rec.txid ?? rec.tx_hash ?? rec.hash ?? rec.id;
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  if (fallback && fallback.trim()) {
    return fallback.trim();
  }
  throw new Error("Node did not return a transaction ID after submission.");
}

/**
 * Submit an authorized intent hex via `paranoid_submitTxIntent` and poll `paranoid_getTx`.
 */
export async function submitAndPollTxIntent(params: {
  authorizedIntentHex: string;
  expectedTxid?: string;
  provingMs?: number;
  callRpcFn?: CallRpcFn;
  maxAttempts?: number;
  pollIntervalMs?: number;
  onStatus?: (status: "submitted" | "polling" | "confirmed" | "pending") => void;
}): Promise<SubmitTransferResult> {
  const callRpcFn = params.callRpcFn ?? defaultCallRpc;
  const maxAttempts = params.maxAttempts ?? 15;
  const pollIntervalMs = params.pollIntervalMs ?? 2_000;

  const submitRes = await callRpcFn<unknown>("paranoid_submitTxIntent", [
    params.authorizedIntentHex,
  ]);
  const txid = extractTxid(submitRes, params.expectedTxid);
  params.onStatus?.("submitted");

  let confirmed = false;
  let height: number | null = null;
  let blockHash: string | null = null;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (attempt > 0 && pollIntervalMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
    params.onStatus?.("polling");
    const info = await callRpcFn<Record<string, unknown> | null>("paranoid_getTx", [txid]).catch(
      () => null,
    );
    if (info && typeof info === "object") {
      const h =
        typeof info.height === "number"
          ? info.height
          : typeof info.block_height === "number"
            ? info.block_height
            : null;
      const bh = typeof info.block_hash === "string" ? info.block_hash : null;
      const isConfirmed =
        info.confirmed === true ||
        (typeof info.confirmations === "number" && info.confirmations > 0) ||
        (h !== null && h > 0);
      if (isConfirmed) {
        confirmed = true;
        height = h;
        blockHash = bh;
        break;
      }
    }
  }

  const status = confirmed ? "confirmed" : "pending";
  params.onStatus?.(status);

  return {
    txid,
    authorizedIntentHex: params.authorizedIntentHex,
    provingMs: params.provingMs ?? 0,
    confirmed,
    height,
    blockHash,
    status,
  };
}
