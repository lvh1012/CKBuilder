/** Shannons per 1 CKB (10^8). */
export const SHANNONS_PER_CKB = 100_000_000n;

/** RFC 0017 relative block-metric since flag (bit 63 = 1, bits 62..61 = 00 block, bits 60..56 = 00000). */
export const RELATIVE_BLOCK_SINCE_FLAG = 0x8000_0000_0000_0000n;

/** Minimum allowed period in blocks for production/testnet offers (Decision 12). */
export const MIN_OFFER_PERIOD_BLOCKS = 100n;

/** Minimum occupied capacity of a CKB-mode vault cell (8B cap + 32B codeHash + 1B hashType + 88B VaultConfig = 129 CKB). */
export const VAULT_CKB_RESERVE_SHANNONS = 129n * SHANNONS_PER_CKB;

/** Default upper fee rate limit in shannons/KB (Decision 7 operational safety). */
export const DEFAULT_MAX_FEE_RATE = 100_000n;

/** Default fee rate in shannons/KB when caller does not specify one. */
export const DEFAULT_FEE_RATE = 2_000n;

/** Default timeout for `waitForCommitAndIndexer` (180 seconds, safe for testnet). */
export const DEFAULT_WAIT_TIMEOUT_MS = 180_000;

/** Default polling interval for `waitForCommitAndIndexer` (2 seconds). */
export const DEFAULT_WAIT_POLL_MS = 2_000;

/** Maximum 56-bit value allowed in RFC 0017 `since` value field. */
export const MAX_SINCE_VALUE = (1n << 56n) - 1n;

const MAX_U64 = (1n << 64n) - 1n;

/** On-chain error code registry mirroring `vault-core::Error` (System Design §4.5.4). */
export const VAULT_ERROR_CODES = {
  BadArgs: 1,
  MultipleVaultInputs: 2,
  MultipleVaultOutputs: 3,
  BadScriptLayout: 4,
  ZeroAmount: 9,
  BadSince: 10,
  TooEarly: 11,
  Underpaid: 12,
  BadSuccessor: 13,
  BalanceSufficient: 14,
  RefundMissing: 15,
  BadInputData: 16,
  SuccessorType: 17,
  SuccessorCapacity: 18,
  SuccessorAmount: 19,
  SuccessorTail: 20,
  DataShort: 21,
  Overflow: 22,
  SyscallError: 30,
} as const;

/**
 * Encode a positive block count into an RFC 0017 relative block-metric `since` value.
 * Throws `RangeError` if `periodBlocks <= 0n` or exceeds 56 bits.
 */
export function encodePeriodSince(periodBlocks: bigint): bigint {
  if (typeof periodBlocks !== "bigint") {
    throw new TypeError("periodBlocks must be a bigint");
  }
  if (periodBlocks <= 0n || periodBlocks > MAX_SINCE_VALUE) {
    throw new RangeError(
      `periodBlocks must be in [1, ${MAX_SINCE_VALUE.toString()}], got ${periodBlocks.toString()}`,
    );
  }
  return RELATIVE_BLOCK_SINCE_FLAG | periodBlocks;
}

/**
 * Decode an RFC 0017 relative block-metric `since` value into its block count.
 * Strictly validates that flags byte === `0x80` (relative, block metric, reserved bits all zero)
 * and that the 56-bit value is `> 0n`.
 */
export function decodePeriodSince(periodSince: bigint): bigint {
  if (typeof periodSince !== "bigint") {
    throw new TypeError("periodSince must be a bigint");
  }
  if (periodSince < 0n || periodSince > MAX_U64) {
    throw new RangeError("periodSince must be a uint64 bigint");
  }
  const flags = periodSince >> 56n;
  if (flags !== 0x80n) {
    throw new Error(
      `Invalid periodSince flags: expected 0x80 (relative block metric, zero reserved bits), got 0x${flags.toString(16)}`,
    );
  }
  const value = periodSince & MAX_SINCE_VALUE;
  if (value === 0n) {
    throw new Error("Invalid periodSince: block value must be > 0");
  }
  return value;
}
