import { VAULT_CONFIG_SIZE } from "@autopay/sdk";

/**
 * Week 9 stub for the Autopay Vault Keeper service.
 * Full sequential raw `get_cells` scan loop, 2-signer xUDT merge + fallback,
 * `owner_lock` preimage resolution, and RBF cache recovery are Week 11 scope.
 */
export const KEEPER_NAME = "autopay-keeper";
export const EXPECTED_VAULT_ARGS_BYTES = VAULT_CONFIG_SIZE;
