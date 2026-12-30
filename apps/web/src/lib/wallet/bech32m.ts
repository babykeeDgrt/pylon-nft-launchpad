/**
 * Strict BIP-350 bech32m encoder/decoder for Parano1d (`o1…`) addresses.
 * Matches `noid_poseidon2b::primitives::Address` (HRP `"o"`, 32-byte payload).
 */

export const ADDRESS_HRP = "o";
export const ADDRESS_BYTE_LENGTH = 32;

const BECH32M_CONST = 0x2bc830a3;
const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const CHARSET_MAP = new Map<string, number>();
for (let i = 0; i < CHARSET.length; i += 1) {
  CHARSET_MAP.set(CHARSET[i]!, i);
}

const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3] as const;

export type Bech32mErrorCode =
  | "INVALID_FORMAT"
  | "MIXED_CASE"
  | "INVALID_CHAR"
  | "INVALID_CHECKSUM"
  | "WRONG_HRP"
  | "INVALID_PADDING"
  | "WRONG_LENGTH";

export class AddressFormatError extends Error {
  readonly code: Bech32mErrorCode;

  constructor(code: Bech32mErrorCode, message: string) {
    super(message);
    this.name = "AddressFormatError";
    this.code = code;
  }
}

function polymod(values: readonly number[]): number {
  let chk = 1;
  for (let i = 0; i < values.length; i += 1) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ values[i]!;
    for (let j = 0; j < 5; j += 1) {
      if ((top >>> j) & 1) {
        chk ^= GENERATOR[j]!;
      }
    }
  }
  return chk >>> 0;
}

function hrpExpand(hrp: string): number[] {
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

function createChecksum(hrp: string, data: readonly number[]): number[] {
  const values = hrpExpand(hrp).concat(data, [0, 0, 0, 0, 0, 0]);
  const mod = (polymod(values) ^ BECH32M_CONST) >>> 0;
  const checksum: number[] = [];
  for (let p = 0; p < 6; p += 1) {
    checksum.push((mod >>> (5 * (5 - p))) & 31);
  }
  return checksum;
}

function verifyChecksum(hrp: string, data: readonly number[]): boolean {
  return polymod(hrpExpand(hrp).concat(data)) === BECH32M_CONST;
}

function convertBits(
  data: ArrayLike<number>,
  fromBits: number,
  toBits: number,
  pad: boolean,
): number[] {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  const maxv = (1 << toBits) - 1;
  const maxAcc = (1 << (fromBits + toBits - 1)) - 1;

  for (let i = 0; i < data.length; i += 1) {
    const value = data[i]!;
    if (value < 0 || value >>> fromBits !== 0) {
      throw new AddressFormatError("INVALID_CHAR", "Invalid data word for bech32m conversion.");
    }
    acc = ((acc << fromBits) | value) & maxAcc;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      out.push((acc >>> bits) & maxv);
    }
  }

  if (pad) {
    if (bits > 0) {
      out.push((acc << (toBits - bits)) & maxv);
    }
  } else if (bits >= fromBits || ((acc << (toBits - bits)) & maxv) !== 0) {
    throw new AddressFormatError("INVALID_PADDING", "Invalid bech32m padding bits.");
  }

  return out;
}

/**
 * Encode arbitrary 5-bit words using BIP-350 bech32m with the given lowercase HRP.
 */
export function encodeBech32m(hrp: string, data5Bit: readonly number[]): string {
  const lowerHrp = hrp.toLowerCase();
  if (lowerHrp.length < 1 || lowerHrp.length > 83) {
    throw new AddressFormatError("INVALID_FORMAT", "Invalid bech32m HRP length.");
  }
  for (let i = 0; i < lowerHrp.length; i += 1) {
    const code = lowerHrp.charCodeAt(i);
    if (code < 33 || code > 126) {
      throw new AddressFormatError("INVALID_FORMAT", "Invalid bech32m HRP character.");
    }
  }
  const combined = data5Bit.concat(createChecksum(lowerHrp, data5Bit));
  let result = `${lowerHrp}1`;
  for (let i = 0; i < combined.length; i += 1) {
    const word = combined[i]!;
    if (!Number.isInteger(word) || word < 0 || word > 31) {
      throw new AddressFormatError("INVALID_CHAR", "Invalid 5-bit word in bech32m payload.");
    }
    result += CHARSET[word]!;
  }
  return result;
}

/**
 * Strictly decode a BIP-350 bech32m string into `{ hrp, data }` (5-bit payload words).
 */
export function decodeBech32m(raw: string): { hrp: string; data: number[] } {
  if (typeof raw !== "string") {
    throw new AddressFormatError("INVALID_FORMAT", "Address must be a string.");
  }
  const trimmed = raw.trim();
  if (trimmed.length < 8 || trimmed.length > 90) {
    throw new AddressFormatError(
      "INVALID_FORMAT",
      "Invalid address length (expected bech32m o1…).",
    );
  }

  let hasLower = false;
  let hasUpper = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 33 || code > 126) {
      throw new AddressFormatError("INVALID_CHAR", "Address contains invalid characters.");
    }
    if (code >= 97 && code <= 122) hasLower = true;
    if (code >= 65 && code <= 90) hasUpper = true;
  }
  if (hasLower && hasUpper) {
    throw new AddressFormatError("MIXED_CASE", "Address must not mix uppercase and lowercase.");
  }

  const lower = trimmed.toLowerCase();
  const pos = lower.lastIndexOf("1");
  if (pos < 1 || pos + 7 > lower.length) {
    throw new AddressFormatError(
      "INVALID_FORMAT",
      "Invalid address format (expected bech32m o1…).",
    );
  }

  const hrp = lower.slice(0, pos);
  const dataPart = lower.slice(pos + 1);
  const words: number[] = [];
  for (let i = 0; i < dataPart.length; i += 1) {
    const word = CHARSET_MAP.get(dataPart[i]!);
    if (word === undefined) {
      throw new AddressFormatError("INVALID_CHAR", "Address contains invalid bech32m character.");
    }
    words.push(word);
  }

  if (!verifyChecksum(hrp, words)) {
    throw new AddressFormatError("INVALID_CHECKSUM", "Invalid bech32m checksum.");
  }

  return {
    hrp,
    data: words.slice(0, -6),
  };
}

/**
 * Encode a 32-byte little-endian Parano1d address payload as canonical `o1…` bech32m.
 */
export function encodeParanoidAddress(bytes32: Uint8Array): string {
  if (!(bytes32 instanceof Uint8Array) || bytes32.byteLength !== ADDRESS_BYTE_LENGTH) {
    throw new AddressFormatError(
      "WRONG_LENGTH",
      `Expected ${ADDRESS_BYTE_LENGTH} bytes for Parano1d address.`,
    );
  }
  const words = convertBits(bytes32, 8, 5, true);
  return encodeBech32m(ADDRESS_HRP, words);
}

/**
 * Encode two 16-byte little-endian `Block128` words as a Parano1d `o1…` bech32m address.
 * Matches `parano1d-prover-wasm`'s `fieldsAddress(field0Le, field1Le)`.
 */
export function encodeParanoidAddressFromFields(
  field0Le: Uint8Array,
  field1Le: Uint8Array,
): string {
  if (field0Le.byteLength !== 16 || field1Le.byteLength !== 16) {
    throw new AddressFormatError(
      "WRONG_LENGTH",
      "Expected two 16-byte little-endian field words.",
    );
  }
  const combined = new Uint8Array(ADDRESS_BYTE_LENGTH);
  combined.set(field0Le, 0);
  combined.set(field1Le, 16);
  return encodeParanoidAddress(combined);
}

/**
 * Decode a Parano1d `o1…` bech32m address strictly into its 32-byte LE payload.
 */
export function decodeParanoidAddress(address: string): Uint8Array {
  const { hrp, data } = decodeBech32m(address);
  if (hrp !== ADDRESS_HRP) {
    throw new AddressFormatError(
      "WRONG_HRP",
      `Wrong address network prefix: got '${hrp}', expected '${ADDRESS_HRP}'.`,
    );
  }
  const bytes = convertBits(data, 5, 8, false);
  if (bytes.length !== ADDRESS_BYTE_LENGTH) {
    throw new AddressFormatError(
      "WRONG_LENGTH",
      `Wrong address payload length: got ${bytes.length} bytes, expected ${ADDRESS_BYTE_LENGTH}.`,
    );
  }
  return Uint8Array.from(bytes);
}

/**
 * Returns true if `address` is a strictly valid Parano1d `o1…` bech32m address.
 */
export function isValidParanoidAddress(address: string): boolean {
  try {
    decodeParanoidAddress(address);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate and return the canonical lowercase `o1…` representation.
 */
export function normalizeParanoidAddress(address: string): string {
  return encodeParanoidAddress(decodeParanoidAddress(address));
}
