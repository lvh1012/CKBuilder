#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { ccc } from "@ckb-ccc/core";
import {
  DEFAULT_FEE_RATE,
  DEFAULT_MAX_FEE_RATE,
  SHANNONS_PER_CKB,
  TESTNET_VAULT_DEPLOYMENT,
  createDevnetClient,
  type AutopayNetwork,
  type DevnetSystemScriptsInput,
  type Hex,
  type VaultOffer,
} from "@autopay/sdk";
import { KeeperEngine } from "./engine.js";

function requireEnv(name: string): string {
  const val = process.env[name]?.trim();
  if (!val) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return val;
}

function parseHexKey(name: string, required: boolean): Hex | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) {
    if (required) throw new Error(`Missing required environment variable: ${name}`);
    return undefined;
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error(`${name} must be a 32-byte 0x-prefixed hex key`);
  }
  return raw as Hex;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      [
        "Usage: node dist/cli.js [--once]",
        "",
        "Options:",
        "  --once    Run exactly one poll cycle and exit (for GitHub Actions / cron).",
        "            Also enabled via KEEPER_ONCE=true.",
        "  --help    Show this help message.",
      ].join("\n"),
    );
    return;
  }

  const runOnce =
    args.includes("--once") ||
    process.env["KEEPER_ONCE"]?.trim().toLowerCase() === "true";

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

  const feePrivKey = parseHexKey("FEE_PRIVKEY", true)!;
  const providerPrivKey = parseHexKey("PROVIDER_PRIVKEY", false);

  const feeSigner = new ccc.SignerCkbPrivateKey(client, feePrivKey);
  const providerSigner = providerPrivKey
    ? new ccc.SignerCkbPrivateKey(client, providerPrivKey)
    : undefined;

  let providerLock: ccc.Script;
  if (process.env["PROVIDER_LOCK_JSON"]) {
    providerLock = ccc.Script.from(JSON.parse(process.env["PROVIDER_LOCK_JSON"]) as ccc.ScriptLike);
  } else if (process.env["PROVIDER_ADDRESS"]) {
    providerLock = (await ccc.Address.fromString(process.env["PROVIDER_ADDRESS"], client)).script;
  } else if (providerSigner) {
    providerLock = (await providerSigner.getRecommendedAddressObj()).script;
  } else {
    throw new Error(
      "Must specify PROVIDER_ADDRESS, PROVIDER_LOCK_JSON, or PROVIDER_PRIVKEY",
    );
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

  const parseSafeIntEnv = (name: string, defaultVal: number, min: number): number => {
    const raw = process.env[name]?.trim();
    if (!raw) return defaultVal;
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < min) {
      throw new Error(`${name} must be a safe integer >= ${min}, got "${raw}"`);
    }
    return parsed;
  };

  const parseBigIntEnv = (name: string, defaultVal: bigint, min: bigint): bigint => {
    const raw = process.env[name]?.trim();
    if (!raw) return defaultVal;
    const parsed = BigInt(raw);
    if (parsed < min) {
      throw new Error(`${name} must be >= ${min.toString()}, got "${raw}"`);
    }
    return parsed;
  };

  const engine = new KeeperEngine({
    client,
    offer,
    feeSigner,
    ...(providerSigner ? { providerSigner } : {}),
    network,
    proposalLeadBlocks: parseBigIntEnv("PROPOSAL_LEAD_BLOCKS", 3n, 0n),
    feeRate: parseBigIntEnv("FEE_RATE", DEFAULT_FEE_RATE, 1n),
    maxFeeRate: parseBigIntEnv("MAX_FEE_RATE", DEFAULT_MAX_FEE_RATE, 1n),
    pollIntervalMs: parseSafeIntEnv("POLL_INTERVAL_MS", 10_000, 1),
    maxFallbackCkbPerCycle:
      parseBigIntEnv("MAX_FALLBACK_CKB_PER_CYCLE", 300n, 0n) * SHANNONS_PER_CKB,
    maxFallbackCkbPerHour:
      parseBigIntEnv("MAX_FALLBACK_CKB_PER_HOUR", 1_000n, 0n) * SHANNONS_PER_CKB,
    maxClosesPerCycle: parseSafeIntEnv("MAX_CLOSES_PER_CYCLE", 5, 0),
    maxClosesPerHour: parseSafeIntEnv("MAX_CLOSES_PER_HOUR", 30, 0),
    allowShortPeriodDevnet: network === "devnet",
  });

  process.on("SIGINT", () => engine.stop());
  process.on("SIGTERM", () => engine.stop());

  if (runOnce) {
    await engine.initialize();
    const summary = await engine.runPollCycle();
    console.log(
      JSON.stringify(
        {
          level: "info",
          event: "keeper_once_complete",
          tip: summary.tip,
          scanned: summary.scanned,
          due: summary.due,
          collected: summary.collected,
          closed: summary.closed,
          skipped: summary.skipped,
          errors: summary.errors,
          outcomes: summary.outcomes,
        },
        (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v),
      ),
    );
    return;
  }

  await engine.start();
}

main().catch((err) => {
  console.error(
    JSON.stringify({
      level: "fatal",
      event: "keeper_startup_failed",
      message: err instanceof Error ? err.message : String(err),
    }),
  );
  process.exitCode = 1;
});
