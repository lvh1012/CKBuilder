import type { ccc } from "@ckb-ccc/core";
import type { Hex, VaultConfig } from "./config.js";

/** Network identifiers supported by the SDK and deployment registry. */
export type AutopayNetwork = "devnet" | "testnet" | "mainnet";

/** Deployed script metadata for `autopay-vault-lock`. */
export interface VaultDeploymentScript {
  codeHash: Hex;
  hashType: ccc.HashType;
  cellDep: ccc.CellDep;
}

/** Subscription offer advertised by a Provider (e.g. in HTTP 402 responses). */
export interface VaultOffer {
  offerId: string;
  providerLock: ccc.ScriptLike;
  /** `undefined` or `null` => CKB mode; defined `ScriptLike` => xUDT mode (token `T`). */
  tokenType?: ccc.ScriptLike | null;
  /** Charge amount per period (shannons in CKB mode, token base units in xUDT mode). */
  amount: bigint;
  /** Period length in blocks (SDK requires `>= 100n` unless `allowShortPeriodDevnet` is true). */
  periodBlocks: bigint;
  vaultCodeCellDep: ccc.CellDepLike;
  vaultCodeHash: Hex;
  vaultHashType: ccc.HashTypeLike;
}

/** Live vault cell paired with its commitment `blockNumber` (from raw `get_cells`) and decoded `VaultConfig`. */
export interface VaultCellInfo {
  cell: ccc.Cell;
  blockNumber: bigint;
  config: VaultConfig;
  txIndex?: bigint;
}

/** Shared options for SDK transaction builders. */
export interface TxBuildOptions {
  feeRate?: ccc.NumLike;
  maxFeeRate?: ccc.NumLike;
  /** If true, builds (and prepares) the transaction without signing or broadcasting. */
  buildOnly?: boolean;
  /** Alias for `buildOnly` (signs only if false; never broadcasts when true). */
  dryRun?: boolean;
}

/** Parameters for `createVault` (BP-1). */
export interface CreateVaultParams extends TxBuildOptions {
  offer: VaultOffer;
  /**
   * CKB mode: total capacity (shannons) locked inside the vault cell (`>= 129 CKB + amount`).
   * xUDT mode: total token base units locked inside the vault cell (`>= amount`).
   */
  depositAmount: bigint;
  /** Optional CKB capacity (shannons) for the xUDT vault cell (defaults to its exact occupied capacity: 210 or 214 CKB). */
  vaultCapacity?: bigint;
  /** Allow `periodBlocks < 100n` on devnet test chains (must still be `>= 1n`). */
  allowShortPeriodDevnet?: boolean;
}

/** Result returned by `createVault`. */
export interface CreateVaultResult {
  txHash: Hex;
  tx: ccc.Transaction;
  vaultLock: ccc.Script;
  ownerLock: ccc.Script;
  config: VaultConfig;
  warnings: string[];
}

/** Parameters for `topUp` (BP-4). */
export interface TopUpParams extends TxBuildOptions {
  vaultCell: ccc.Cell;
  vaultCodeCellDep: ccc.CellDepLike;
  /** CKB mode: additional shannons to deposit. xUDT mode: additional token base units to deposit. */
  addAmount: bigint;
  /** Optional last payment block (`Bp`) for computing `Bt - Bp > G` access-gap warning. */
  lastPaymentBlock?: bigint;
  /** Optional grace blocks (`G`) for computing `Bt - Bp > G` access-gap warning. */
  graceBlocks?: bigint;
  /** Optional current chain tip (`Bt`) for computing `Bt - Bp > G` access-gap warning. */
  currentTip?: bigint;
}

/** Parameters for `partialWithdraw` (BP-4). */
export interface WithdrawParams extends TxBuildOptions {
  vaultCell: ccc.Cell;
  vaultCodeCellDep: ccc.CellDepLike;
  /** CKB mode: shannons to withdraw from vault. xUDT mode: token base units to withdraw from vault. */
  withdrawAmount: bigint;
  lastPaymentBlock?: bigint;
  graceBlocks?: bigint;
  currentTip?: bigint;
}

/** Result returned by `topUp` and `partialWithdraw`. */
export interface OwnerModifyResult {
  txHash: Hex;
  tx: ccc.Transaction;
  warnings: string[];
  warning?: string;
}

/** Options for `cancel` (BP-5). */
export interface CancelOptions extends TxBuildOptions {
  vaultCodeCellDep: ccc.CellDepLike;
}

/** Result returned by `cancel`. */
export interface CancelResult {
  txHash: Hex;
  tx: ccc.Transaction;
  warnings: string[];
}

/** Parameters for `collect` (BP-2 / BP-3). */
export interface CollectParams extends TxBuildOptions {
  vaultCell: ccc.Cell;
  providerLock: ccc.ScriptLike;
  vaultCodeCellDep: ccc.CellDepLike;
  /** Optional provider signer for xUDT Variant A 2-signer cell merge. */
  providerSigner?: ccc.Signer;
  /** Optional clean 16-byte provider `T` cell for xUDT Variant A merge. */
  providerTokenCell?: ccc.Cell;
}

/** Result returned by `collect`. */
export interface CollectResult {
  txHash: Hex;
  tx: ccc.Transaction;
  mode: "ckb" | "xudt-merge" | "xudt-fallback";
}

/** Parameters for `close` (BP-6). */
export interface CloseParams extends TxBuildOptions {
  vaultCell: ccc.Cell;
  vaultCodeCellDep: ccc.CellDepLike;
  /** Optional pre-resolved `owner_lock`; resolved on-chain via `resolveOwnerLockPreimage` if omitted. */
  ownerLock?: ccc.ScriptLike;
  /** Optional cache map (`ownerLockHash -> Script`) shared across calls. */
  ownerLockCache?: Map<Hex, ccc.Script>;
}

/** Result returned by `close`. */
export interface CloseResult {
  txHash: Hex;
  tx: ccc.Transaction;
  ownerLock: ccc.Script;
}

/** Fields used to build the canonical HTTP 402 login message (System Design §5.3.3). */
export interface CanonicalAuthMessageParams {
  origin: string;
  offerId: string;
  nonce: string;
  expiresAt: string;
}

/** JSON payload encoded inside the `X-Autopay-Auth` base64url header. */
export interface AutopayAuthHeaderPayload {
  nonce: string;
  signature: string;
  identity: string;
  signType: string;
}

/** Thrown immediately by `waitForCommitAndIndexer` when a transaction enters `rejected` status. */
export class TransactionRejectedError extends Error {
  readonly txHash: Hex;
  readonly reason: string | undefined;

  constructor(txHash: Hex, reason?: string) {
    super(
      reason
        ? `Transaction ${txHash} was rejected: ${reason}`
        : `Transaction ${txHash} was rejected`,
    );
    this.name = "TransactionRejectedError";
    this.txHash = txHash;
    this.reason = reason;
  }
}

/** Thrown when `close` cannot resolve the `owner_lock` preimage on chain. */
export class OwnerPreimageNotFoundError extends Error {
  readonly ownerLockHash: Hex;
  readonly vaultLockHash: Hex;

  constructor(ownerLockHash: Hex, vaultLockHash: Hex) {
    super(
      `NO_OWNER_PREIMAGE_ON_CHAIN: unable to resolve owner_lock preimage for ownerLockHash=${ownerLockHash} (vaultLockHash=${vaultLockHash})`,
    );
    this.name = "OwnerPreimageNotFoundError";
    this.ownerLockHash = ownerLockHash;
    this.vaultLockHash = vaultLockHash;
  }
}

/** Thrown on allowlist, offer, or parameter validation violations. */
export class AutopayValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "AutopayValidationError";
    this.code = code;
  }
}
