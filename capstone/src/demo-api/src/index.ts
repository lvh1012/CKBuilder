import { VAULT_CONFIG_SIZE } from "@autopay/sdk";

/**
 * Week 9 stub for the Autopay Vault HTTP 402 Demo API.
 * Full `/premium` 402 gate, canonical challenge signing (`CkbSecp256k1` & `EvmPersonal`),
 * atomic nonce store, HMAC sessions, and Decision 9 L1 payment verification are Week 11 scope.
 */
export const DEMO_API_NAME = "autopay-demo-api";
export const EXPECTED_VAULT_ARGS_BYTES = VAULT_CONFIG_SIZE;
