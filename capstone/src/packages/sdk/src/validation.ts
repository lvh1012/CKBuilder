import { ccc } from "@ckb-ccc/core";
import { encodeVaultConfig, type Hex } from "./config.js";
import {
  MAX_SINCE_VALUE,
  MIN_OFFER_PERIOD_BLOCKS,
  SHANNONS_PER_CKB,
  VAULT_CKB_RESERVE_SHANNONS,
  encodePeriodSince,
} from "./constants.js";
import { AutopayValidationError, type VaultOffer } from "./types.js";

const HEX_32B_RE = /^0x[0-9a-fA-F]{64}$/;
const VALID_HASH_TYPES = new Set<string>(["data", "data1", "data2", "type"]);
const MAX_U64 = (1n << 64n) - 1n;
const MAX_U128 = (1n << 128n) - 1n;

const OMNILOCK_AUTH_EVM_PERSONAL = 0x12;
const OMNILOCK_AUTH_OWNER_LOCK_DELEGATION = 0xfc;
const OMNILOCK_FLAG_ADMIN = 0x01;
const OMNILOCK_FLAG_ACP = 0x02;

async function tryGetKnownScript(
  client: ccc.Client,
  known: ccc.KnownScript,
): Promise<ccc.ScriptInfo | undefined> {
  try {
    return await client.getKnownScript(known);
  } catch {
    return undefined;
  }
}

function matchesScriptInfo(script: ccc.Script, info: ccc.ScriptInfo | undefined): boolean {
  if (!info) return false;
  return (
    script.codeHash.toLowerCase() === info.codeHash.toLowerCase() &&
    script.hashType === info.hashType
  );
}

/**
 * Strict `owner_lock` allowlist (Decisions 5 & 12):
 * Allows ONLY:
 * 1. `KnownScript.Secp256k1Blake160` with exact 20-byte `args`
 * 2. `KnownScript.OmniLock` with exact 22-byte `args` where `args[0] === 0x12` (EVM personal) and `args[21] === 0x00` (no flags)
 *
 * Rejects ACP, OmniLock with flags != 0 or auth != 0x12 (`0xFC`, `0x01`, etc.), PWLock, unknown scripts, and bad args lengths.
 */
export async function validateOwnerLock(
  client: ccc.Client,
  lockLike: ccc.ScriptLike,
): Promise<ccc.Script> {
  const lock = ccc.Script.from(lockLike);
  const argsBytes = ccc.bytesFrom(lock.args);

  const [secpInfo, omniInfo] = await Promise.all([
    tryGetKnownScript(client, ccc.KnownScript.Secp256k1Blake160),
    tryGetKnownScript(client, ccc.KnownScript.OmniLock),
  ]);

  if (matchesScriptInfo(lock, secpInfo)) {
    if (argsBytes.length !== 20) {
      throw new AutopayValidationError(
        "INVALID_OWNER_LOCK_ARGS",
        `Secp256k1Blake160 owner_lock must have 20-byte args, got ${argsBytes.length}`,
      );
    }
    return lock;
  }

  if (matchesScriptInfo(lock, omniInfo)) {
    if (argsBytes.length !== 22) {
      throw new AutopayValidationError(
        "INVALID_OWNER_LOCK_ARGS",
        `OmniLock owner_lock must have exact 22-byte args (0x12 || 20B EVM || 0x00), got ${argsBytes.length}`,
      );
    }
    const authFlag = argsBytes[0];
    const omniFlags = argsBytes[21];
    if (authFlag !== OMNILOCK_AUTH_EVM_PERSONAL) {
      throw new AutopayValidationError(
        "UNSUPPORTED_OMNILOCK_AUTH",
        `OmniLock owner_lock auth flag must be 0x12 (EvmPersonal), got 0x${(authFlag ?? 0).toString(16).padStart(2, "0")}`,
      );
    }
    if (omniFlags !== 0x00) {
      throw new AutopayValidationError(
        "DISALLOWED_OMNILOCK_FLAGS",
        `OmniLock owner_lock flags byte must be 0x00 (no Admin/ACP/TimeLock/Supply), got 0x${(omniFlags ?? 0).toString(16).padStart(2, "0")}`,
      );
    }
    return lock;
  }

  throw new AutopayValidationError(
    "DISALLOWED_OWNER_LOCK",
    `owner_lock codeHash=${lock.codeHash} hashType=${lock.hashType} is not in the allowlist (Secp256k1Blake160 20B or OmniLock 0x12 flag 0x00 22B)`,
  );
}

/**
 * Strict fail-closed `provider_lock` allowlist (Decision 5):
 * Allows ONLY:
 * 1. `KnownScript.Secp256k1Blake160` (`codeHash` + `hashType` match) with exact 20-byte `args`
 * 2. `KnownScript.Secp256k1Multisig` (`codeHash` + `hashType` match) with 20-byte or 28-byte `args`
 * 3. `KnownScript.OmniLock` (`codeHash` + `hashType` match) with exact 22-byte `args`,
 *    `args[0] === 0x12` (EvmPersonal) and `args[21] === 0x00` (no Admin/ACP/TimeLock/Supply flags)
 *
 * Fails closed on unknown scripts, data-hash bypasses, ACP, OmniLock flags != 0, or missing known scripts.
 */
export async function validateProviderLock(
  client: ccc.Client,
  lockLike: ccc.ScriptLike,
): Promise<ccc.Script> {
  const lock = ccc.Script.from(lockLike);
  const argsBytes = ccc.bytesFrom(lock.args);

  const [secpInfo, multisigInfo, acpInfo, omniInfo] = await Promise.all([
    tryGetKnownScript(client, ccc.KnownScript.Secp256k1Blake160),
    tryGetKnownScript(client, ccc.KnownScript.Secp256k1Multisig),
    tryGetKnownScript(client, ccc.KnownScript.AnyoneCanPay),
    tryGetKnownScript(client, ccc.KnownScript.OmniLock),
  ]);

  if (acpInfo && lock.codeHash.toLowerCase() === acpInfo.codeHash.toLowerCase()) {
    throw new AutopayValidationError(
      "DISALLOWED_PROVIDER_LOCK_ACP",
      "provider_lock must not use AnyoneCanPay",
    );
  }

  if (matchesScriptInfo(lock, secpInfo)) {
    if (argsBytes.length !== 20) {
      throw new AutopayValidationError(
        "INVALID_PROVIDER_LOCK_ARGS",
        `Secp256k1Blake160 provider_lock must have 20-byte args, got ${argsBytes.length}`,
      );
    }
    return lock;
  }

  if (matchesScriptInfo(lock, multisigInfo)) {
    if (argsBytes.length !== 20 && argsBytes.length !== 28) {
      throw new AutopayValidationError(
        "INVALID_PROVIDER_LOCK_ARGS",
        `Secp256k1Multisig provider_lock must have 20-byte or 28-byte args, got ${argsBytes.length}`,
      );
    }
    return lock;
  }

  if (matchesScriptInfo(lock, omniInfo)) {
    if (argsBytes.length !== 22) {
      throw new AutopayValidationError(
        "INVALID_PROVIDER_LOCK_ARGS",
        `OmniLock provider_lock must have exact 22-byte args (0x12 || 20B EVM || 0x00), got ${argsBytes.length}`,
      );
    }
    const authFlag = argsBytes[0] ?? 0;
    const omniFlags = argsBytes[21] ?? 0;
    if (authFlag === OMNILOCK_AUTH_OWNER_LOCK_DELEGATION) {
      throw new AutopayValidationError(
        "DISALLOWED_PROVIDER_LOCK_OMNI_DELEGATION",
        "OmniLock provider_lock must not use 0xFC owner-lock delegation",
      );
    }
    if (authFlag !== OMNILOCK_AUTH_EVM_PERSONAL) {
      throw new AutopayValidationError(
        "UNSUPPORTED_PROVIDER_OMNILOCK_AUTH",
        `OmniLock provider_lock auth flag must be 0x12 (EvmPersonal), got 0x${authFlag.toString(16).padStart(2, "0")}`,
      );
    }
    if ((omniFlags & (OMNILOCK_FLAG_ADMIN | OMNILOCK_FLAG_ACP)) !== 0 || omniFlags !== 0x00) {
      throw new AutopayValidationError(
        "DISALLOWED_PROVIDER_LOCK_OMNI_FLAGS",
        `OmniLock provider_lock flags byte must be 0x00 (no Admin/ACP/TimeLock/Supply), got 0x${omniFlags.toString(16).padStart(2, "0")}`,
      );
    }
    return lock;
  }

  throw new AutopayValidationError(
    "DISALLOWED_PROVIDER_LOCK",
    `provider_lock codeHash=${lock.codeHash} hashType=${lock.hashType} is not in the provider allowlist (Secp256k1Blake160, Secp256k1Multisig, or OmniLock 0x12 flag 0x00)`,
  );
}

/**
 * Compute the minimum CKB-mode charge amount (shannons) required to create a standalone
 * plain-CKB payout cell for `providerLock` (61 CKB for Secp256k1, 63 CKB for OmniLock 0x12).
 */
export function minCkbAmountForProvider(providerLock: ccc.ScriptLike): bigint {
  const occupiedBytes = ccc.CellOutput.from({
    capacity: 0n,
    lock: providerLock,
  }).occupiedSize;
  return BigInt(occupiedBytes) * SHANNONS_PER_CKB;
}

/**
 * Validate a `VaultOffer` before vault creation or keeper/API startup (Decisions 5, 7, 12).
 */
export async function validateOffer(
  client: ccc.Client,
  offer: VaultOffer,
  opts?: { allowShortPeriodDevnet?: boolean },
): Promise<void> {
  if (!offer || typeof offer !== "object") {
    throw new AutopayValidationError("INVALID_OFFER", "Offer must be an object");
  }
  if (
    typeof offer.offerId !== "string" ||
    offer.offerId.trim().length === 0 ||
    /[\r\n]/.test(offer.offerId)
  ) {
    throw new AutopayValidationError(
      "INVALID_OFFER_ID",
      "offerId must be a non-empty single-line string without CR/LF",
    );
  }
  if (typeof offer.vaultCodeHash !== "string" || !HEX_32B_RE.test(offer.vaultCodeHash)) {
    throw new AutopayValidationError(
      "INVALID_VAULT_CODE_HASH",
      `vaultCodeHash must be a 32-byte 0x hex string, got ${String(offer.vaultCodeHash)}`,
    );
  }
  const normalizedHashType = String(offer.vaultHashType);
  if (!VALID_HASH_TYPES.has(normalizedHashType)) {
    throw new AutopayValidationError(
      "INVALID_VAULT_HASH_TYPE",
      `vaultHashType must be one of data, data1, data2, type; got ${normalizedHashType}`,
    );
  }

  try {
    const dep = ccc.CellDep.from(offer.vaultCodeCellDep);
    if (!HEX_32B_RE.test(dep.outPoint.txHash)) {
      throw new Error("vaultCodeCellDep.outPoint.txHash must be a 32-byte 0x hex string");
    }
  } catch (err) {
    throw new AutopayValidationError(
      "INVALID_VAULT_CELL_DEP",
      `Invalid offer.vaultCodeCellDep: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const minPeriod = opts?.allowShortPeriodDevnet ? 1n : MIN_OFFER_PERIOD_BLOCKS;
  if (
    typeof offer.periodBlocks !== "bigint" ||
    offer.periodBlocks < minPeriod ||
    offer.periodBlocks > MAX_SINCE_VALUE
  ) {
    throw new AutopayValidationError(
      "INVALID_OFFER_PERIOD",
      `periodBlocks must be >= ${minPeriod.toString()} and <= ${MAX_SINCE_VALUE.toString()}, got ${String(offer.periodBlocks)}`,
    );
  }

  const providerLock = await validateProviderLock(client, offer.providerLock);

  if (typeof offer.amount !== "bigint") {
    throw new AutopayValidationError("INVALID_OFFER_AMOUNT", "offer.amount must be a bigint");
  }

  if (offer.tokenType != null) {
    // xUDT mode
    if (offer.amount <= 0n || offer.amount > MAX_U128) {
      throw new AutopayValidationError(
        "INVALID_OFFER_AMOUNT",
        `xUDT offer.amount must be in [1, 2^128 - 1], got ${offer.amount.toString()}`,
      );
    }
    // Validate tokenType parses cleanly as a Script
    ccc.Script.from(offer.tokenType);
  } else {
    // CKB mode
    const minAmount = minCkbAmountForProvider(providerLock);
    if (offer.amount < minAmount || offer.amount > MAX_U64) {
      throw new AutopayValidationError(
        "INVALID_OFFER_AMOUNT",
        `CKB offer.amount must be >= ${minAmount.toString()} shannons (${(minAmount / SHANNONS_PER_CKB).toString()} CKB for providerLock), got ${offer.amount.toString()}`,
      );
    }
  }
}

/**
 * Compute how many full recurring charges a vault deposit can cover (System Design §4.2):
 * - CKB mode: `floor((depositAmount - reserveCapacity) / amount)` (default reserve = 129 CKB)
 * - xUDT mode: `floor(depositAmount / amount)`
 */
export function computePayableCharges(params: {
  mode: "ckb" | "xudt";
  depositAmount: bigint;
  amount: bigint;
  reserveCapacity?: bigint;
}): bigint {
  if (params.amount <= 0n) {
    return 0n;
  }
  if (params.mode === "ckb") {
    const reserve = params.reserveCapacity ?? VAULT_CKB_RESERVE_SHANNONS;
    if (params.depositAmount < reserve) {
      return 0n;
    }
    return (params.depositAmount - reserve) / params.amount;
  }
  if (params.depositAmount <= 0n) {
    return 0n;
  }
  return params.depositAmount / params.amount;
}

/**
 * Build the exact 88-byte `VaultConfig`-parameterized lock script for an offer and owner.
 */
export function buildVaultLockForOffer(offer: VaultOffer, ownerLockHash: Hex): ccc.Script {
  const providerLock = ccc.Script.from(offer.providerLock);
  const args = encodeVaultConfig({
    providerLockHash: providerLock.hash() as Hex,
    ownerLockHash,
    amount: offer.amount,
    periodSince: encodePeriodSince(offer.periodBlocks),
  });
  return ccc.Script.from({
    codeHash: offer.vaultCodeHash,
    hashType: offer.vaultHashType,
    args,
  });
}
