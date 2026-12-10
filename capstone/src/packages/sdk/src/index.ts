export {
  VAULT_CONFIG_SIZE,
  decodeVaultConfig,
  encodeVaultConfig,
  encodeVaultConfigBytes,
  type Hex,
  type VaultConfig,
} from "./config.js";

export {
  DEFAULT_FEE_RATE,
  DEFAULT_MAX_FEE_RATE,
  DEFAULT_WAIT_POLL_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_SINCE_VALUE,
  MIN_OFFER_PERIOD_BLOCKS,
  RELATIVE_BLOCK_SINCE_FLAG,
  SHANNONS_PER_CKB,
  VAULT_CKB_RESERVE_SHANNONS,
  VAULT_ERROR_CODES,
  decodePeriodSince,
  encodePeriodSince,
} from "./constants.js";

export {
  AutopayValidationError,
  OwnerPreimageNotFoundError,
  TransactionRejectedError,
  type AutopayAuthHeaderPayload,
  type AutopayNetwork,
  type CancelOptions,
  type CancelResult,
  type CanonicalAuthMessageParams,
  type CloseParams,
  type CloseResult,
  type CollectParams,
  type CollectResult,
  type CreateVaultParams,
  type CreateVaultResult,
  type OwnerModifyResult,
  type TopUpParams,
  type TxBuildOptions,
  type VaultCellInfo,
  type VaultDeploymentScript,
  type VaultOffer,
  type WithdrawParams,
} from "./types.js";

export {
  TESTNET_VAULT_DEPLOYMENT,
  createDevnetClient,
  loadDeploymentScript,
  parseDeploymentScript,
  type DevnetSystemScriptsInput,
  type DevnetSystemScriptsMap,
  type RawScriptsRegistry,
} from "./deployment.js";

export {
  buildVaultLockForOffer,
  computePayableCharges,
  minCkbAmountForProvider,
  validateOffer,
  validateOwnerLock,
  validateProviderLock,
} from "./validation.js";

export {
  buildCanonicalAuthMessage,
  decodeAutopayAuthHeader,
  encodeAutopayAuthHeader,
} from "./auth.js";

export {
  getCellsRaw,
  getIndexerTip,
  rawRpcRequest,
  waitForCommitAndIndexer,
  type RawCellRecord,
  type RawCellsFilter,
  type RawCellsSearchKey,
  type WaitForCommitOptions,
} from "./rpc.js";

export {
  appendUdtChangeIfNeeded,
  cancel,
  checkZeroCellDeadlockWarning,
  close,
  collect,
  createVault,
  ensurePlainCkbOwnerInput,
  findPlainCkbCellsAtLock,
  issueXudtToken,
  listVaultsByOwner,
  listVaultsByProvider,
  partialWithdraw,
  resolveOwnerLockForSigner,
  resolveOwnerLockPreimage,
  topUp,
} from "./vault.js";
