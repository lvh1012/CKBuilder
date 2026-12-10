#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ccc } from "@ckb-ccc/core";
import type { Hex } from "./config.js";
import { DEFAULT_FEE_RATE, SHANNONS_PER_CKB } from "./constants.js";
import {
  TESTNET_VAULT_DEPLOYMENT,
  createDevnetClient,
  type DevnetSystemScriptsInput,
} from "./deployment.js";
import { waitForCommitAndIndexer } from "./rpc.js";
import type { AutopayNetwork } from "./types.js";
import { cancel, listVaultsByOwner, resolveOwnerLockForSigner } from "./vault.js";

export interface RescueCliOptions {
  rpcUrl: string;
  network: AutopayNetwork;
  vaultCodeHash: Hex;
  vaultHashType: ccc.HashType;
  vaultDepTxHash: Hex;
  vaultDepIndex: bigint;
  outpoints: Array<{ txHash: Hex; index: bigint }>;
  privkeyFile?: string;
  systemScriptsFile?: string;
  feeRate: bigint;
  dryRun: boolean;
  wait: boolean;
  help: boolean;
}

export const RESCUE_CLI_HELP = `autopay-rescue — Standalone Owner-Mode emergency vault recovery CLI (Decision 6)

Cancels one or more Autopay Vault cells directly against a CKB RPC node without
contacting any Provider, Keeper, or Demo API.

PREREQUISITE (Owner Mode):
  Your owner_lock address MUST hold at least 1 live plain-CKB cell (>= 61 CKB for
  Secp256k1Blake160, or >= 63 CKB for MetaMask OmniLock 0x12) with no type script
  and empty cell data.

AUTHENTICATION (private key is NEVER accepted via --privkey on argv):
  OWNER_PRIVKEY=<0x...>          Environment variable containing the 32-byte private key
  --privkey-file <path>          Path to a file containing the 32-byte 0x hex private key

OPTIONS:
  --rpc <url>                    CKB JSON-RPC URL (default: https://testnet.ckbapp.dev/ for testnet,
                                 http://127.0.0.1:28114 for devnet)
  --network <devnet|testnet>     Target network (default: testnet)
  --vault-code <0x...>           Vault lock code_hash (default: testnet deployment)
  --vault-hash-type <type>       Vault lock hash_type: data2 | type | data1 | data (default: data2)
  --vault-dep-tx <0x...>         Vault code cellDep tx_hash (default: testnet deployment)
  --vault-dep-index <n>          Vault code cellDep output index (default: 0)
  --outpoint <txHash:index>      Specific vault outpoint to rescue (repeatable).
                                 If omitted, auto-discovers all live vaults for owner_lock_hash.
  --system-scripts <path>        Path to devnet system-scripts.json (required for --network devnet)
  --fee-rate <shannons/KB>       Fee rate in shannons/KB (default: 2000)
  --dry-run                      Build & print rescue transaction summary without broadcasting
  --no-wait                      Do not wait for commit + indexer sync after broadcast
  --help, -h                     Show this help message
`;

function parseOutPointArg(raw: string): { txHash: Hex; index: bigint } {
  const parts = raw.split(":");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`Invalid --outpoint "${raw}": expected <txHash:index>`);
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(parts[0])) {
    throw new Error(`Invalid outpoint txHash "${parts[0]}"`);
  }
  const idx = BigInt(parts[1]);
  if (idx < 0n) {
    throw new Error(`Invalid outpoint index "${parts[1]}"`);
  }
  return { txHash: parts[0].toLowerCase() as Hex, index: idx };
}

export function parseRescueArgs(argv: string[]): RescueCliOptions {
  let network: AutopayNetwork = "testnet";
  let rpcUrl: string | undefined;
  let vaultCodeHash: Hex | undefined;
  let vaultHashType: ccc.HashType = TESTNET_VAULT_DEPLOYMENT.hashType;
  let vaultDepTxHash: Hex | undefined;
  let vaultDepIndex = 0n;
  const outpoints: Array<{ txHash: Hex; index: bigint }> = [];
  let privkeyFile: string | undefined;
  let systemScriptsFile: string | undefined;
  let feeRate = DEFAULT_FEE_RATE;
  let dryRun = false;
  let wait = true;
  let help = false;

  const takeValue = (flag: string, i: number): string => {
    const val = argv[i + 1];
    if (val === undefined || val.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) continue;

    if (arg === "--privkey" || arg.startsWith("--privkey=")) {
      throw new Error(
        "Refusing --privkey on command line (exposes secret in process list). Use OWNER_PRIVKEY env var or --privkey-file <path> instead.",
      );
    }
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--no-wait") {
      wait = false;
    } else if (arg === "--rpc") {
      rpcUrl = takeValue(arg, i++);
    } else if (arg === "--network") {
      const val = takeValue(arg, i++);
      if (val !== "devnet" && val !== "testnet" && val !== "mainnet") {
        throw new Error(`Unsupported --network "${val}"`);
      }
      network = val;
    } else if (arg === "--vault-code") {
      vaultCodeHash = takeValue(arg, i++) as Hex;
    } else if (arg === "--vault-hash-type") {
      vaultHashType = ccc.hashTypeFrom(takeValue(arg, i++));
    } else if (arg === "--vault-dep-tx") {
      vaultDepTxHash = takeValue(arg, i++) as Hex;
    } else if (arg === "--vault-dep-index") {
      vaultDepIndex = BigInt(takeValue(arg, i++));
      if (vaultDepIndex < 0n) {
        throw new Error("--vault-dep-index must be >= 0");
      }
    } else if (arg === "--outpoint") {
      outpoints.push(parseOutPointArg(takeValue(arg, i++)));
    } else if (arg === "--privkey-file") {
      privkeyFile = takeValue(arg, i++);
    } else if (arg === "--system-scripts") {
      systemScriptsFile = takeValue(arg, i++);
    } else if (arg === "--fee-rate") {
      feeRate = BigInt(takeValue(arg, i++));
      if (feeRate <= 0n) {
        throw new Error("--fee-rate must be > 0");
      }
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  const defaultRpc =
    network === "devnet"
      ? "http://127.0.0.1:28114"
      : network === "mainnet"
        ? "https://mainnet.ckbapp.dev/"
        : "https://testnet.ckbapp.dev/";

  return {
    rpcUrl: rpcUrl ?? defaultRpc,
    network,
    vaultCodeHash: vaultCodeHash ?? TESTNET_VAULT_DEPLOYMENT.codeHash,
    vaultHashType,
    vaultDepTxHash:
      vaultDepTxHash ?? (TESTNET_VAULT_DEPLOYMENT.cellDep.outPoint.txHash as Hex),
    vaultDepIndex,
    outpoints,
    ...(privkeyFile !== undefined ? { privkeyFile } : {}),
    ...(systemScriptsFile !== undefined ? { systemScriptsFile } : {}),
    feeRate,
    dryRun,
    wait,
    help,
  };
}

function loadPrivateKey(
  opts: RescueCliOptions,
  env: NodeJS.ProcessEnv,
  warn: (msg: string) => void,
): Hex {
  let raw: string | undefined;
  if (opts.privkeyFile) {
    try {
      const st = fs.statSync(opts.privkeyFile);
      if ((st.mode & 0o077) !== 0) {
        warn(
          `WARNING: private key file ${opts.privkeyFile} has permissive permissions (mode 0${(st.mode & 0o777).toString(8)}); recommend chmod 600.`,
        );
      }
    } catch {
      // readFileSync below will report exact fs error
    }
    raw = fs.readFileSync(opts.privkeyFile, "utf8").trim();
  } else if (env["OWNER_PRIVKEY"]) {
    raw = env["OWNER_PRIVKEY"].trim();
  }
  if (!raw) {
    throw new Error(
      "No owner private key provided. Set OWNER_PRIVKEY env var or pass --privkey-file <path>.",
    );
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error("Owner private key must be a 32-byte 0x-prefixed hex string.");
  }
  return raw as Hex;
}

function createClientForNetwork(opts: RescueCliOptions): ccc.Client {
  if (opts.network === "devnet") {
    if (!opts.systemScriptsFile) {
      throw new Error(
        "--network devnet requires --system-scripts <path-to-system-scripts.json>",
      );
    }
    const sysJson = JSON.parse(
      fs.readFileSync(path.resolve(opts.systemScriptsFile), "utf8"),
    ) as DevnetSystemScriptsInput;
    return createDevnetClient(opts.rpcUrl, sysJson);
  }
  if (opts.network === "mainnet") {
    return ccc.ClientPublicMainnet.open({ urls: [opts.rpcUrl] }).value;
  }
  return ccc.ClientPublicTestnet.open({ urls: [opts.rpcUrl] }).value;
}

export async function runRescueCli(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  io: { log: (msg: string) => void; error: (msg: string) => void } = {
    log: (m) => console.log(m),
    error: (m) => console.error(m),
  },
): Promise<{ txHash?: Hex; rescuedCount: number }> {
  const opts = parseRescueArgs(argv);
  if (opts.help) {
    io.log(RESCUE_CLI_HELP);
    return { rescuedCount: 0 };
  }

  const privKey = loadPrivateKey(opts, env, io.error);
  const client = createClientForNetwork(opts);
  const signer = new ccc.SignerCkbPrivateKey(client, privKey);
  const ownerLock = await resolveOwnerLockForSigner(signer);
  const ownerLockHash = ownerLock.hash() as Hex;

  const vaultCells: ccc.Cell[] = [];
  if (opts.outpoints.length > 0) {
    for (const op of opts.outpoints) {
      const cell = await client.getCellLive(op, true);
      if (!cell) {
        throw new Error(`Live vault cell not found at outpoint ${op.txHash}:${op.index.toString()}`);
      }
      if (
        cell.cellOutput.lock.codeHash.toLowerCase() !== opts.vaultCodeHash.toLowerCase() ||
        cell.cellOutput.lock.hashType !== opts.vaultHashType
      ) {
        throw new Error(
          `Cell at ${op.txHash}:${op.index.toString()} does not match expected vault script (codeHash=${opts.vaultCodeHash}, hashType=${opts.vaultHashType})`,
        );
      }
      vaultCells.push(cell);
    }
  } else {
    for await (const info of listVaultsByOwner(
      client,
      { codeHash: opts.vaultCodeHash, hashType: opts.vaultHashType },
      ownerLockHash,
    )) {
      vaultCells.push(info.cell);
    }
  }

  if (vaultCells.length === 0) {
    io.log(`No live Autopay Vault cells found for ownerLockHash=${ownerLockHash}.`);
    return { rescuedCount: 0 };
  }

  const totalCkb = vaultCells.reduce((acc, c) => acc + c.cellOutput.capacity, 0n);
  io.log(
    `Rescuing ${vaultCells.length} vault(s) totaling ${(Number(totalCkb) / Number(SHANNONS_PER_CKB)).toFixed(4)} CKB for ownerLockHash=${ownerLockHash}...`,
  );

  const result = await cancel(signer, vaultCells, {
    vaultCodeCellDep: {
      outPoint: {
        txHash: opts.vaultDepTxHash,
        index: opts.vaultDepIndex,
      },
      depType: "code",
    },
    feeRate: opts.feeRate,
    dryRun: opts.dryRun,
  });

  for (const w of result.warnings) {
    io.error(`WARNING: ${w}`);
  }

  if (opts.dryRun) {
    io.log(`[dry-run] Rescue tx built (not broadcast): txHash=${result.txHash}`);
    return { txHash: result.txHash, rescuedCount: vaultCells.length };
  }

  io.log(`Rescue tx broadcast: ${result.txHash}`);
  if (opts.network === "testnet") {
    io.log(`Explorer: https://pudge.explorer.nervos.org/transaction/${result.txHash}`);
  }

  if (opts.wait) {
    const { blockNumber } = await waitForCommitAndIndexer(client, result.txHash);
    io.log(`Committed and indexed at block ${blockNumber.toString()}.`);
  }

  return { txHash: result.txHash, rescuedCount: vaultCells.length };
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  runRescueCli(process.argv.slice(2)).catch((err) => {
    console.error(`autopay-rescue error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
