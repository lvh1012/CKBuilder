import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ccc } from "@ckb-ccc/core";
import {
  TESTNET_VAULT_DEPLOYMENT,
  TransactionRejectedError,
  encodePeriodSince,
} from "@autopay/sdk";
import {
  KeeperEngine,
  classifyKeeperError,
  computeBackoffMs,
} from "../dist/index.js";
import {
  MockCkbChain,
  MockCkbClient,
  SHANNONS,
  TEST_PRIVKEYS,
  makeOffer,
  makeTxHash,
  makeVaultLock,
  makeXudtType,
} from "../../packages/sdk/test/helpers/mock-ckb.mjs";

const SILENT_LOGGER = { info: () => {}, warn: () => {}, error: () => {} };

/**
 * Helper to make MockCkbChain immediately auto-commit every sent tx so waitForCommitAndIndexer resolves instantly.
 */
function enableAutoCommit(chain, commitBlock = 1000n) {
  const origHandle = chain.handleRpc.bind(chain);
  chain.handleRpc = async (method, params) => {
    const res = await origHandle(method, params);
    if (method === "send_transaction") {
      const sentTx = chain.sentTransactions[chain.sentTransactions.length - 1];
      chain.addTransaction(sentTx, {
        txHash: res,
        status: "committed",
        blockNumber: commitBlock,
      });
      if (chain.indexerTipBlockNumber < commitBlock) {
        chain.indexerTipBlockNumber = commitBlock;
      }
      // Remove spent inputs from chain.cells and append new outputs so subsequent vaults in same cycle see fresh UTXOs!
      const spentKeys = new Set(
        sentTx.inputs.map((i) => `${i.previousOutput.txHash.toLowerCase()}:${i.previousOutput.index}`),
      );
      chain.cells = chain.cells.filter(
        (rec) => !spentKeys.has(`${rec.cell.outPoint.txHash.toLowerCase()}:${rec.cell.outPoint.index}`),
      );
      sentTx.outputs.forEach((out, idx) => {
        chain.addCell({
          capacity: out.capacity,
          lock: out.lock,
          type: out.type,
          outputData: sentTx.outputsData[idx] ?? "0x",
          txHash: res,
          index: BigInt(idx),
          blockNumber: commitBlock,
        });
      });
    }
    return res;
  };
}

// ============================================================================
// 1. Startup guards
// ============================================================================
describe("keeper 1: startup guards (Decision 7)", () => {
  it("rejects feeLock === providerLock in CKB mode and mismatched providerSigner", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const providerSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);
    const feeSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.fee);
    const otherSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.otherOwner);
    const providerLock = (await providerSigner.getRecommendedAddressObj()).script;

    const ckbOffer = makeOffer({ providerLock, amount: 61n * SHANNONS, periodBlocks: 100n });

    // feeSigner === providerSigner in CKB mode -> rejected at initialize()
    const badCkbKeeper = new KeeperEngine({
      client,
      offer: ckbOffer,
      feeSigner: providerSigner,
      logger: SILENT_LOGGER,
    });
    await assert.rejects(
      () => badCkbKeeper.initialize(),
      /FEE_PRIVKEY lock must differ from providerLock/,
    );

    // Mismatched providerSigner -> rejected
    const badProvSignerKeeper = new KeeperEngine({
      client,
      offer: ckbOffer,
      feeSigner,
      providerSigner: otherSigner,
      logger: SILENT_LOGGER,
    });
    await assert.rejects(
      () => badProvSignerKeeper.initialize(),
      /providerSigner lock .* does not match offer.providerLock/,
    );

    // Short period without allowShortPeriodDevnet -> rejected
    const shortPeriodKeeper = new KeeperEngine({
      client,
      offer: makeOffer({ providerLock, amount: 61n * SHANNONS, periodBlocks: 10n }),
      feeSigner,
      logger: SILENT_LOGGER,
    });
    await assert.rejects(() => shortPeriodKeeper.initialize(), /periodBlocks must be >= 100/);

    // Valid CKB keeper initializes cleanly
    const okKeeper = new KeeperEngine({
      client,
      offer: ckbOffer,
      feeSigner,
      logger: SILENT_LOGGER,
    });
    await okKeeper.initialize();
  });
});

// ============================================================================
// 2. Error classifier & backoff
// ============================================================================
describe("keeper 2: error classifier & exponential backoff", () => {
  it("classifies Immature, VAULT_SPENT vs FEE_CELL_SPENT, OWNER_OR_PEER_CONFLICT vs SELF_CONFLICT, MAX_FEE_RATE_EXCEEDED, TX_REJECTED, RPC_TRANSIENT", () => {
    const vaultTxHash = makeTxHash(0xaaaa);
    const selfFeeTxHash = makeTxHash(0xbbbb);
    const foreignTxHash = makeTxHash(0xcccc);
    const ctx = {
      vaultOutPoint: { txHash: vaultTxHash, index: 0n },
      recentSelfOutPoints: new Set([`${selfFeeTxHash}:0`]),
    };

    const imm = classifyKeeperError(new Error("TransactionFailedToVerify: Immature(header)"), ctx);
    assert.equal(imm.kind, "IMMATURE");
    assert.equal(imm.clearCache, false);
    assert.equal(imm.retryable, true);
    assert.equal(imm.backoff, false);

    const vSpent = classifyKeeperError(
      new Error(`TransactionFailedToResolve: Dead(OutPoint(${vaultTxHash}, 0))`),
      ctx,
    );
    assert.equal(vSpent.kind, "VAULT_SPENT");
    assert.equal(vSpent.clearCache, true);

    const fSpent = classifyKeeperError(
      new Error(`TransactionFailedToResolve: Unknown(OutPoint(${foreignTxHash}, 1))`),
      ctx,
    );
    assert.equal(fSpent.kind, "FEE_CELL_SPENT");
    assert.equal(fSpent.clearCache, true);

    const selfConf = classifyKeeperError(
      new Error(`PoolRejectedRBF: conflict with ${selfFeeTxHash}`),
      ctx,
    );
    assert.equal(selfConf.kind, "SELF_CONFLICT");
    assert.equal(selfConf.clearCache, true);

    const ownerConf = classifyKeeperError(
      new Error(`PoolRejectedRBF: conflict with ${foreignTxHash}`),
      ctx,
    );
    assert.equal(ownerConf.kind, "OWNER_OR_PEER_CONFLICT");
    assert.equal(ownerConf.clearCache, true);

    const maxFee = classifyKeeperError(new Error("Max fee rate exceeded: 150000 > 100000"), ctx);
    assert.equal(maxFee.kind, "MAX_FEE_RATE_EXCEEDED");
    assert.equal(maxFee.alertOperator, true);
    assert.equal(maxFee.retryable, false);
    assert.equal(maxFee.clearCache, false);

    const rej = classifyKeeperError(new TransactionRejectedError(vaultTxHash, "Dead"), ctx);
    assert.equal(rej.kind, "TX_REJECTED");
    assert.equal(rej.clearCache, true);

    const net = classifyKeeperError(new Error("fetch failed: ECONNREFUSED 127.0.0.1:28114"), ctx);
    assert.equal(net.kind, "RPC_TRANSIENT");
    assert.equal(net.backoff, true);
    assert.equal(net.clearCache, false);

    assert.deepEqual(
      [0, 1, 2, 3, 4, 5, 10].map(computeBackoffMs),
      [0, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000],
    );
  });
});

// ============================================================================
// 3. Vault filtering (T36/fake token, mismatched terms, malformed data)
// ============================================================================
describe("keeper 3: strict vault filtering & malformed-vault resilience", () => {
  it("skips T36 prefix-collision, fake token, mismatched amount/periodSince, bad args & malformed data without crashing", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const owner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.owner);
    const provider = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);
    const fee = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.fee);
    const ownerLock = (await owner.getRecommendedAddressObj()).script;
    const providerLock = (await provider.getRecommendedAddressObj()).script;
    const feeLock = (await fee.getRecommendedAddressObj()).script;

    const tokenT = await makeXudtType(client, 0x11);
    const tokenT36 = ccc.Script.from({
      codeHash: tokenT.codeHash,
      hashType: tokenT.hashType,
      args: `${tokenT.args}abcd`, // shares prefix with T!
    });
    const fakeToken = await makeXudtType(client, 0x99);

    const amount = 1_000n;
    const offer = makeOffer({ providerLock, tokenType: tokenT, amount, periodBlocks: 10n });

    // 1. T36 prefix-collision vault -> ignored at scan
    chain.addCell({
      capacity: 214n * SHANNONS,
      lock: makeVaultLock({ providerLock, ownerLock, amount, periodBlocks: 10n }),
      type: tokenT36,
      outputData: ccc.hexFrom(ccc.numLeToBytes(5_000n, 16)),
      blockNumber: 100n,
    });
    // 2. Fake token vault -> ignored at scan
    chain.addCell({
      capacity: 214n * SHANNONS,
      lock: makeVaultLock({ providerLock, ownerLock, amount, periodBlocks: 10n }),
      type: fakeToken,
      outputData: ccc.hexFrom(ccc.numLeToBytes(5_000n, 16)),
      blockNumber: 100n,
    });
    // 3. Mismatched amount (500n != 1000n) -> ignored at scan
    chain.addCell({
      capacity: 214n * SHANNONS,
      lock: makeVaultLock({ providerLock, ownerLock, amount: 500n, periodBlocks: 10n }),
      type: tokenT,
      outputData: ccc.hexFrom(ccc.numLeToBytes(5_000n, 16)),
      blockNumber: 100n,
    });
    // 4. Mismatched periodBlocks (20n != 10n) -> ignored at scan
    chain.addCell({
      capacity: 214n * SHANNONS,
      lock: makeVaultLock({ providerLock, ownerLock, amount, periodBlocks: 20n }),
      type: tokenT,
      outputData: ccc.hexFrom(ccc.numLeToBytes(5_000n, 16)),
      blockNumber: 100n,
    });
    // 5. Malformed non-88B args -> ignored at scan (no crash)
    chain.addCell({
      capacity: 214n * SHANNONS,
      lock: ccc.Script.from({
        codeHash: TESTNET_VAULT_DEPLOYMENT.codeHash,
        hashType: TESTNET_VAULT_DEPLOYMENT.hashType,
        args: `${providerLock.hash()}deadbeef`,
      }),
      type: tokenT,
      outputData: ccc.hexFrom(ccc.numLeToBytes(5_000n, 16)),
      blockNumber: 100n,
    });
    // 6. Malformed short xUDT data (< 16B) -> skipped safely with DATA_SHORT_OWNER_ONLY
    chain.addCell({
      capacity: 214n * SHANNONS,
      lock: makeVaultLock({ providerLock, ownerLock, amount, periodBlocks: 10n }),
      type: tokenT,
      outputData: "0x1234",
      blockNumber: 100n,
    });
    // 7. Malformed 17B xUDT data with balance >= amount -> skipped safely with MALFORMED_UDT_TAIL_OWNER_ONLY
    chain.addCell({
      capacity: 214n * SHANNONS,
      lock: makeVaultLock({ providerLock, ownerLock, amount, periodBlocks: 10n }),
      type: tokenT,
      outputData: ccc.hexFrom(ccc.numLeToBytes(5_000n, 16)) + "ff",
      blockNumber: 100n,
    });
    // 8. One genuine clean 16B T vault -> collected!
    chain.addCell({
      capacity: 214n * SHANNONS,
      lock: makeVaultLock({ providerLock, ownerLock, amount, periodBlocks: 10n }),
      type: tokenT,
      outputData: ccc.hexFrom(ccc.numLeToBytes(5_000n, 16)),
      blockNumber: 100n,
    });
    chain.addCell({ capacity: 1_000n * SHANNONS, lock: feeLock });
    chain.tipBlockNumber = 110n;
    chain.indexerTipBlockNumber = 110n;
    enableAutoCommit(chain, 111n);

    const keeper = new KeeperEngine({
      client,
      offer,
      feeSigner: fee,
      allowShortPeriodDevnet: true,
      waitPollMs: 5,
      logger: SILENT_LOGGER,
    });
    const summary = await keeper.runPollCycle();

    // Only cells #6, #7, #8 match scan filter; #6 and #7 are safely skipped, #8 is collected!
    assert.equal(summary.scanned, 3);
    assert.equal(summary.due, 3);
    assert.equal(summary.collected, 1);
    assert.equal(summary.skipped, 2);
    assert.equal(summary.errors, 0);
    assert.deepEqual(
      summary.outcomes.filter((o) => o.action === "skipped").map((o) => o.reason),
      ["DATA_SHORT_OWNER_ONLY", "MALFORMED_UDT_TAIL_OWNER_ONLY"],
    );
  });
});

// ============================================================================
// 4. Serialized poll cycle: cache.clear, 2-signer merge vs fallback, budget caps, cached preimage & NO_OWNER_PREIMAGE_ON_CHAIN
// ============================================================================
describe("keeper 4: poll cycle cache hygiene, 2-signer merge vs fallback, budget caps & close preimage", () => {
  it("clears client.cache at idle poll start and on RBF/Unknown(OutPoint)/rejected errors", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const owner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.owner);
    const provider = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);
    const fee = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.fee);
    const ownerLock = (await owner.getRecommendedAddressObj()).script;
    const providerLock = (await provider.getRecommendedAddressObj()).script;
    const feeLock = (await fee.getRecommendedAddressObj()).script;

    const offer = makeOffer({ providerLock, amount: 100n * SHANNONS, periodBlocks: 10n });
    chain.addCell({
      capacity: 329n * SHANNONS,
      lock: makeVaultLock({ providerLock, ownerLock, amount: 100n * SHANNONS, periodBlocks: 10n }),
      blockNumber: 100n,
    });
    chain.addCell({ capacity: 500n * SHANNONS, lock: feeLock });
    chain.tipBlockNumber = 110n;
    chain.indexerTipBlockNumber = 110n;

    let clearCalls = 0;
    const origClear = client.cache.clear.bind(client.cache);
    client.cache.clear = async () => {
      clearCalls += 1;
      return origClear();
    };

    // Simulate RBF conflict on send_transaction
    chain.rpcOverrides.set("send_transaction", async () => {
      throw new Error("PoolRejectedRBF: competing owner cancel tx");
    });

    const keeper = new KeeperEngine({
      client,
      offer,
      feeSigner: fee,
      allowShortPeriodDevnet: true,
      waitPollMs: 5,
      logger: SILENT_LOGGER,
    });
    const summary = await keeper.runPollCycle();

    assert.equal(summary.errors, 1);
    assert.equal(summary.outcomes[0].errorKind, "OWNER_OR_PEER_CONFLICT");
    // 1 clear at idle poll start + 1 clear on RBF error = 2!
    assert.equal(clearCalls, 2);
  });

  it("uses 2-signer xUDT merge (prepareTransaction ordering) when clean provider T cell exists, and enforces fallback & close budget caps + cached preimage / NO_OWNER_PREIMAGE_ON_CHAIN", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const ownerA = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.owner);
    const ownerB = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.otherOwner);
    const provider = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);
    const fee = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.fee);
    const ownerALock = (await ownerA.getRecommendedAddressObj()).script;
    const ownerBLock = (await ownerB.getRecommendedAddressObj()).script;
    const providerLock = (await provider.getRecommendedAddressObj()).script;
    const feeLock = (await fee.getRecommendedAddressObj()).script;

    const tokenT = await makeXudtType(client, 0x55);
    const amount = 1_000n;
    const offer = makeOffer({ providerLock, tokenType: tokenT, amount, periodBlocks: 10n });

    // 1. Test 2-signer Variant A merge when provider has a clean 16B T cell
    chain.addCell({
      capacity: 146n * SHANNONS,
      lock: providerLock,
      type: tokenT,
      outputData: ccc.hexFrom(ccc.numLeToBytes(5_000n, 16)),
      blockNumber: 50n,
    });
    chain.addCell({
      capacity: 214n * SHANNONS,
      lock: makeVaultLock({ providerLock, ownerLock: ownerALock, amount, periodBlocks: 10n }),
      type: tokenT,
      outputData: ccc.hexFrom(ccc.numLeToBytes(3_000n, 16)),
      blockNumber: 100n,
    });
    chain.addCell({ capacity: 1_000n * SHANNONS, lock: feeLock });
    chain.tipBlockNumber = 110n;
    chain.indexerTipBlockNumber = 110n;
    enableAutoCommit(chain, 111n);

    const events = [];
    const origProvPrep = provider.prepareTransaction.bind(provider);
    const origFeePrep = fee.prepareTransaction.bind(fee);
    provider.prepareTransaction = async (tx) => {
      events.push("provider.prepareTransaction");
      return origProvPrep(tx);
    };
    fee.prepareTransaction = async (tx) => {
      if (events[events.length - 1] !== "fee.prepareTransaction") {
        events.push("fee.prepareTransaction");
      }
      return origFeePrep(tx);
    };

    const mergeKeeper = new KeeperEngine({
      client,
      offer,
      feeSigner: fee,
      providerSigner: provider,
      allowShortPeriodDevnet: true,
      waitPollMs: 5,
      logger: SILENT_LOGGER,
    });
    const mergeSummary = await mergeKeeper.runPollCycle();
    assert.equal(mergeSummary.collected, 1);
    assert.equal(mergeSummary.outcomes[0].mode, "xudt-merge");
    assert.deepEqual(events, ["provider.prepareTransaction", "fee.prepareTransaction"]);

    // 2. Test Variant B fallback budget cap (maxFallbackCkbPerCycle = 200 CKB -> 1st fallback ~146 CKB passes, 2nd skipped!)
    const chain2 = new MockCkbChain();
    const client2 = new MockCkbClient(chain2);
    const fee2 = new ccc.SignerCkbPrivateKey(client2, TEST_PRIVKEYS.fee);
    chain2.addCell({
      capacity: 214n * SHANNONS,
      lock: makeVaultLock({ providerLock, ownerLock: ownerALock, amount, periodBlocks: 10n }),
      type: tokenT,
      outputData: ccc.hexFrom(ccc.numLeToBytes(2_000n, 16)),
      blockNumber: 100n,
    });
    chain2.addCell({
      capacity: 214n * SHANNONS,
      lock: makeVaultLock({ providerLock, ownerLock: ownerBLock, amount, periodBlocks: 10n }),
      type: tokenT,
      outputData: ccc.hexFrom(ccc.numLeToBytes(2_000n, 16)),
      blockNumber: 100n,
    });
    chain2.addCell({ capacity: 1_000n * SHANNONS, lock: feeLock });
    chain2.tipBlockNumber = 110n;
    chain2.indexerTipBlockNumber = 110n;
    enableAutoCommit(chain2, 111n);

    const fbKeeper = new KeeperEngine({
      client: client2,
      offer,
      feeSigner: fee2,
      maxFallbackCkbPerCycle: 200n * SHANNONS, // fits 1 fallback (146 CKB), blocks 2nd (292 > 200)
      allowShortPeriodDevnet: true,
      waitPollMs: 5,
      logger: SILENT_LOGGER,
    });
    const fbSummary = await fbKeeper.runPollCycle();
    assert.equal(fbSummary.collected, 1);
    assert.equal(fbSummary.outcomes[0].mode, "xudt-fallback");
    assert.equal(fbSummary.skipped, 1);
    assert.equal(fbSummary.outcomes[1].reason, "FALLBACK_BUDGET_EXCEEDED");

    // 3. Test close budget cap + cached preimage + graceful NO_OWNER_PREIMAGE_ON_CHAIN skip
    const chain3 = new MockCkbChain();
    const client3 = new MockCkbClient(chain3);
    const fee3 = new ccc.SignerCkbPrivateKey(client3, TEST_PRIVKEYS.fee);
    const vaultLockA = makeVaultLock({ providerLock, ownerLock: ownerALock, amount, periodBlocks: 10n });
    const vaultLockB = makeVaultLock({ providerLock, ownerLock: ownerBLock, amount, periodBlocks: 10n });

    // Owner A has on-chain preimage in earliest tx
    chain3.addTransaction(
      {
        outputs: [
          { capacity: 214n * SHANNONS, lock: vaultLockA, type: tokenT },
          { capacity: 100n * SHANNONS, lock: ownerALock },
        ],
        outputsData: [ccc.hexFrom(ccc.numLeToBytes(amount, 16)), "0x"],
      },
      { blockNumber: 90n },
    );
    // Owner B has NO on-chain preimage -> must be gracefully skipped with NO_OWNER_PREIMAGE_ON_CHAIN!
    chain3.addCell({
      capacity: 214n * SHANNONS,
      lock: vaultLockB,
      type: tokenT,
      outputData: ccc.hexFrom(ccc.numLeToBytes(0n, 16)),
      blockNumber: 100n,
    });
    // Three depleted vaults of Owner A; maxClosesPerCycle = 2 -> closes 2 (2nd uses cache!), skips 3rd with CLOSE_BUDGET_EXCEEDED!
    for (let i = 0; i < 3; i++) {
      chain3.addCell({
        capacity: 214n * SHANNONS,
        lock: vaultLockA,
        type: tokenT,
        outputData: ccc.hexFrom(ccc.numLeToBytes(0n, 16)),
        blockNumber: 100n,
      });
    }
    chain3.addCell({ capacity: 1_000n * SHANNONS, lock: feeLock });
    chain3.tipBlockNumber = 110n;
    chain3.indexerTipBlockNumber = 110n;
    enableAutoCommit(chain3, 111n);

    const closeKeeper = new KeeperEngine({
      client: client3,
      offer,
      feeSigner: fee3,
      maxClosesPerCycle: 2,
      allowShortPeriodDevnet: true,
      waitPollMs: 5,
      logger: SILENT_LOGGER,
    });
    const closeSummary = await closeKeeper.runPollCycle();

    assert.equal(closeSummary.closed, 2);
    assert.equal(closeSummary.skipped, 2);
    assert.equal(closeSummary.errors, 0);
    assert.deepEqual(
      closeSummary.outcomes.map((o) => (o.action === "skipped" ? o.reason : o.action)),
      ["NO_OWNER_PREIMAGE_ON_CHAIN", "close", "close", "CLOSE_BUDGET_EXCEEDED"],
    );
    // Owner A's preimage was queried via get_transactions ONLY ONCE (cached for 2nd vault!)
    const ownerAGetTxs = chain3.rpcCalls.filter(
      (c) =>
        c.method === "get_transactions" &&
        c.params[0]?.script?.args?.toLowerCase() === vaultLockA.args.toLowerCase(),
    );
    assert.equal(ownerAGetTxs.length, 1, "expected cached owner_lock preimage on 2nd close");
  });
});

// ============================================================================
// 5. Security hardening regressions (K1, K2, K3, K4)
// ============================================================================
describe("keeper 5: security hardening regressions (K1–K4)", () => {
  it("K1: findCleanProviderTokenCell uses scriptLenRange & paginates past 20+ prefix-collision / overflow cells to page 2 for Variant A merge", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const owner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.owner);
    const provider = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);
    const fee = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.fee);
    const ownerLock = (await owner.getRecommendedAddressObj()).script;
    const providerLock = (await provider.getRecommendedAddressObj()).script;
    const feeLock = (await fee.getRecommendedAddressObj()).script;

    const tokenT = await makeXudtType(client, 0x71);
    const tokenT40 = ccc.Script.from({
      codeHash: tokenT.codeHash,
      hashType: tokenT.hashType,
      args: `${tokenT.args}deadbeef`,
    });
    const MAX_U128 = (1n << 128n) - 1n;
    const amount = 1_000n;
    const offer = makeOffer({ providerLock, tokenType: tokenT, amount, periodBlocks: 10n });

    // Seed 25 prefix-collision T40 cells (rejected by scriptLenRange)
    for (let i = 0; i < 25; i++) {
      chain.addCell({
        capacity: 150n * SHANNONS,
        lock: providerLock,
        type: tokenT40,
        outputData: ccc.hexFrom(ccc.numLeToBytes(0n, 16)),
        blockNumber: 10n + BigInt(i),
      });
    }
    // Seed 52 exact-T cells at MAX_U128 (overflow guard skips all 52 -> forces pagination to page 2!)
    for (let i = 0; i < 52; i++) {
      chain.addCell({
        capacity: 146n * SHANNONS,
        lock: providerLock,
        type: tokenT,
        outputData: ccc.hexFrom(ccc.numLeToBytes(MAX_U128, 16)),
        blockNumber: 40n + BigInt(i),
      });
    }
    // Seed 1 clean mergeable T cell on page 2 (after the 52 overflow cells)
    const cleanProvCell = chain.addCell({
      capacity: 146n * SHANNONS,
      lock: providerLock,
      type: tokenT,
      outputData: ccc.hexFrom(ccc.numLeToBytes(5_000n, 16)),
      blockNumber: 95n,
    });
    // Seed due vault
    chain.addCell({
      capacity: 214n * SHANNONS,
      lock: makeVaultLock({ providerLock, ownerLock, amount, periodBlocks: 10n }),
      type: tokenT,
      outputData: ccc.hexFrom(ccc.numLeToBytes(3_000n, 16)),
      blockNumber: 100n,
    });
    chain.addCell({ capacity: 1_000n * SHANNONS, lock: feeLock });
    chain.tipBlockNumber = 110n;
    chain.indexerTipBlockNumber = 110n;
    enableAutoCommit(chain, 111n);

    const keeper = new KeeperEngine({
      client,
      offer,
      feeSigner: fee,
      providerSigner: provider,
      allowShortPeriodDevnet: true,
      waitPollMs: 5,
      logger: SILENT_LOGGER,
    });
    const summary = await keeper.runPollCycle();
    assert.equal(summary.collected, 1);
    assert.equal(summary.outcomes[0].mode, "xudt-merge");

    // Verify script_len_range was sent AND cursor pagination fetched page 2!
    const provQueries = chain.rpcCalls.filter(
      (c) =>
        c.method === "get_cells" &&
        c.params[0]?.script?.args?.toLowerCase() === providerLock.args.toLowerCase() &&
        c.params[0]?.filter?.script_len_range?.[0] === ccc.numToHex(BigInt(tokenT.occupiedSize)) &&
        c.params[0]?.filter?.script_len_range?.[1] === ccc.numToHex(BigInt(tokenT.occupiedSize + 1)),
    );
    assert.ok(provQueries.length >= 2, "expected paginated provider token cell queries across >= 2 pages");
    assert.ok(
      chain.sentTransactions[0].inputs.some(
        (inp) => inp.previousOutput.txHash === cleanProvCell.outPoint.txHash,
      ),
      "expected clean provider cell from page 2 to be merged",
    );
  });

  it("K2: enforces rolling hourly fallback/close caps across cycles and negative-caches preimageless vaults", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const ownerA = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.owner);
    const ownerB = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.otherOwner);
    const provider = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);
    const fee = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.fee);
    const ownerALock = (await ownerA.getRecommendedAddressObj()).script;
    const ownerBLock = (await ownerB.getRecommendedAddressObj()).script;
    const providerLock = (await provider.getRecommendedAddressObj()).script;
    const feeLock = (await fee.getRecommendedAddressObj()).script;
    const tokenT = await makeXudtType(client, 0x72);
    const amount = 1_000n;
    const offer = makeOffer({ providerLock, tokenType: tokenT, amount, periodBlocks: 10n });

    // Two due vaults, 0 provider cells -> Variant B costs 146 CKB each
    // Per-cycle cap = 200 CKB, rolling hourly cap = 200 CKB: cycle 1 collects 1 (146 CKB), cycle 2 MUST hit HOURLY cap!
    chain.addCell({
      capacity: 214n * SHANNONS,
      lock: makeVaultLock({ providerLock, ownerLock: ownerALock, amount, periodBlocks: 10n }),
      type: tokenT,
      outputData: ccc.hexFrom(ccc.numLeToBytes(3_000n, 16)),
      blockNumber: 100n,
    });
    chain.addCell({
      capacity: 214n * SHANNONS,
      lock: makeVaultLock({ providerLock, ownerLock: ownerBLock, amount, periodBlocks: 10n }),
      type: tokenT,
      outputData: ccc.hexFrom(ccc.numLeToBytes(3_000n, 16)),
      blockNumber: 100n,
    });
    // One preimageless depleted vault -> negative-cached on cycle 1, skipped via cooldown on cycle 2 (0 extra get_transactions!)
    const noPreimageVaultLock = makeVaultLock({
      providerLock,
      ownerLock: feeLock, // distinct owner with no preimage tx
      amount,
      periodBlocks: 10n,
    });
    chain.addCell({
      capacity: 214n * SHANNONS,
      lock: noPreimageVaultLock,
      type: tokenT,
      outputData: ccc.hexFrom(ccc.numLeToBytes(0n, 16)),
      blockNumber: 100n,
    });
    chain.addCell({ capacity: 1_000n * SHANNONS, lock: feeLock });
    chain.tipBlockNumber = 110n;
    chain.indexerTipBlockNumber = 110n;
    enableAutoCommit(chain, 111n);

    let fakeNow = 1_700_000_000_000;
    const keeper = new KeeperEngine({
      client,
      offer,
      feeSigner: fee,
      maxFallbackCkbPerCycle: 200n * SHANNONS,
      maxFallbackCkbPerHour: 200n * SHANNONS,
      negativeCacheTtlMs: 600_000,
      now: () => fakeNow,
      allowShortPeriodDevnet: true,
      waitPollMs: 5,
      logger: SILENT_LOGGER,
    });

    const c1 = await keeper.runPollCycle();
    assert.equal(c1.collected, 1);
    assert.ok(c1.outcomes.some((o) => o.reason === "NO_OWNER_PREIMAGE_ON_CHAIN"));

    // Cycle 2 (10 seconds later): 2nd vault hits hourly fallback cap, AND preimageless vault hits negative-cache cooldown!
    fakeNow += 10_000;
    const getTxCallsBefore = chain.rpcCalls.filter((c) => c.method === "get_transactions").length;
    const c2 = await keeper.runPollCycle();
    const getTxCallsAfter = chain.rpcCalls.filter((c) => c.method === "get_transactions").length;

    assert.equal(c2.collected, 0, "rolling hourly fallback cap must block 2nd fallback within same hour");
    assert.ok(c2.outcomes.some((o) => o.reason === "FALLBACK_BUDGET_EXCEEDED"));
    assert.ok(c2.outcomes.some((o) => o.reason === "NEGATIVE_CACHE_COOLDOWN"));
    assert.equal(getTxCallsAfter, getTxCallsBefore, "negative-cached vault must trigger 0 get_transactions RPCs");
  });

  it("K3: two concurrent runPollCycle() calls serialize cleanly via synchronous cycleRunning mutex", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const owner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.owner);
    const provider = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);
    const fee = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.fee);
    const ownerLock = (await owner.getRecommendedAddressObj()).script;
    const providerLock = (await provider.getRecommendedAddressObj()).script;
    const feeLock = (await fee.getRecommendedAddressObj()).script;
    const offer = makeOffer({ providerLock, amount: 100n * SHANNONS, periodBlocks: 10n });

    chain.addCell({
      capacity: 329n * SHANNONS,
      lock: makeVaultLock({ providerLock, ownerLock, amount: 100n * SHANNONS, periodBlocks: 10n }),
      blockNumber: 100n,
    });
    chain.addCell({ capacity: 1_000n * SHANNONS, lock: feeLock });
    chain.tipBlockNumber = 110n;
    chain.indexerTipBlockNumber = 110n;
    enableAutoCommit(chain, 111n);

    // Slow down get_tip_block_number slightly so 2nd runPollCycle() overlaps BEFORE the first await completes!
    const origGetTip = client.getTip.bind(client);
    client.getTip = async () => {
      await new Promise((r) => setTimeout(r, 25));
      return origGetTip();
    };

    const keeper = new KeeperEngine({
      client,
      offer,
      feeSigner: fee,
      allowShortPeriodDevnet: true,
      waitPollMs: 5,
      logger: SILENT_LOGGER,
    });
    await keeper.initialize();

    const [r1, r2] = await Promise.all([keeper.runPollCycle(), keeper.runPollCycle()]);
    assert.equal(r1.collected + r2.collected, 1, "strictly 1 cycle may execute; 2nd must bail synchronously");
    assert.equal(chain.sentTransactions.length, 1, "must never double-submit");
    assert.equal(r2.scanned, 0);
  });

  it("K4: classifyKeeperError sets clearCache: true on waitForCommitAndIndexer timeouts", () => {
    const commitTimeout = classifyKeeperError(
      new Error("Timed out after 180000ms waiting for transaction 0x1234 to commit (last status: pending)"),
    );
    assert.equal(commitTimeout.kind, "RPC_TRANSIENT");
    assert.equal(commitTimeout.clearCache, true);
    assert.equal(commitTimeout.backoff, true);

    const indexerTimeout = classifyKeeperError(
      new Error("Timed out after 180000ms waiting for indexer tip (100) to reach block 105 for tx 0x1234"),
    );
    assert.equal(indexerTimeout.kind, "RPC_TRANSIENT");
    assert.equal(indexerTimeout.clearCache, true);
  });

  it("CLI --help and --once execute a single poll cycle and exit cleanly (GitHub Actions cron)", async () => {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const http = await import("node:http");
    const path = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const execFileAsync = promisify(execFile);

    const cliPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../dist/cli.js",
    );

    const helpRes = await execFileAsync(process.execPath, [cliPath, "--help"]);
    assert.match(helpRes.stdout, /--once/);
    assert.match(helpRes.stdout, /KEEPER_ONCE=true/);

    // Spin up a lightweight local mock JSON-RPC returning tip=500 and 0 cells
    const rpcServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const parsed = JSON.parse(body);
        const makeResp = (reqObj) => {
          const m = reqObj.method;
          let result = null;
          if (m === "get_tip_block_number") result = "0x1f4";
          else if (m === "get_cells") result = { objects: [], last_cursor: "0x" };
          else if (m === "get_indexer_tip") {
            result = { block_number: "0x1f4", block_hash: `0x${"11".repeat(32)}` };
          }
          return { jsonrpc: "2.0", id: reqObj.id, result };
        };
        const out = Array.isArray(parsed) ? parsed.map(makeResp) : makeResp(parsed);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(out));
      });
    });

    await new Promise((resolve) => rpcServer.listen(0, "127.0.0.1", resolve));
    try {
      const addr = rpcServer.address();
      const rpcUrl = `http://127.0.0.1:${addr.port}`;
      const provClient = new ccc.ClientPublicTestnet({ url: rpcUrl });
      const provSigner = new ccc.SignerCkbPrivateKey(provClient, TEST_PRIVKEYS.provider);
      const provAddr = await provSigner.getRecommendedAddress();

      const { stdout } = await execFileAsync(process.execPath, [cliPath, "--once"], {
        env: {
          ...process.env,
          NETWORK: "testnet",
          RPC_URL: rpcUrl,
          FEE_PRIVKEY: TEST_PRIVKEYS.fee,
          PROVIDER_ADDRESS: provAddr,
          OFFER_AMOUNT: String(61n * SHANNONS),
          OFFER_PERIOD_BLOCKS: "100",
        },
        timeout: 15_000,
      });

      const lines = stdout
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      const doneEvt = lines.find((l) => l.event === "keeper_once_complete");
      assert.ok(doneEvt, "expected keeper_once_complete structured log");
      assert.equal(doneEvt.tip, "500");
      assert.equal(doneEvt.scanned, 0);
      assert.equal(doneEvt.errors, 0);
    } finally {
      await new Promise((resolve) => rpcServer.close(resolve));
    }
  });
});

