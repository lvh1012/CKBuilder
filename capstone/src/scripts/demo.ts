#!/usr/bin/env tsx
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ccc } from "@ckb-ccc/core";
import {
  SHANNONS_PER_CKB,
  VAULT_CKB_RESERVE_SHANNONS,
  buildCanonicalAuthMessage,
  cancel,
  createDevnetClient,
  createVault,
  encodeAutopayAuthHeader,
  issueXudtToken,
  listVaultsByOwner,
  waitForCommitAndIndexer,
  type DevnetSystemScriptsInput,
  type Hex,
  type VaultOffer,
} from "@autopay/sdk";
import { KeeperEngine } from "@autopay/keeper";
import { createDemoApiServer, validateDemoApiConfig } from "@autopay/demo-api";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const BINARY_PATH = path.join(ROOT_DIR, "build", "release", "autopay-vault-lock");
const SYSTEM_SCRIPTS_PATH = path.join(ROOT_DIR, "docs", "spikes", "system-scripts.json");
const SPIKE_CHAIN_DIR = path.join(ROOT_DIR, "docs", "spikes", "chain");
const OFFCKB_DATA_DIR = path.join(os.homedir(), ".local", "share", "offckb-nodejs");
const CKB_BIN = path.join(OFFCKB_DATA_DIR, "bins", "0.208.0", "ckb");

// Standard public offckb devnet genesis accounts (well-known test-only devnet keys)
const DEVNET_OWNER_KEY =
  "0x6109170b275a09ad54877b82f7d9930f88cab5717d484fb4741ae9d1dd078cd6" as Hex;
const DEVNET_KEEPER_KEY =
  "0x9f315d5a9618a39fdc487c7a67a8581d40b045bd7a42d83648ca80ef3b2cb4a1" as Hex;
const DEVNET_PROVIDER_KEY =
  "0x59ddda57ba06d6e9c5fa9040bdb98b4b098c2fce6520d39f51bc5e825364697a" as Hex;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function isRpcReady(rpcUrl: string): Promise<boolean> {
  try {
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "get_tip_block_number", params: [] }),
    });
    if (!res.ok) return false;
    const body = (await res.json()) as { result?: string };
    return typeof body.result === "string";
  } catch {
    return false;
  }
}

interface EphemeralChain {
  rpcUrl: string;
  stop: () => Promise<void>;
}

async function startEphemeralDevnet(rpcPort = 38114): Promise<EphemeralChain> {
  if (!fs.existsSync(CKB_BIN)) {
    throw new Error(`CKB binary not found at ${CKB_BIN}. Install offckb or set DEVNET_RPC_URL.`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "autopay-demo-chain-"));
  fs.cpSync(path.join(OFFCKB_DATA_DIR, "devnet", "specs"), path.join(tmpDir, "specs"), {
    recursive: true,
  });
  fs.copyFileSync(
    path.join(OFFCKB_DATA_DIR, "devnet", "default.db-options"),
    path.join(tmpDir, "default.db-options"),
  );

  const ckbToml = fs
    .readFileSync(path.join(SPIKE_CHAIN_DIR, "ckb.toml"), "utf8")
    .replaceAll("38114", String(rpcPort))
    .replaceAll("38115", String(rpcPort + 1))
    .replaceAll("38116", String(rpcPort + 2));
  const minerToml = fs
    .readFileSync(path.join(SPIKE_CHAIN_DIR, "ckb-miner.toml"), "utf8")
    .replaceAll("38114", String(rpcPort));

  fs.writeFileSync(path.join(tmpDir, "ckb.toml"), ckbToml);
  fs.writeFileSync(path.join(tmpDir, "ckb-miner.toml"), minerToml);

  const procs: ChildProcess[] = [];
  const nodeProc = spawn(CKB_BIN, ["run", "-C", tmpDir, "--indexer"], {
    stdio: "ignore",
  });
  procs.push(nodeProc);

  const rpcUrl = `http://127.0.0.1:${rpcPort}`;
  const deadline = Date.now() + 30_000;
  while (!(await isRpcReady(rpcUrl))) {
    if (Date.now() > deadline) {
      nodeProc.kill("SIGKILL");
      throw new Error(`Timed out waiting for ephemeral CKB node at ${rpcUrl}`);
    }
    await sleep(300);
  }

  const minerProc = spawn(CKB_BIN, ["miner", "-C", tmpDir], {
    stdio: "ignore",
  });
  procs.push(minerProc);

  // Wait until at least block 2 is mined so indexer is active.
  while (Date.now() < deadline) {
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "get_tip_block_number", params: [] }),
    });
    const body = (await res.json()) as { result?: string };
    if (body.result && BigInt(body.result) >= 2n) break;
    await sleep(300);
  }

  return {
    rpcUrl,
    stop: async () => {
      for (const p of procs) {
        if (!p.killed) p.kill("SIGTERM");
      }
      await sleep(500);
      for (const p of procs) {
        if (!p.killed) p.kill("SIGKILL");
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function ensureContractBinary(): Uint8Array {
  if (!fs.existsSync(BINARY_PATH)) {
    console.log("[demo] Building release autopay-vault-lock binary via `make build`...");
    const res = spawnSync("make", ["build"], { cwd: ROOT_DIR, stdio: "inherit" });
    if (res.status !== 0 || !fs.existsSync(BINARY_PATH)) {
      throw new Error("Failed to build build/release/autopay-vault-lock");
    }
  }
  return new Uint8Array(fs.readFileSync(BINARY_PATH));
}

async function deployVaultBinaryData2(
  deployer: ccc.Signer,
  binary: Uint8Array,
): Promise<{ codeHash: Hex; cellDep: ccc.CellDep; txHash: Hex }> {
  const codeHash = ccc.hashCkb(binary) as Hex;
  const deployerLock = (await deployer.getRecommendedAddressObj()).script;

  const tx = ccc.Transaction.from({
    outputs: [{ lock: deployerLock }],
    outputsData: [ccc.hexFrom(binary)],
  });
  await tx.completeInputsByCapacity(deployer);
  await tx.completeFeeBy(deployer, 2_000n);
  const signed = await deployer.signTransaction(tx as unknown as ccc.TransactionLike);
  const txHash = (await deployer.client.sendTransaction(
    signed as unknown as ccc.TransactionLike,
  )) as Hex;

  const { blockNumber } = await waitForCommitAndIndexer(deployer.client, txHash, {
    timeoutMs: 60_000,
    pollMs: 500,
  });

  // Decision 8 check: deployed code cell MUST NOT have a type script.
  const deployed = await deployer.client.getTransactionNoCache(txHash);
  assert.equal(deployed?.transaction.outputs[0]?.type, undefined, "Code cell must have type === null");

  console.log(
    `[demo] Deployed autopay-vault-lock (data2, type=null) tx=${txHash} block=${blockNumber.toString()} codeHash=${codeHash}`,
  );

  return {
    codeHash,
    txHash,
    cellDep: ccc.CellDep.from({
      outPoint: { txHash, index: 0 },
      depType: "code",
    }),
  };
}

async function waitUntilTip(client: ccc.Client, targetBlock: bigint, timeoutMs = 60_000): Promise<bigint> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const tip = await client.getTip();
    if (tip >= targetBlock) return tip;
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for tip >= ${targetBlock.toString()} (current ${tip.toString()})`);
    }
    await sleep(500);
  }
}

async function main(): Promise<void> {
  const binary = ensureContractBinary();
  const externalRpc = process.env["DEVNET_RPC_URL"]?.trim();
  let ephemeral: EphemeralChain | undefined;
  let rpcUrl: string;

  if (externalRpc && (await isRpcReady(externalRpc))) {
    rpcUrl = externalRpc;
    console.log(`[demo] Using existing devnet at ${rpcUrl}`);
  } else {
    const port = Number(process.env["DEVNET_PORT"] ?? "38114");
    console.log(`[demo] Starting ephemeral isolated CKB 0.208.0 devnet on port ${port}...`);
    ephemeral = await startEphemeralDevnet(port);
    rpcUrl = ephemeral.rpcUrl;
  }

  let apiServer: ReturnType<typeof createDemoApiServer> | undefined;
  try {
    const sysJson = JSON.parse(
      fs.readFileSync(SYSTEM_SCRIPTS_PATH, "utf8"),
    ) as DevnetSystemScriptsInput;
    const client = createDevnetClient(rpcUrl, sysJson);

    const ownerSigner = new ccc.SignerCkbPrivateKey(client, DEVNET_OWNER_KEY);
    const keeperSigner = new ccc.SignerCkbPrivateKey(client, DEVNET_KEEPER_KEY);
    const providerSigner = new ccc.SignerCkbPrivateKey(client, DEVNET_PROVIDER_KEY);

    const ownerLock = (await ownerSigner.getRecommendedAddressObj()).script;
    const providerLock = (await providerSigner.getRecommendedAddressObj()).script;

    const deployed = await deployVaultBinaryData2(ownerSigner, binary);

    // =========================================================================
    // PART 1: Full CKB Lifecycle (402 -> createVault -> 200 -> collect -> Bearer -> cancel)
    // =========================================================================
    const ckbPeriodBlocks = 6n;
    const ckbGraceBlocks = 3n;
    const ckbChargeAmount = 61n * SHANNONS_PER_CKB;

    const ckbOffer: VaultOffer = {
      offerId: "demo-ckb-v1",
      providerLock,
      tokenType: null,
      amount: ckbChargeAmount,
      periodBlocks: ckbPeriodBlocks,
      vaultCodeHash: deployed.codeHash,
      vaultHashType: "data2",
      vaultCodeCellDep: deployed.cellDep,
    };

    const hmacSecret = crypto.randomBytes(32).toString("hex");
    const apiConfig = await validateDemoApiConfig(client, {
      origin: "http://127.0.0.1:4020",
      corsOrigins: ["http://localhost:3000"],
      hmacSecret,
      offer: ckbOffer,
      graceBlocks: ckbGraceBlocks,
      minConfirmations: 0n,
      allowShortPeriodDevnet: true,
    });

    apiServer = createDemoApiServer({ client, config: apiConfig });
    await new Promise<void>((resolve) => apiServer!.listen(0, "127.0.0.1", resolve));
    const port = (apiServer.address() as AddressInfo).port;
    const apiBase = `http://127.0.0.1:${port}`;
    console.log(`[demo] Demo API listening on ${apiBase}`);

    // 1.1 GET /premium without auth -> 402
    const r402 = await fetch(`${apiBase}/premium`);
    assert.equal(r402.status, 402, "Expected 402 before vault creation");
    const b402 = (await r402.json()) as {
      origin: string;
      offer: { offerId: string };
      challenge: { nonce: string; expiresAt: string };
    };
    console.log(`[demo][CKB] 1. GET /premium -> 402 (nonce=${b402.challenge.nonce.slice(0, 12)}...)`);

    // 1.2 createVault (2 charges + 129 CKB reserve inside vault + 1 immediate Period-1 payout)
    const createRes = await createVault(ownerSigner, {
      offer: ckbOffer,
      depositAmount: VAULT_CKB_RESERVE_SHANNONS + 2n * ckbChargeAmount,
      allowShortPeriodDevnet: true,
    });
    const { blockNumber: createBlock } = await waitForCommitAndIndexer(client, createRes.txHash, {
      timeoutMs: 60_000,
      pollMs: 500,
    });
    console.log(
      `[demo][CKB] 2. createVault committed & indexed tx=${createRes.txHash} block=${createBlock.toString()}`,
    );

    // 1.3 GET /premium signed with CkbSecp256k1 -> 200 + sessionToken
    const canonicalMsg = buildCanonicalAuthMessage({
      origin: b402.origin,
      offerId: b402.offer.offerId,
      nonce: b402.challenge.nonce,
      expiresAt: b402.challenge.expiresAt,
    });
    const sig = await ownerSigner.signMessage(canonicalMsg);
    const authHeader = encodeAutopayAuthHeader({
      nonce: b402.challenge.nonce,
      signature: sig.signature,
      identity: sig.identity,
      signType: sig.signType,
    });
    const r200 = await fetch(`${apiBase}/premium`, {
      headers: { "X-Autopay-Auth": authHeader },
    });
    assert.equal(r200.status, 200, "Expected 200 after createVault Period-1 payment");
    const b200 = (await r200.json()) as {
      sessionToken: string;
      access: { lastPaymentTxHash: string; expiresAtBlock: string };
    };
    assert.equal(b200.access.lastPaymentTxHash, createRes.txHash);
    console.log(
      `[demo][CKB] 3. GET /premium (CkbSecp256k1) -> 200 OK (expiresAtBlock=${b200.access.expiresAtBlock})`,
    );

    // 1.4 Wait until due (base + N - 3) -> Keeper collect
    await waitUntilTip(client, createBlock + ckbPeriodBlocks - 3n);
    const ckbKeeper = new KeeperEngine({
      client,
      offer: ckbOffer,
      feeSigner: keeperSigner,
      proposalLeadBlocks: 3n,
      waitTimeoutMs: 60_000,
      waitPollMs: 500,
      allowShortPeriodDevnet: true,
      logger: { info: () => {}, warn: () => {}, error: (e, d) => console.error(e, d) },
    });
    const ckbCycle = await ckbKeeper.runPollCycle();
    assert.equal(ckbCycle.collected, 1, "Expected Keeper to collect 1 CKB vault");
    const collectTxHash = ckbCycle.outcomes[0]?.txHash;
    console.log(`[demo][CKB] 4. Keeper collect committed tx=${collectTxHash}`);

    // 1.5 GET /premium with Bearer sessionToken -> 200 OK reflecting new collect tx
    const rBearer = await fetch(`${apiBase}/premium`, {
      headers: { Authorization: `Bearer ${b200.sessionToken}` },
    });
    assert.equal(rBearer.status, 200, "Expected 200 via Bearer token after collect");
    const bBearer = (await rBearer.json()) as {
      access: { lastPaymentTxHash: string; expiresAtBlock: string };
    };
    assert.equal(bBearer.access.lastPaymentTxHash, collectTxHash);
    console.log(
      `[demo][CKB] 5. GET /premium (Bearer) -> 200 OK (lastPaymentTx=${bBearer.access.lastPaymentTxHash.slice(0, 14)}...)`,
    );

    // 1.6 Owner cancels CKB vault
    const ownedCkbVaults = [];
    for await (const v of listVaultsByOwner(
      client,
      { codeHash: deployed.codeHash, hashType: "data2" },
      ownerLock.hash() as Hex,
    )) {
      ownedCkbVaults.push(v.cell);
    }
    assert.equal(ownedCkbVaults.length, 1);
    const cancelRes = await cancel(ownerSigner, ownedCkbVaults, {
      vaultCodeCellDep: deployed.cellDep,
    });
    await waitForCommitAndIndexer(client, cancelRes.txHash, { timeoutMs: 60_000, pollMs: 500 });
    console.log(`[demo][CKB] 6. Owner cancel committed tx=${cancelRes.txHash}`);

    // =========================================================================
    // PART 2: Full xUDT Lifecycle (issue -> create -> fallback collect -> 2-signer merge -> close)
    // =========================================================================
    const udtAmount = 1_000_000_000n;
    const udtPeriodBlocks = 6n;
    const issued = await issueXudtToken(ownerSigner, 10n * udtAmount);
    await waitForCommitAndIndexer(client, issued.txHash, { timeoutMs: 60_000, pollMs: 500 });
    console.log(
      `[demo][xUDT] 1. Issued xUDT token tx=${issued.txHash} typeHash=${issued.tokenType.hash()}`,
    );

    const udtOffer: VaultOffer = {
      offerId: "demo-xudt-v1",
      providerLock,
      tokenType: issued.tokenType,
      amount: udtAmount,
      periodBlocks: udtPeriodBlocks,
      vaultCodeHash: deployed.codeHash,
      vaultHashType: "data2",
      vaultCodeCellDep: deployed.cellDep,
    };

    // Deposit exactly 2 charges in vault (so after 2 collects, balance = 0 -> eligible for close!)
    const udtCreate = await createVault(ownerSigner, {
      offer: udtOffer,
      depositAmount: 2n * udtAmount,
      allowShortPeriodDevnet: true,
    });
    const { blockNumber: udtCreateBlock } = await waitForCommitAndIndexer(
      client,
      udtCreate.txHash,
      { timeoutMs: 60_000, pollMs: 500 },
    );
    console.log(
      `[demo][xUDT] 2. createVault (xUDT) committed tx=${udtCreate.txHash} block=${udtCreateBlock.toString()}`,
    );

    // 2.3 Charge #1 via Keeper Variant B (fallback — no providerSigner supplied)
    await waitUntilTip(client, udtCreateBlock + udtPeriodBlocks - 3n);
    const udtFallbackKeeper = new KeeperEngine({
      client,
      offer: udtOffer,
      feeSigner: keeperSigner,
      proposalLeadBlocks: 3n,
      waitTimeoutMs: 60_000,
      waitPollMs: 500,
      allowShortPeriodDevnet: true,
      logger: { info: () => {}, warn: () => {}, error: (e, d) => console.error(e, d) },
    });
    const udtCycle1 = await udtFallbackKeeper.runPollCycle();
    assert.equal(udtCycle1.collected, 1);
    assert.equal(udtCycle1.outcomes[0]?.mode, "xudt-fallback");
    const udtCollect1Block = udtCycle1.outcomes[0]!.blockNumber!;
    console.log(
      `[demo][xUDT] 3. Keeper collect #1 (xudt-fallback) committed tx=${udtCycle1.outcomes[0]?.txHash} block=${udtCollect1Block.toString()}`,
    );

    // 2.4 Charge #2 via Keeper Variant A (2-signer merge into provider's clean 16B T cell)
    await waitUntilTip(client, udtCollect1Block + udtPeriodBlocks - 3n);
    const udtMergeKeeper = new KeeperEngine({
      client,
      offer: udtOffer,
      feeSigner: keeperSigner,
      providerSigner,
      proposalLeadBlocks: 3n,
      waitTimeoutMs: 60_000,
      waitPollMs: 500,
      allowShortPeriodDevnet: true,
      logger: { info: () => {}, warn: () => {}, error: (e, d) => console.error(e, d) },
    });
    const udtCycle2 = await udtMergeKeeper.runPollCycle();
    assert.equal(udtCycle2.collected, 1);
    assert.equal(udtCycle2.outcomes[0]?.mode, "xudt-merge");
    const udtCollect2Block = udtCycle2.outcomes[0]!.blockNumber!;
    console.log(
      `[demo][xUDT] 4. Keeper collect #2 (xudt-merge 2-signer) committed tx=${udtCycle2.outcomes[0]?.txHash} block=${udtCollect2Block.toString()}`,
    );

    // 2.5 Vault now has 0 tokens -> wait 1 period -> Keeper executes permissionless close (plain-CKB refund)
    await waitUntilTip(client, udtCollect2Block + udtPeriodBlocks - 3n);
    const udtCloseCycle = await udtMergeKeeper.runPollCycle();
    assert.equal(udtCloseCycle.closed, 1, "Expected Keeper to close depleted 0-token xUDT vault");
    console.log(
      `[demo][xUDT] 5. Keeper permissionless close committed tx=${udtCloseCycle.outcomes[0]?.txHash} (0-token vault -> plain CKB refunded to owner)`,
    );

    console.log("\n=== CKB AUTOPAY VAULT DEMO PASSED (CKB + xUDT FULL LIFECYCLE) ===");
  } finally {
    if (apiServer) {
      await new Promise<void>((resolve) => apiServer!.close(() => resolve()));
    }
    if (ephemeral) {
      await ephemeral.stop();
    }
  }
}

main().catch((err) => {
  console.error("[demo] FAILED:", err);
  process.exitCode = 1;
});
