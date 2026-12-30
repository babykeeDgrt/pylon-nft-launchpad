import {
  MAX_ADDRESS_INDEX,
  MAX_U64,
  MICRONOID_PER_NOID,
  NOID_DECIMALS,
} from "@pylon-launchpad/shared";

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;
const DECIMAL_AMOUNT_RE = /^\d+(?:\.\d+)?$/;

/**
 * Parse a 32-byte secret key hex string (optional `0x` prefix) into bytes.
 * Never echoes secret material in thrown error messages.
 */
export function parseSecretHexToBytes(raw: string): Uint8Array {
  if (typeof raw !== "string") {
    throw new Error("Secret key must be a 64-character hex string.");
  }
  const trimmed = raw.trim().replace(/^0x/i, "");
  if (!HEX_64_RE.test(trimmed)) {
    throw new Error("Secret key must be exactly 64 hexadecimal characters (32 bytes).");
  }
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) {
    bytes[i] = Number.parseInt(trimmed.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/**
 * Zero out a secret byte buffer in place.
 */
export function wipeBytes(buf: Uint8Array | null | undefined): void {
  if (buf) {
    buf.fill(0);
  }
}

/**
 * Convert a positive decimal NOID string (e.g. `"2.5"`) into a canonical u64
 * micronoid decimal string using exact `BigInt` math.
 */
export function parseNoidToMicronoid(raw: string): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!DECIMAL_AMOUNT_RE.test(trimmed)) {
    throw new Error("Amount must be a positive decimal NOID value.");
  }

  const [wholePart = "0", fracPart = ""] = trimmed.split(".");
  if (fracPart.length > NOID_DECIMALS) {
    throw new Error(`Amount supports at most ${NOID_DECIMALS} decimal places.`);
  }

  const whole = BigInt(wholePart);
  const fracPadded = fracPart.padEnd(NOID_DECIMALS, "0");
  const frac = fracPadded.length > 0 ? BigInt(fracPadded) : 0n;
  const total = whole * MICRONOID_PER_NOID + frac;

  if (total <= 0n) {
    throw new Error(
      "Amount must be greater than 0 NOID (parano1d v2.1.0 minimum listing price is 0.000001 NOID).",
    );
  }
  if (total > MAX_U64) {
    throw new Error("Amount exceeds maximum u64 micronoid value.");
  }

  return total.toString(10);
}

/**
 * Format a canonical micronoid decimal string into a human-readable NOID string.
 */
export function formatMicronoidToNoid(micronoid: string): string {
  const trimmed = typeof micronoid === "string" ? micronoid.trim() : "";
  if (!/^\d+$/.test(trimmed)) {
    throw new Error("Micronoid amount must be a non-negative integer string.");
  }
  const total = BigInt(trimmed);
  const whole = total / MICRONOID_PER_NOID;
  const frac = total % MICRONOID_PER_NOID;
  if (frac === 0n) {
    return whole.toString(10);
  }
  const fracStr = frac
    .toString(10)
    .padStart(NOID_DECIMALS, "0")
    .replace(/0+$/, "");
  return `${whole.toString(10)}.${fracStr}`;
}

export function validateAddressIndexInput(idx: number): number {
  if (!Number.isInteger(idx) || idx < 0 || idx > MAX_ADDRESS_INDEX) {
    throw new Error(
      `Address index must be an integer between 0 and ${MAX_ADDRESS_INDEX}.`,
    );
  }
  return idx;
}
