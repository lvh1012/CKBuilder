import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ccc } from "@ckb-ccc/core";
import {
  SHANNONS_PER_CKB,
  TransactionRejectedError,
  VAULT_CKB_RESERVE_SHANNONS,
  buildCanonicalAuthMessage,
  cancel,
  close,
  collect,
  createDevnetClient,
  createVault,
  encodeAutopayAuthHeader,
  getCellsRaw,
  issueXudtToken,
  listVaultsByOwner,
  rawRpcRequest,
  topUp,
  waitForCommitAndIndexer,
  type DevnetSystemScriptsInput,
  type Hex,
  type VaultOffer,
} from "@autopay/sdk";
import { KeeperEngine } from "@autopay/keeper";
import { createDemoApiServer, validateDemoApiConfig } from "@autopay/demo-api";

const execFileAsync = promisify(execFile);

const ROOT_DIR = path.resolve(__dirname, "..");
const BINARY_PATH = path.join(ROOT_DIR, "build", "release", "autopay-vault-lock");
const SYSTEM_SCRIPTS_PATH = path.join(ROOT_DIR, "docs", "spikes", "system-scripts.json");
const SPIKE_CHAIN_DIR = path.join(ROOT_DIR, "docs", "spikes", "chain");
const RESCUE_CLI_BIN = path.join(ROOT_DIR, "packages", "sdk", "dist", "rescue-cli.js");
const OFFCKB_DATA_DIR = path.join(os.homedir(), ".local", "share", "offckb-nodejs");
const CKB_BIN = path.join(OFFCKB_DATA_DIR, "bins", "0.208.0", "ckb");

// Well-known public offckb devnet genesis keys (test-only)
const GENESIS_KEY_1 =
  "0x6109170b275a09ad54877b82f7d9930f88cab5717d484fb4741ae9d1dd078cd6" as Hex;
const GENESIS_KEY_2 =
  "0x9f315d5a9618a39fdc487c7a67a8581d40b045bd7a42d83648ca80ef3b2cb4a1" as Hex;
const GENESIS_KEY_3 =
  "0x59ddda57ba06d6e9c5fa9040bdb98b4b098c2fce6520d39f51bc5e825364697a" as Hex;

// Fresh deterministic devnet-only test actor keys (funded in beforeAll)
const OWNER2_KEY =
  "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as Hex;
const CLOSER_KEY =
  "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as Hex;
const EVM_OWNER_KEY =
  "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" as Hex;

const SILENT_LOGGER = { info: () => {}, warn: () => {}, error: () => {} };

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function keccak256(bytes: Uint8Array): Hex {
  return new ccc.HasherKeecak256().update(bytes).digest() as Hex;
}

function eip191Hash(message: string | ccc.BytesLike): Hex {
  const msgBytes =
    typeof message === "string" ? ccc.bytesFrom(message, "utf8") : ccc.bytesFrom(message);
  const prefix = ccc.bytesFrom(`\x19Ethereum Signed Message:\n${msgBytes.length}`, "utf8");
  const full = new Uint8Array(prefix.length + msgBytes.length);
  full.set(prefix, 0);
  full.set(msgBytes, prefix.length);
  return keccak256(full);
}

/**
 * Real cryptographic SignerEvm subclass capable of signing both EIP-191 HTTP 402 login messages
 * AND real on-chain OmniLock 0x12 transactions on devnet!
 */
class LocalEvmPrivateKeySigner extends ccc.SignerEvm {
  readonly evmAddress: Hex;
  private readonly privKey: Hex;

  constructor(client: ccc.Client, privKey: Hex) {
    super(client);
    this.privKey = privKey;
    const ecdh = crypto.createECDH("secp256k1");
    ecdh.setPrivateKey(Buffer.from(privKey.slice(2), "hex"));
    const uncompressed = ecdh.getPublicKey();
    this.evmAddress = ("0x" + keccak256(uncompressed.subarray(1)).slice(-40)) as Hex;
  }

  async getEvmAccount(): Promise<string> {
    return this.evmAddress;
  }

  async connect(): Promise<void> {}

  async isConnected(): Promise<boolean> {
    return true;
  }

  async signMessageRaw(message: string | ccc.BytesLike): Promise<Hex> {
    const digest = eip191Hash(message);
    const sigBytes = new Uint8Array(
      ccc.bytesFrom(ccc.signMessageSecp256k1(digest, this.privKey)),
    );
    sigBytes[64] = (sigBytes[64] ?? 0) + 27;
    return ccc.hexFrom(sigBytes) as Hex;
  }
}

async function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.once("listening", () => {
      srv.close(() => resolve(true));
    });
    srv.listen(port, "127.0.0.1");
  });
}

async function findThreeFreePorts(): Promise<number> {
  const baseStart = 41_100 + Math.floor(Math.random() * 5_000);
  for (let p = baseStart; p < baseStart + 500; p += 3) {
    if ((await isPortFree(p)) && (await isPortFree(p + 1)) && (await isPortFree(p + 2))) {
      return p;
    }
  }
  throw new Error("Unable to find 3 free contiguous localhost ports for ephemeral devnet");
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

async function startEphemeralDevnet(): Promise<EphemeralChain> {
  if (!fs.existsSync(CKB_BIN)) {
    throw new Error(`CKB 0.208.0 binary not found at ${CKB_BIN}`);
  }
  const rpcPort = await findThreeFreePorts();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "autopay-jest-devnet-"));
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
  const nodeProc = spawn(CKB_BIN, ["run", "-C", tmpDir, "--indexer"], { stdio: "ignore" });
  procs.push(nodeProc);

  const rpcUrl = `http://127.0.0.1:${rpcPort}`;
  const deadline = Date.now() + 30_000;
  while (!(await isRpcReady(rpcUrl))) {
    if (Date.now() > deadline) {
      nodeProc.kill("SIGKILL");
      throw new Error(`Timed out waiting for ephemeral CKB node at ${rpcUrl}`);
    }
    await sleep(250);
  }

  const minerProc = spawn(CKB_BIN, ["miner", "-C", tmpDir], { stdio: "ignore" });
  procs.push(minerProc);

  while (Date.now() < deadline) {
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "get_tip_block_number", params: [] }),
    });
    const body = (await res.json()) as { result?: string };
    if (body.result && BigInt(body.result) >= 2n) break;
    await sleep(250);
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

async function waitUntilTip(
  client: ccc.Client,
  targetBlock: bigint,
  timeoutMs = 60_000,
): Promise<bigint> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const tip = await client.getTip();
    if (tip >= targetBlock) return tip;
    if (Date.now() > deadline) {
      throw new Error(
        `Timed out waiting for tip >= ${targetBlock.toString()} (current ${tip.toString()})`,
      );
    }
    await sleep(300);
  }
}

async function getXudtBalanceAtLock(
  client: ccc.Client,
  lock: ccc.Script,
  tokenType: ccc.Script,
): Promise<bigint> {
  const page = await getCellsRaw(
    client,
    {
      script: lock,
      scriptType: "lock",
      scriptSearchMode: "exact",
      filter: { script: tokenType },
      withData: true,
    },
    "asc",
    100,
  );
  let total = 0n;
  for (const rec of page.cells) {
    if (rec.cell.cellOutput.type?.eq(tokenType)) {
      const b = ccc.bytesFrom(rec.cell.outputData);
      if (b.length >= 16) total += ccc.numFromBytes(b.slice(0, 16));
    }
  }
  return total;
}

async function sendPlainCkb(
  from: ccc.Signer,
  recipients: Array<{ lock: ccc.Script; capacity: bigint }>,
): Promise<Hex> {
  const tx = ccc.Transaction.from({
    outputs: recipients.map((r) => ({ lock: r.lock, capacity: r.capacity })),
    outputsData: recipients.map(() => "0x"),
  });
  await tx.completeInputsByCapacity(from);
  await tx.completeFeeBy(from, 2_000n);
  const signed = await from.signTransaction(tx as unknown as ccc.TransactionLike);
  const txHash = (await from.client.sendTransaction(
    signed as unknown as ccc.TransactionLike,
  )) as Hex;
  await waitForCommitAndIndexer(from.client, txHash, { timeoutMs: 60_000, pollMs: 300 });
  return txHash;
}

describe("CKB Autopay Vault — Real Devnet E2E Integration Suite (CKB 0.208.0)", () => {
  let ephemeral: EphemeralChain | undefined;
  let rpcUrl: string;
  let client: ccc.ClientPublicTestnet;
  let owner1Signer: ccc.SignerCkbPrivateKey;
  let owner2Signer: ccc.SignerCkbPrivateKey;
  let keeperSigner: ccc.SignerCkbPrivateKey;
  let providerSigner: ccc.SignerCkbPrivateKey;
  let closerSigner: ccc.SignerCkbPrivateKey;
  let evmOwnerSigner: LocalEvmPrivateKeySigner;

  let owner1Lock: ccc.Script;
  let owner2Lock: ccc.Script;
  let providerLock: ccc.Script;
  let evmOwnerLock: ccc.Script;

  let vaultCodeHash: Hex;
  let vaultDepTxHash: Hex;
  let vaultCodeCellDep: ccc.CellDep;

  beforeAll(async () => {
    if (!fs.existsSync(BINARY_PATH)) {
      const res = spawnSync("make", ["build"], { cwd: ROOT_DIR, stdio: "inherit" });
      if (res.status !== 0 || !fs.existsSync(BINARY_PATH)) {
        throw new Error("Failed to compile build/release/autopay-vault-lock");
      }
    }
    const binary = new Uint8Array(fs.readFileSync(BINARY_PATH));

    const externalRpc = process.env["DEVNET_RPC_URL"]?.trim();
    if (externalRpc && (await isRpcReady(externalRpc))) {
      rpcUrl = externalRpc;
    } else {
      ephemeral = await startEphemeralDevnet();
      rpcUrl = ephemeral.rpcUrl;
    }

    const sysJson = JSON.parse(
      fs.readFileSync(SYSTEM_SCRIPTS_PATH, "utf8"),
    ) as DevnetSystemScriptsInput;
    client = createDevnetClient(rpcUrl, sysJson);

    owner1Signer = new ccc.SignerCkbPrivateKey(client, GENESIS_KEY_1);
    keeperSigner = new ccc.SignerCkbPrivateKey(client, GENESIS_KEY_2);
    providerSigner = new ccc.SignerCkbPrivateKey(client, GENESIS_KEY_3);
    owner2Signer = new ccc.SignerCkbPrivateKey(client, OWNER2_KEY);
    closerSigner = new ccc.SignerCkbPrivateKey(client, CLOSER_KEY);
    evmOwnerSigner = new LocalEvmPrivateKeySigner(client, EVM_OWNER_KEY);

    owner1Lock = (await owner1Signer.getRecommendedAddressObj()).script;
    owner2Lock = (await owner2Signer.getRecommendedAddressObj()).script;
    providerLock = (await providerSigner.getRecommendedAddressObj()).script;
    evmOwnerLock = (await evmOwnerSigner.getRecommendedAddressObj()).script;
    const closerLock = (await closerSigner.getRecommendedAddressObj()).script;

    // 1. Deploy autopay-vault-lock (data2, type === null)
    vaultCodeHash = ccc.hashCkb(binary) as Hex;
    const deployTx = ccc.Transaction.from({
      outputs: [{ lock: owner1Lock }],
      outputsData: [ccc.hexFrom(binary)],
    });
    await deployTx.completeInputsByCapacity(owner1Signer);
    await deployTx.completeFeeBy(owner1Signer, 2_000n);
    const signedDeploy = await owner1Signer.signTransaction(
      deployTx as unknown as ccc.TransactionLike,
    );
    vaultDepTxHash = (await client.sendTransaction(
      signedDeploy as unknown as ccc.TransactionLike,
    )) as Hex;
    await waitForCommitAndIndexer(client, vaultDepTxHash, { timeoutMs: 60_000, pollMs: 300 });
    const deployedTxRes = await client.getTransactionNoCache(vaultDepTxHash);
    expect(deployedTxRes?.transaction.outputs[0]?.type).toBeUndefined();
    vaultCodeCellDep = ccc.CellDep.from({
      outPoint: { txHash: vaultDepTxHash, index: 0 },
      depType: "code",
    });

    // 2. Fund owner2, closer, and evmOwner (OmniLock 0x12) with multiple plain-CKB cells
    await sendPlainCkb(owner1Signer, [
      { lock: owner2Lock, capacity: 5_000n * SHANNONS_PER_CKB },
      { lock: owner2Lock, capacity: 5_000n * SHANNONS_PER_CKB },
      { lock: closerLock, capacity: 2_000n * SHANNONS_PER_CKB },
      { lock: evmOwnerLock, capacity: 2_000n * SHANNONS_PER_CKB },
      { lock: evmOwnerLock, capacity: 2_000n * SHANNONS_PER_CKB },
    ]);
  }, 120_000);

  afterAll(async () => {
    if (ephemeral) {
      await ephemeral.stop();
    }
  }, 30_000);

  // =========================================================================
  // E2E 1: CKB mode createVault -> early Immature -> mature collect -> cancel
  // =========================================================================
  test("1. CKB lifecycle: createVault -> early collect rejected Immature -> mature collect >= base+N -> cancel", async () => {
    const periodBlocks = 8n;
    const amount = 61n * SHANNONS_PER_CKB;
    const offer: VaultOffer = {
      offerId: "e2e-ckb-lifecycle",
      providerLock,
      tokenType: null,
      amount,
      periodBlocks,
      vaultCodeHash,
      vaultHashType: "data2",
      vaultCodeCellDep,
    };

    const createRes = await createVault(owner1Signer, {
      offer,
      depositAmount: VAULT_CKB_RESERVE_SHANNONS + 2n * amount,
      allowShortPeriodDevnet: true,
    });
    const { blockNumber: baseBlock } = await waitForCommitAndIndexer(client, createRes.txHash, {
      timeoutMs: 60_000,
      pollMs: 300,
    });

    const vaults = [];
    for await (const v of listVaultsByOwner(
      client,
      { codeHash: vaultCodeHash, hashType: "data2" },
      owner1Lock.hash() as Hex,
    )) {
      vaults.push(v);
    }
    const vaultCell = vaults.find((v) => v.cell.outPoint.txHash === createRes.txHash)!.cell;

    // Early collect at tip < base + N - 3 MUST be rejected by real CKB node with Immature!
    const tipNow = await client.getTip();
    expect(tipNow).toBeLessThan(baseBlock + periodBlocks - 3n);
    await expect(
      collect(keeperSigner, {
        vaultCell,
        providerLock,
        vaultCodeCellDep,
      }),
    ).rejects.toThrow(/Immature/i);

    await client.cache.clear();

    // Wait until tip >= base + N - 3 -> collect commits in block >= base + N!
    await waitUntilTip(client, baseBlock + periodBlocks - 3n);
    const colRes = await collect(keeperSigner, {
      vaultCell,
      providerLock,
      vaultCodeCellDep,
    });
    const { blockNumber: collectBlock } = await waitForCommitAndIndexer(client, colRes.txHash, {
      timeoutMs: 60_000,
      pollMs: 300,
    });
    expect(collectBlock).toBeGreaterThanOrEqual(baseBlock + periodBlocks);

    // Owner cancels remaining vault cell cleanly
    const successorVault = (await client.getCell({ txHash: colRes.txHash, index: 0 }))!;
    const cancelRes = await cancel(owner1Signer, [successorVault], { vaultCodeCellDep });
    await waitForCommitAndIndexer(client, cancelRes.txHash, { timeoutMs: 60_000, pollMs: 300 });
  });

  // =========================================================================
  // E2E 2: Two due vaults collected sequentially by KeeperEngine (no UTXO conflict)
  // =========================================================================
  test("2. KeeperEngine collects two due CKB vaults sequentially without UTXO conflict", async () => {
    const periodBlocks = 7n;
    const amount = 62n * SHANNONS_PER_CKB;
    const offer: VaultOffer = {
      offerId: "e2e-two-due",
      providerLock,
      tokenType: null,
      amount,
      periodBlocks,
      vaultCodeHash,
      vaultHashType: "data2",
      vaultCodeCellDep,
    };

    const [c1, c2] = await Promise.all([
      createVault(owner1Signer, {
        offer,
        depositAmount: VAULT_CKB_RESERVE_SHANNONS + 2n * amount,
        allowShortPeriodDevnet: true,
      }),
      createVault(owner2Signer, {
        offer,
        depositAmount: VAULT_CKB_RESERVE_SHANNONS + 2n * amount,
        allowShortPeriodDevnet: true,
      }),
    ]);
    const [b1, b2] = await Promise.all([
      waitForCommitAndIndexer(client, c1.txHash, { timeoutMs: 60_000, pollMs: 300 }),
      waitForCommitAndIndexer(client, c2.txHash, { timeoutMs: 60_000, pollMs: 300 }),
    ]);

    const maxBase = b1.blockNumber > b2.blockNumber ? b1.blockNumber : b2.blockNumber;
    await waitUntilTip(client, maxBase + periodBlocks - 3n);

    const keeper = new KeeperEngine({
      client,
      offer,
      feeSigner: keeperSigner,
      proposalLeadBlocks: 3n,
      waitTimeoutMs: 60_000,
      waitPollMs: 300,
      allowShortPeriodDevnet: true,
      logger: SILENT_LOGGER,
    });
    const summary = await keeper.runPollCycle();
    expect(summary.collected).toBe(2);
    expect(summary.errors).toBe(0);

    // Cleanup both successor vaults
    for (const out of summary.outcomes) {
      const cell = (await client.getCell({ txHash: out.txHash!, index: 0 }))!;
      const signer =
        cell.cellOutput.lock.args.toLowerCase().includes(owner1Lock.hash().slice(2).toLowerCase())
          ? owner1Signer
          : owner2Signer;
      const can = await cancel(signer, [cell], { vaultCodeCellDep });
      await waitForCommitAndIndexer(client, can.txHash, { timeoutMs: 60_000, pollMs: 300 });
    }
  });

  // =========================================================================
  // E2E 3: RBF recovery — owner RBF cancel replaces pending keeper collect, Keeper clears cache & collects next vault
  // =========================================================================
  test("3. RBF recovery: owner RBF cancel replaces pending keeper collect -> Keeper clears cache and collects second vault", async () => {
    const periodBlocks = 7n;
    const amount = 63n * SHANNONS_PER_CKB;
    const offer: VaultOffer = {
      offerId: "e2e-rbf-recovery",
      providerLock,
      tokenType: null,
      amount,
      periodBlocks,
      vaultCodeHash,
      vaultHashType: "data2",
      vaultCodeCellDep,
    };

    const c1 = await createVault(owner1Signer, {
      offer,
      depositAmount: VAULT_CKB_RESERVE_SHANNONS + 2n * amount,
      allowShortPeriodDevnet: true,
    });
    const c2 = await createVault(owner2Signer, {
      offer,
      depositAmount: VAULT_CKB_RESERVE_SHANNONS + 2n * amount,
      allowShortPeriodDevnet: true,
    });
    const [b1, b2] = await Promise.all([
      waitForCommitAndIndexer(client, c1.txHash, { timeoutMs: 60_000, pollMs: 300 }),
      waitForCommitAndIndexer(client, c2.txHash, { timeoutMs: 60_000, pollMs: 300 }),
    ]);

    const maxBase = b1.blockNumber > b2.blockNumber ? b1.blockNumber : b2.blockNumber;
    // Wait right up to maturity so collect can enter mempool cleanly
    await waitUntilTip(client, maxBase + periodBlocks - 2n);

    const vaultA = (await client.getCell({ txHash: c1.txHash, index: 0 }))!;

    // Keeper broadcasts low-fee collect for vaultA (poisons keeperSigner's client.cache with pending fee cell + vaultA)
    const pendingCollect = await collect(keeperSigner, {
      vaultCell: vaultA,
      providerLock,
      vaultCodeCellDep,
      feeRate: 1_000n,
    });

    // Owner immediately RBF-replaces it with high-fee cancel (min_rbf_rate = 1_500 -> 25_000 wins!)
    let rbfSucceeded = false;
    try {
      const rbfCancel = await cancel(owner1Signer, [vaultA], {
        vaultCodeCellDep,
        feeRate: 25_000n,
      });
      await waitForCommitAndIndexer(client, rbfCancel.txHash, { timeoutMs: 60_000, pollMs: 300 });
      rbfSucceeded = true;

      // Verify raw get_transaction confirms Keeper's collect was rejected (CKB returns transaction: null)
      // AND S1 fix: waitForCommitAndIndexer IMMEDIATELY throws TransactionRejectedError!
      const rawRes = await rawRpcRequest<{
        transaction: unknown;
        tx_status?: { status?: string };
      }>(client, "get_transaction", [pendingCollect.txHash]);
      expect(rawRes?.tx_status?.status).toBe("rejected");
      const t0 = Date.now();
      await expect(
        waitForCommitAndIndexer(client, pendingCollect.txHash, {
          timeoutMs: 30_000,
          pollMs: 5_000,
        }),
      ).rejects.toBeInstanceOf(TransactionRejectedError);
      expect(Date.now() - t0).toBeLessThan(2_000);
    } catch {
      // If block mined fast before cancel entered mempool, wait for collect and cancel successor instead
      await waitForCommitAndIndexer(client, pendingCollect.txHash, { timeoutMs: 60_000, pollMs: 300 });
      const succ = (await client.getCell({ txHash: pendingCollect.txHash, index: 0 }))!;
      const can = await cancel(owner1Signer, [succ], { vaultCodeCellDep });
      await waitForCommitAndIndexer(client, can.txHash, { timeoutMs: 60_000, pollMs: 300 });
    }

    // Track cache.clear() invocation on KeeperEngine recovery
    let cacheClears = 0;
    const origClear = client.cache.clear.bind(client.cache);
    client.cache.clear = async () => {
      cacheClears += 1;
      return origClear();
    };

    try {
      const keeper = new KeeperEngine({
        client,
        offer,
        feeSigner: keeperSigner,
        proposalLeadBlocks: 3n,
        waitTimeoutMs: 60_000,
        waitPollMs: 300,
        allowShortPeriodDevnet: true,
        logger: SILENT_LOGGER,
      });
      const summary = await keeper.runPollCycle();
      expect(cacheClears).toBeGreaterThanOrEqual(1);
      // Keeper recovers cleanly (even after RBF cache poisoning) and collects vaultB!
      expect(summary.collected).toBe(1);
      expect(summary.errors).toBe(0);
      expect(rbfSucceeded || summary.collected === 1).toBe(true);

      // Cleanup vaultB successor
      const succB = (await client.getCell({ txHash: summary.outcomes[0]!.txHash!, index: 0 }))!;
      const canB = await cancel(owner2Signer, [succB], { vaultCodeCellDep });
      await waitForCommitAndIndexer(client, canB.txHash, { timeoutMs: 60_000, pollMs: 300 });
    } finally {
      client.cache.clear = origClear;
    }
  });

  // =========================================================================
  // E2E 4: topUp resets relative since clock (Immature) AND demo-api does NOT extend access past Bp + N + G
  // =========================================================================
  test("4. topUp clock reset: collect after topUp is Immature and demo-api does NOT extend access window past Bp + N + G", async () => {
    const periodBlocks = 8n;
    const graceBlocks = 4n; // N + G = 12
    const amount = 64n * SHANNONS_PER_CKB;
    const offer: VaultOffer = {
      offerId: "e2e-topup-clock",
      providerLock,
      tokenType: null,
      amount,
      periodBlocks,
      vaultCodeHash,
      vaultHashType: "data2",
      vaultCodeCellDep,
    };

    const apiConfig = await validateDemoApiConfig(client, {
      origin: "http://127.0.0.1:4024",
      corsOrigins: ["http://localhost:3000"],
      hmacSecret: crypto.randomBytes(32).toString("hex"),
      offer,
      graceBlocks,
      minConfirmations: 0n,
      allowShortPeriodDevnet: true,
    });
    const apiServer = createDemoApiServer({ client, config: apiConfig });
    await new Promise<void>((r) => apiServer.listen(0, "127.0.0.1", r));
    const apiBase = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`;

    try {
      // Create vault at Bp
      const createRes = await createVault(owner1Signer, {
        offer,
        depositAmount: VAULT_CKB_RESERVE_SHANNONS + 2n * amount,
        allowShortPeriodDevnet: true,
      });
      const { blockNumber: bp } = await waitForCommitAndIndexer(client, createRes.txHash, {
        timeoutMs: 60_000,
        pollMs: 300,
      });

      // Login via CkbSecp256k1 -> 200 OK with expiresAtBlock = Bp + 12
      const ch = (await (await fetch(`${apiBase}/premium`)).json()) as {
        origin: string;
        offer: { offerId: string };
        challenge: { nonce: string; expiresAt: string };
      };
      const sig = await owner1Signer.signMessage(
        buildCanonicalAuthMessage({
          origin: ch.origin,
          offerId: ch.offer.offerId,
          nonce: ch.challenge.nonce,
          expiresAt: ch.challenge.expiresAt,
        }),
      );
      const r200 = await fetch(`${apiBase}/premium`, {
        headers: {
          "X-Autopay-Auth": encodeAutopayAuthHeader({
            nonce: ch.challenge.nonce,
            signature: sig.signature,
            identity: sig.identity,
            signType: sig.signType,
          }),
        },
      });
      expect(r200.status).toBe(200);
      const b200 = (await r200.json()) as {
        sessionToken: string;
        access: { expiresAtBlock: string };
      };
      expect(BigInt(b200.access.expiresAtBlock)).toBe(bp + periodBlocks + graceBlocks);

      // Wait until Bp + 4, then perform topUp at Bt (>= Bp + 5)
      await waitUntilTip(client, bp + 4n);
      const vaultCell = (await client.getCell({ txHash: createRes.txHash, index: 0 }))!;
      const topRes = await topUp(owner1Signer, {
        vaultCell,
        vaultCodeCellDep,
        addAmount: amount,
      });
      const { blockNumber: bt } = await waitForCommitAndIndexer(client, topRes.txHash, {
        timeoutMs: 60_000,
        pollMs: 300,
      });
      expect(bt).toBeGreaterThanOrEqual(bp + 4n);

      // Even though tip >= Bp + N - 3 (would have been due from Bp!), topUp reset the clock to Bt -> Immature!
      const toppedVault = (await client.getCell({ txHash: topRes.txHash, index: 0 }))!;
      const tipAfterTop = await client.getTip();
      expect(tipAfterTop).toBeLessThan(bt + periodBlocks - 3n);
      await expect(
        collect(keeperSigner, {
          vaultCell: toppedVault,
          providerLock,
          vaultCodeCellDep,
        }),
      ).rejects.toThrow(/Immature/i);

      // Demo API STILL grants 200 before Bp + 12 (from original payment Bp)
      if ((await client.getTip()) < bp + periodBlocks + graceBlocks) {
        const rMid = await fetch(`${apiBase}/premium`, {
          headers: { Authorization: `Bearer ${b200.sessionToken}` },
        });
        expect(rMid.status).toBe(200);
      }

      // Wait until tip >= Bp + N + G (still BEFORE Bt + N + G!) -> demo-api MUST expire to 402!
      await waitUntilTip(client, bp + periodBlocks + graceBlocks);
      const rExpired = await fetch(`${apiBase}/premium`, {
        headers: { Authorization: `Bearer ${b200.sessionToken}` },
      });
      expect(rExpired.status).toBe(402);

      // Cleanup topped vault
      const canRes = await cancel(owner1Signer, [toppedVault], { vaultCodeCellDep });
      await waitForCommitAndIndexer(client, canRes.txHash, { timeoutMs: 60_000, pollMs: 300 });
    } finally {
      await new Promise<void>((r) => apiServer.close(() => r()));
    }
  });

  // =========================================================================
  // E2E 5: xUDT mode full lifecycle (issue -> Variant B fallback -> Variant A 2-signer merge skipping T36/fake -> cancel 0-burn -> close Immature then 0-token plain-CKB refund)
  // =========================================================================
  test("5. xUDT lifecycle: issue -> fallback -> 2-signer merge (skipping T36 & fake token) -> cancel 0-burn -> close Immature then 0-token plain-CKB refund", async () => {
    const periodBlocks = 7n;
    const udtAmount = 1_000_000_000n;

    // 1. Issue real token T (36B args) to owner1, fake token to owner2, and prefix-collision T40 to owner1
    const issuedT = await issueXudtToken(owner1Signer, 20n * udtAmount);
    await waitForCommitAndIndexer(client, issuedT.txHash, { timeoutMs: 60_000, pollMs: 300 });
    const tokenT = issuedT.tokenType;

    const issuedFake = await issueXudtToken(owner2Signer, 10n * udtAmount);
    await waitForCommitAndIndexer(client, issuedFake.txHash, { timeoutMs: 60_000, pollMs: 300 });
    const tokenFake = issuedFake.tokenType;

    // Issue prefix-collision xUDT (40B args = tokenT.args + "deadbeef") in owner1 owner mode
    const tokenT40 = ccc.Script.from({
      codeHash: tokenT.codeHash,
      hashType: tokenT.hashType,
      args: `${tokenT.args}deadbeef`,
    });
    const issueT40Tx = ccc.Transaction.from({
      outputs: [{ lock: owner1Lock, type: tokenT40 }],
      outputsData: [ccc.numLeToBytes(5n * udtAmount, 16)],
    });
    await issueT40Tx.addCellDepsOfKnownScripts(client, ccc.KnownScript.XUdt);
    await issueT40Tx.completeInputsByCapacity(owner1Signer);
    await issueT40Tx.completeFeeChangeToLock(owner1Signer, owner1Lock, 2_000n);
    const signedT40 = await owner1Signer.signTransaction(
      issueT40Tx as unknown as ccc.TransactionLike,
    );
    const t40TxHash = (await client.sendTransaction(
      signedT40 as unknown as ccc.TransactionLike,
    )) as Hex;
    await waitForCommitAndIndexer(client, t40TxHash, { timeoutMs: 60_000, pollMs: 300 });

    // Transfer 5 * udtAmount of real token T to owner2 so owner2 can create vault2
    const sendTToOwner2 = ccc.Transaction.from({
      outputs: [{ lock: owner2Lock, type: tokenT }],
      outputsData: [ccc.numLeToBytes(5n * udtAmount, 16)],
    });
    await sendTToOwner2.completeInputsByUdt(owner1Signer, tokenT);
    const inT = await sendTToOwner2.getInputsUdtBalance(client, tokenT);
    const outT = sendTToOwner2.getOutputsUdtBalance(tokenT);
    if (inT > outT) {
      sendTToOwner2.addOutput({ lock: owner1Lock, type: tokenT }, ccc.numLeToBytes(inT - outT, 16));
    }
    await sendTToOwner2.addCellDepsOfKnownScripts(client, ccc.KnownScript.XUdt);
    await sendTToOwner2.completeInputsByCapacity(owner1Signer);
    await sendTToOwner2.completeFeeChangeToLock(owner1Signer, owner1Lock, 2_000n);
    const signedSendT = await owner1Signer.signTransaction(
      sendTToOwner2 as unknown as ccc.TransactionLike,
    );
    const sendTTxHash = (await client.sendTransaction(
      signedSendT as unknown as ccc.TransactionLike,
    )) as Hex;
    await waitForCommitAndIndexer(client, sendTTxHash, { timeoutMs: 60_000, pollMs: 300 });

    const udtOffer: VaultOffer = {
      offerId: "e2e-xudt-v1",
      providerLock,
      tokenType: tokenT,
      amount: udtAmount,
      periodBlocks,
      vaultCodeHash,
      vaultHashType: "data2",
      vaultCodeCellDep,
    };

    // Create vault1 (owner1, token T, 2 charges -> drains to 0 after 2 collects!)
    const v1Create = await createVault(owner1Signer, {
      offer: udtOffer,
      depositAmount: 2n * udtAmount,
      allowShortPeriodDevnet: true,
    });
    await waitForCommitAndIndexer(client, v1Create.txHash, { timeoutMs: 60_000, pollMs: 300 });

    // Create vault2 (owner2, token T, 3 charges -> owner2 will cancel after 1 collect to test 0-burn!)
    const v2Create = await createVault(owner2Signer, {
      offer: udtOffer,
      depositAmount: 3n * udtAmount,
      allowShortPeriodDevnet: true,
    });
    await waitForCommitAndIndexer(client, v2Create.txHash, { timeoutMs: 60_000, pollMs: 300 });

    // Create decoy vaults paying the SAME providerLock: fake token & prefix-collision T40!
    const fakeCreate = await createVault(owner2Signer, {
      offer: { ...udtOffer, offerId: "e2e-fake", tokenType: tokenFake },
      depositAmount: 2n * udtAmount,
      allowShortPeriodDevnet: true,
    });
    const t40Create = await createVault(owner1Signer, {
      offer: { ...udtOffer, offerId: "e2e-t40", tokenType: tokenT40 },
      depositAmount: 2n * udtAmount,
      allowShortPeriodDevnet: true,
    });
    const [bFake, bT40] = await Promise.all([
      waitForCommitAndIndexer(client, fakeCreate.txHash, { timeoutMs: 60_000, pollMs: 300 }),
      waitForCommitAndIndexer(client, t40Create.txHash, { timeoutMs: 60_000, pollMs: 300 }),
    ]);

    // Sweep ALL provider's period-1 token T cells away to owner1 so provider has 0 live T cells -> forces real Variant B fallback on first collect!
    const provTCells = await getCellsRaw(
      client,
      {
        script: providerLock,
        scriptType: "lock",
        scriptSearchMode: "exact",
        filter: { script: tokenT },
        withData: true,
      },
      "asc",
      20,
    );
    const liveProvT = provTCells.cells.filter((r) => r.cell.cellOutput.type?.eq(tokenT));
    if (liveProvT.length > 0) {
      const totalProvT = liveProvT.reduce(
        (acc, r) => acc + ccc.numFromBytes(ccc.bytesFrom(r.cell.outputData).slice(0, 16)),
        0n,
      );
      const sweepTx = ccc.Transaction.from({
        inputs: liveProvT.map((r) => ({
          previousOutput: r.cell.outPoint,
          cellOutput: r.cell.cellOutput,
          outputData: r.cell.outputData,
        })),
        outputs: [{ lock: owner1Lock, type: tokenT }],
        outputsData: [ccc.numLeToBytes(totalProvT, 16)],
      });
      await sweepTx.addCellDepsOfKnownScripts(client, ccc.KnownScript.XUdt);
      await sweepTx.completeFeeBy(providerSigner, 2_000n);
      const signedSweep = await providerSigner.signTransaction(
        sweepTx as unknown as ccc.TransactionLike,
      );
      const sweepHash = (await client.sendTransaction(
        signedSweep as unknown as ccc.TransactionLike,
      )) as Hex;
      await waitForCommitAndIndexer(client, sweepHash, { timeoutMs: 60_000, pollMs: 300 });
    }

    // Wait until all 4 vaults are past maturity!
    const maxCreateBlk = bFake.blockNumber > bT40.blockNumber ? bFake.blockNumber : bT40.blockNumber;
    await waitUntilTip(client, maxCreateBlk + periodBlocks - 3n);

    // Keeper WITH providerSigner:
    // - Must scan ONLY vault1 & vault2 (ignoring vaultFake and vaultT40!)
    // - 1st vault uses xudt-fallback (0 provider T cells exist), creating provider's clean 16B T cell!
    // - 2nd vault immediately sees that clean 16B T cell and uses xudt-merge (2-signer merge)!
    const udtKeeper = new KeeperEngine({
      client,
      offer: udtOffer,
      feeSigner: keeperSigner,
      providerSigner,
      proposalLeadBlocks: 3n,
      waitTimeoutMs: 60_000,
      waitPollMs: 300,
      allowShortPeriodDevnet: true,
      logger: SILENT_LOGGER,
    });
    const cycle1 = await udtKeeper.runPollCycle();
    expect(cycle1.scanned).toBe(2);
    expect(cycle1.collected).toBe(2);
    expect(cycle1.errors).toBe(0);
    expect(cycle1.outcomes.map((o) => o.mode)).toEqual(["xudt-fallback", "xudt-merge"]);

    // Owner2 cancels vault2 (which had 3 charges, 1 collected -> 2 * udtAmount remaining) -> assert 100% preserved (0 burn!)
    const owner2BalBefore = await getXudtBalanceAtLock(client, owner2Lock, tokenT);
    const owner2Vaults = [];
    for await (const v of listVaultsByOwner(
      client,
      { codeHash: vaultCodeHash, hashType: "data2" },
      owner2Lock.hash() as Hex,
    )) {
      if (v.cell.cellOutput.type?.eq(tokenT)) owner2Vaults.push(v.cell);
    }
    expect(owner2Vaults.length).toBe(1);
    const cancelV2 = await cancel(owner2Signer, owner2Vaults, { vaultCodeCellDep });
    await waitForCommitAndIndexer(client, cancelV2.txHash, { timeoutMs: 60_000, pollMs: 300 });
    const owner2BalAfter = await getXudtBalanceAtLock(client, owner2Lock, tokenT);
    expect(owner2BalAfter - owner2BalBefore).toBe(2n * udtAmount);

    // Collect vault1 a 2nd time via xudt-merge -> vault1 now holds 0 tokens!
    const v1Collect1Block = cycle1.outcomes[0]!.blockNumber!;
    await waitUntilTip(client, v1Collect1Block + periodBlocks - 3n);
    const cycle2 = await udtKeeper.runPollCycle();
    expect(cycle2.collected).toBe(1);
    expect(cycle2.outcomes[0]!.mode).toBe("xudt-merge");
    const v1Collect2TxHash = cycle2.outcomes[0]!.txHash!;
    const v1Collect2Block = cycle2.outcomes[0]!.blockNumber!;

    // Verify vault1 has 0 tokens now
    const depletedVault1 = (await client.getCell({ txHash: v1Collect2TxHash, index: 0 }))!;
    expect(ccc.numFromBytes(ccc.bytesFrom(depletedVault1.outputData))).toBe(0n);

    // Early third-party close BEFORE 1 period elapses -> rejected by real CKB node with Immature!
    expect(await client.getTip()).toBeLessThan(v1Collect2Block + periodBlocks - 3n);
    await expect(
      close(closerSigner, {
        vaultCell: depletedVault1,
        vaultCodeCellDep,
      }),
    ).rejects.toThrow(/Immature/i);

    await client.cache.clear();

    // Wait 1 period -> third-party close resolves owner1Lock preimage from createVault tx & refunds 0-token vault as PLAIN EMPTY-DATA CKB!
    await waitUntilTip(client, v1Collect2Block + periodBlocks - 3n);
    const closeRes = await close(closerSigner, {
      vaultCell: depletedVault1,
      vaultCodeCellDep,
    });
    await waitForCommitAndIndexer(client, closeRes.txHash, { timeoutMs: 60_000, pollMs: 300 });
    expect(closeRes.ownerLock.eq(owner1Lock)).toBe(true);
    const refundOut = closeRes.tx.outputs[0]!;
    expect(refundOut.lock.eq(owner1Lock)).toBe(true);
    expect(refundOut.type).toBeUndefined();
    expect(closeRes.tx.outputsData[0]).toBe("0x");
    expect(refundOut.capacity).toBe(depletedVault1.cellOutput.capacity);

    // Cleanup decoy vaults (fakeCreate & t40Create)
    const fakeVault = (await client.getCell({ txHash: fakeCreate.txHash, index: 0 }))!;
    const t40Vault = (await client.getCell({ txHash: t40Create.txHash, index: 0 }))!;
    const cFake = await cancel(owner2Signer, [fakeVault], { vaultCodeCellDep });
    const cT40 = await cancel(owner1Signer, [t40Vault], { vaultCodeCellDep });
    await Promise.all([
      waitForCommitAndIndexer(client, cFake.txHash, { timeoutMs: 60_000, pollMs: 300 }),
      waitForCommitAndIndexer(client, cT40.txHash, { timeoutMs: 60_000, pollMs: 300 }),
    ]);
  });

  // =========================================================================
  // E2E 6: Standalone autopay-rescue CLI subprocess while Keeper is stopped
  // =========================================================================
  test("6. Standalone autopay-rescue CLI reclaims vault funds via --privkey-file while Keeper is stopped", async () => {
    const offer: VaultOffer = {
      offerId: "e2e-rescue-cli",
      providerLock,
      tokenType: null,
      amount: 65n * SHANNONS_PER_CKB,
      periodBlocks: 8n,
      vaultCodeHash,
      vaultHashType: "data2",
      vaultCodeCellDep,
    };

    const createRes = await createVault(owner2Signer, {
      offer,
      depositAmount: VAULT_CKB_RESERVE_SHANNONS + 2n * offer.amount,
      allowShortPeriodDevnet: true,
    });
    await waitForCommitAndIndexer(client, createRes.txHash, { timeoutMs: 60_000, pollMs: 300 });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "autopay-e2e-rescue-"));
    const keyFile = path.join(tmpDir, "owner2.key");
    fs.writeFileSync(keyFile, `${OWNER2_KEY}\n`, { mode: 0o600 });

    try {
      const { stdout } = await execFileAsync(process.execPath, [
        RESCUE_CLI_BIN,
        "--rpc",
        rpcUrl,
        "--network",
        "devnet",
        "--system-scripts",
        SYSTEM_SCRIPTS_PATH,
        "--vault-code",
        vaultCodeHash,
        "--vault-hash-type",
        "data2",
        "--vault-dep-tx",
        vaultDepTxHash,
        "--vault-dep-index",
        "0",
        "--privkey-file",
        keyFile,
      ]);
      expect(stdout).toMatch(/Rescuing 1 vault\(s\)/);
      expect(stdout).toMatch(/Committed and indexed at block/);

      const remaining = [];
      for await (const v of listVaultsByOwner(
        client,
        { codeHash: vaultCodeHash, hashType: "data2" },
        owner2Lock.hash() as Hex,
      )) {
        remaining.push(v);
      }
      expect(remaining.length).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // =========================================================================
  // E2E 7: Full demo-api HTTP 402 flow on real devnet for BOTH CkbSecp256k1 AND MetaMask OmniLock 0x12 (SignerEvm + EvmPersonal)
  // =========================================================================
  test("7. Full demo-api 402 flow on real devnet: CkbSecp256k1 & MetaMask OmniLock 0x12 (SignerEvm + EvmPersonal) -> 200 -> Bearer 200 -> expires to 402", async () => {
    const periodBlocks = 5n;
    const graceBlocks = 3n; // N + G = 8
    const amount = 66n * SHANNONS_PER_CKB;
    const offer: VaultOffer = {
      offerId: "e2e-demo-api-dual-auth",
      providerLock,
      tokenType: null,
      amount,
      periodBlocks,
      vaultCodeHash,
      vaultHashType: "data2",
      vaultCodeCellDep,
    };

    const apiConfig = await validateDemoApiConfig(client, {
      origin: "http://127.0.0.1:4027",
      corsOrigins: ["http://localhost:3000"],
      hmacSecret: crypto.randomBytes(32).toString("hex"),
      offer,
      graceBlocks,
      minConfirmations: 0n,
      allowShortPeriodDevnet: true,
    });
    const apiServer = createDemoApiServer({ client, config: apiConfig });
    await new Promise<void>((r) => apiServer.listen(0, "127.0.0.1", r));
    const apiBase = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`;

    try {
      // 1. Initial GET /premium -> 402
      const r402a = await fetch(`${apiBase}/premium`);
      expect(r402a.status).toBe(402);
      const chCkb = (await r402a.json()) as {
        origin: string;
        offer: { offerId: string };
        challenge: { nonce: string; expiresAt: string };
      };
      const chEvm = (await (await fetch(`${apiBase}/premium`)).json()) as {
        origin: string;
        offer: { offerId: string };
        challenge: { nonce: string; expiresAt: string };
      };

      // 2. Both CkbSecp256k1 owner AND MetaMask OmniLock 0x12 (SignerEvm) create vaults on REAL devnet!
      const ckbCreate = await createVault(owner1Signer, {
        offer,
        depositAmount: VAULT_CKB_RESERVE_SHANNONS + amount,
        allowShortPeriodDevnet: true,
      });
      const evmCreate = await createVault(evmOwnerSigner, {
        offer,
        depositAmount: VAULT_CKB_RESERVE_SHANNONS + amount,
        allowShortPeriodDevnet: true,
      });
      expect(evmCreate.ownerLock.eq(evmOwnerLock)).toBe(true);

      const [bCkb, bEvm] = await Promise.all([
        waitForCommitAndIndexer(client, ckbCreate.txHash, { timeoutMs: 60_000, pollMs: 300 }),
        waitForCommitAndIndexer(client, evmCreate.txHash, { timeoutMs: 60_000, pollMs: 300 }),
      ]);

      // 3. CkbSecp256k1 login -> 200 + Bearer -> 200
      const sigCkb = await owner1Signer.signMessage(
        buildCanonicalAuthMessage({
          origin: chCkb.origin,
          offerId: chCkb.offer.offerId,
          nonce: chCkb.challenge.nonce,
          expiresAt: chCkb.challenge.expiresAt,
        }),
      );
      const resCkb200 = await fetch(`${apiBase}/premium`, {
        headers: {
          "X-Autopay-Auth": encodeAutopayAuthHeader({
            nonce: chCkb.challenge.nonce,
            signature: sigCkb.signature,
            identity: sigCkb.identity,
            signType: sigCkb.signType,
          }),
        },
      });
      expect(resCkb200.status).toBe(200);
      const bodyCkb = (await resCkb200.json()) as { sessionToken: string };
      expect(
        (
          await fetch(`${apiBase}/premium`, {
            headers: { Authorization: `Bearer ${bodyCkb.sessionToken}` },
          })
        ).status,
      ).toBe(200);

      // 4. MetaMask OmniLock 0x12 EvmPersonal login -> 200 + Bearer -> 200!
      const sigEvm = await evmOwnerSigner.signMessage(
        buildCanonicalAuthMessage({
          origin: chEvm.origin,
          offerId: chEvm.offer.offerId,
          nonce: chEvm.challenge.nonce,
          expiresAt: chEvm.challenge.expiresAt,
        }),
      );
      const resEvm200 = await fetch(`${apiBase}/premium`, {
        headers: {
          "X-Autopay-Auth": encodeAutopayAuthHeader({
            nonce: chEvm.challenge.nonce,
            signature: sigEvm.signature,
            identity: sigEvm.identity,
            signType: sigEvm.signType,
          }),
        },
      });
      expect(resEvm200.status).toBe(200);
      const bodyEvm = (await resEvm200.json()) as {
        sessionToken: string;
        access: { ownerLockHash: string };
      };
      expect(bodyEvm.access.ownerLockHash).toBe(evmOwnerLock.hash());
      expect(
        (
          await fetch(`${apiBase}/premium`, {
            headers: { Authorization: `Bearer ${bodyEvm.sessionToken}` },
          })
        ).status,
      ).toBe(200);

      // 5. After N + G blocks (8 blocks), BOTH Bearer tokens expire to 402!
      const maxBlk = bCkb.blockNumber > bEvm.blockNumber ? bCkb.blockNumber : bEvm.blockNumber;
      await waitUntilTip(client, maxBlk + periodBlocks + graceBlocks);
      expect(
        (
          await fetch(`${apiBase}/premium`, {
            headers: { Authorization: `Bearer ${bodyCkb.sessionToken}` },
          })
        ).status,
      ).toBe(402);
      expect(
        (
          await fetch(`${apiBase}/premium`, {
            headers: { Authorization: `Bearer ${bodyEvm.sessionToken}` },
          })
        ).status,
      ).toBe(402);

      // 6. MetaMask OmniLock 0x12 owner cancels their vault on real devnet too!
      const evmVault = (await client.getCell({ txHash: evmCreate.txHash, index: 0 }))!;
      const evmCancel = await cancel(evmOwnerSigner, [evmVault], { vaultCodeCellDep });
      await waitForCommitAndIndexer(client, evmCancel.txHash, { timeoutMs: 60_000, pollMs: 300 });
    } finally {
      await new Promise<void>((r) => apiServer.close(() => r()));
    }
  });
});
