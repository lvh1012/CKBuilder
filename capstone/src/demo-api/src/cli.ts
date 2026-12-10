#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { ccc } from "@ckb-ccc/core";
import {
  TESTNET_VAULT_DEPLOYMENT,
  createDevnetClient,
  type AutopayNetwork,
  type DevnetSystemScriptsInput,
  type Hex,
  type VaultOffer,
} from "@autopay/sdk";
import { validateDemoApiConfig } from "./config.js";
import { createDemoApiServer } from "./server.js";

function requireEnv(name: string): string {
  const val = process.env[name]?.trim();
  if (!val) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return val;
}

async function main(): Promise<void> {
  const network = (process.env["NETWORK"]?.trim() ?? "testnet") as AutopayNetwork;
  const rpcUrl =
    process.env["RPC_URL"]?.trim() ??
    (network === "devnet"
      ? "http://127.0.0.1:28114"
      : network === "mainnet"
        ? "https://mainnet.ckbapp.dev/"
        : "https://testnet.ckbapp.dev/");

  let client: ccc.Client;
  if (network === "devnet") {
    const sysPath = requireEnv("DEVNET_SYSTEM_SCRIPTS_PATH");
    const sysJson = JSON.parse(
      fs.readFileSync(path.resolve(sysPath), "utf8"),
    ) as DevnetSystemScriptsInput;
    client = createDevnetClient(rpcUrl, sysJson);
  } else if (network === "mainnet") {
    client = ccc.ClientPublicMainnet.open({ urls: [rpcUrl] }).value;
  } else {
    client = ccc.ClientPublicTestnet.open({ urls: [rpcUrl] }).value;
  }

  let providerLock: ccc.Script;
  if (process.env["PROVIDER_LOCK_JSON"]) {
    providerLock = ccc.Script.from(JSON.parse(process.env["PROVIDER_LOCK_JSON"]) as ccc.ScriptLike);
  } else {
    providerLock = (await ccc.Address.fromString(requireEnv("PROVIDER_ADDRESS"), client)).script;
  }

  const tokenType = process.env["TOKEN_TYPE_JSON"]
    ? ccc.Script.from(JSON.parse(process.env["TOKEN_TYPE_JSON"]) as ccc.ScriptLike)
    : null;

  const vaultCodeHash = (process.env["VAULT_CODE_HASH"]?.trim() ??
    TESTNET_VAULT_DEPLOYMENT.codeHash) as Hex;
  const vaultHashType = ccc.hashTypeFrom(
    process.env["VAULT_HASH_TYPE"]?.trim() ?? TESTNET_VAULT_DEPLOYMENT.hashType,
  );
  const vaultDepTxHash = (process.env["VAULT_DEP_TX_HASH"]?.trim() ??
    TESTNET_VAULT_DEPLOYMENT.cellDep.outPoint.txHash) as Hex;
  const vaultDepIndex = BigInt(process.env["VAULT_DEP_INDEX"]?.trim() ?? "0");

  const offer: VaultOffer = {
    offerId: process.env["OFFER_ID"]?.trim() ?? "premium-api-v1",
    providerLock,
    tokenType,
    amount: BigInt(requireEnv("OFFER_AMOUNT")),
    periodBlocks: BigInt(requireEnv("OFFER_PERIOD_BLOCKS")),
    vaultCodeHash,
    vaultHashType,
    vaultCodeCellDep: {
      outPoint: { txHash: vaultDepTxHash, index: vaultDepIndex },
      depType: "code",
    },
  };

  const corsRaw = process.env["DEMO_API_CORS_ORIGINS"]?.trim() ?? "http://localhost:3000";
  const corsOrigins = corsRaw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const prevHashesRaw = process.env["PREVIOUS_DEPLOY_DATA_HASHES"]?.trim() ?? "";
  const previousDeployDataHashes = prevHashesRaw
    ? (prevHashesRaw
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0) as Hex[])
    : [];

  const config = await validateDemoApiConfig(client, {
    origin: requireEnv("DEMO_API_ORIGIN"),
    corsOrigins,
    hmacSecret: requireEnv("DEMO_API_HMAC_SECRET"),
    offer,
    graceBlocks: BigInt(process.env["GRACE_BLOCKS"] ?? "15"),
    minConfirmations: BigInt(process.env["MIN_CONFIRMATIONS"] ?? "0"),
    previousDeployDataHashes,
    allowShortPeriodDevnet: network === "devnet",
  });

  const server = createDemoApiServer({ client, config });
  const port = Number(process.env["PORT"] ?? "4020");
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error(`PORT must be a safe integer in [0, 65535], got "${process.env["PORT"]}"`);
  }
  const host = process.env["HOST"]?.trim() ?? "127.0.0.1";

  server.listen(port, host, () => {
    console.log(
      JSON.stringify({
        level: "info",
        event: "demo_api_started",
        host,
        port,
        origin: config.origin,
        offerId: config.offer.offerId,
        mode: config.offer.tokenType == null ? "ckb" : "xudt",
      }),
    );
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(
    JSON.stringify({
      level: "fatal",
      event: "demo_api_startup_failed",
      message: err instanceof Error ? err.message : String(err),
    }),
  );
  process.exitCode = 1;
});
