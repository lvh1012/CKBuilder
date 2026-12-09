import {
  SerializeVaultConfig,
  VaultConfig as MoleculeVaultConfig,
} from "./generated/vault.js";

/** Hex-encoded byte string prefixed with `0x`. */
export type Hex = `0x${string}`;

/** Exact byte length of a Molecule-encoded `VaultConfig` struct (Decision 1). */
export const VAULT_CONFIG_SIZE = 88;

const MAX_U64 = (1n << 64n) - 1n;
const MAX_U128 = (1n << 128n) - 1n;
const HEX_BYTES_RE = /^0x([0-9a-fA-F]{2})*$/;

/** Canonical 88-byte `VaultConfig` stored in `lock.args` (System Design §4.1). */
export interface VaultConfig {
  /** 32-byte blake2b-256 hash of `provider_lock`. */
  providerLockHash: Hex;
  /** 32-byte blake2b-256 hash of `owner_lock`. */
  ownerLockHash: Hex;
  /** Charge amount (`uint128`: shannons in CKB mode, token base units in xUDT mode). */
  amount: bigint;
  /** Relative block-metric RFC 0017 `since` (`uint64`). */
  periodSince: bigint;
}

function hexToBytes(hex: string, expectedBytes?: number): Uint8Array {
  if (typeof hex !== "string") {
    throw new TypeError("Expected a 0x-prefixed hex string");
  }
  if (!HEX_BYTES_RE.test(hex)) {
    throw new Error(`Invalid hex string: ${hex}`);
  }
  const body = hex.slice(2);
  const len = body.length / 2;
  if (expectedBytes !== undefined && len !== expectedBytes) {
    throw new Error(`Expected ${expectedBytes} bytes, got ${len}`);
  }
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = Number.parseInt(body.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): Hex {
  let hex = "0x";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex as Hex;
}

function uintLeToBuffer(value: bigint, byteLength: number, max: bigint, label: string): ArrayBuffer {
  if (typeof value !== "bigint") {
    throw new TypeError(`${label} must be a bigint`);
  }
  if (value < 0n || value > max) {
    throw new RangeError(`${label} out of range for ${byteLength * 8}-bit unsigned integer`);
  }
  const bytes = new Uint8Array(byteLength);
  let remaining = value;
  for (let i = 0; i < byteLength; i++) {
    bytes[i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return bytes.buffer;
}

function bufferToUintLe(buffer: ArrayBuffer): bigint {
  const bytes = new Uint8Array(buffer);
  let value = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) {
    value = (value << 8n) | BigInt(bytes[i] ?? 0);
  }
  return value;
}

function copyUint8ArrayToBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function toArrayBuffer(input: Hex | Uint8Array | ArrayBuffer): ArrayBuffer {
  if (typeof input === "string") {
    return copyUint8ArrayToBuffer(hexToBytes(input));
  }
  if (input instanceof ArrayBuffer) {
    return input;
  }
  if (input instanceof Uint8Array) {
    return copyUint8ArrayToBuffer(input);
  }
  throw new TypeError("VaultConfig input must be a hex string, Uint8Array, or ArrayBuffer");
}

/** Encode a `VaultConfig` into its exact 88-byte Molecule representation as a `Uint8Array`. */
export function encodeVaultConfigBytes(config: VaultConfig): Uint8Array {
  if (config === null || typeof config !== "object") {
    throw new TypeError("VaultConfig must be an object");
  }
  const providerBuf = copyUint8ArrayToBuffer(hexToBytes(config.providerLockHash, 32));
  const ownerBuf = copyUint8ArrayToBuffer(hexToBytes(config.ownerLockHash, 32));
  const amountBuf = uintLeToBuffer(config.amount, 16, MAX_U128, "amount");
  const periodBuf = uintLeToBuffer(config.periodSince, 8, MAX_U64, "periodSince");

  const encoded = SerializeVaultConfig({
    provider_lock_hash: providerBuf,
    owner_lock_hash: ownerBuf,
    amount: amountBuf,
    period_since: periodBuf,
  });
  return new Uint8Array(encoded);
}

/** Encode a `VaultConfig` into its exact 88-byte Molecule representation as a `0x`-prefixed hex string. */
export function encodeVaultConfig(config: VaultConfig): Hex {
  return bytesToHex(encodeVaultConfigBytes(config));
}

/** Decode an 88-byte Molecule-encoded `VaultConfig` from hex, `Uint8Array`, or `ArrayBuffer`. */
export function decodeVaultConfig(input: Hex | Uint8Array | ArrayBuffer): VaultConfig {
  const buffer = toArrayBuffer(input);
  const reader = new MoleculeVaultConfig(buffer, { validate: true });
  return {
    providerLockHash: bytesToHex(new Uint8Array(reader.getProviderLockHash().raw())),
    ownerLockHash: bytesToHex(new Uint8Array(reader.getOwnerLockHash().raw())),
    amount: bufferToUintLe(reader.getAmount().raw()),
    periodSince: bufferToUintLe(reader.getPeriodSince().raw()),
  };
}
