// Spike: reproduce Review 5 off-chain findings against the installed @ckb-ccc/core 1.24.0
// (no network / no chain needed).
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { ccc } = require(require("path").resolve(__dirname, "../../../../week-4/src/ccc-next-app/node_modules/@ckb-ccc/core"));

async function testClientCacheMemoryPoisoningAndClear() {
  const cache = new ccc.ClientCacheMemory();
  const lock = ccc.Script.from({
    codeHash: "0x" + "11".repeat(32),
    hashType: "type",
    args: "0x" + "22".repeat(20),
  });
  const inOutPoint = ccc.OutPoint.from({ txHash: "0x" + "aa".repeat(32), index: 0 });
  const tx = ccc.Transaction.from({
    inputs: [{ previousOutput: inOutPoint }],
    outputs: [{ capacity: ccc.fixedPointFrom(100), lock }],
    outputsData: ["0x"],
  });

  await cache.markTransactions(tx);

  // Spent input is immediately marked unusable, and uncommitted output is immediately usable.
  assert.equal(await cache.isUnusable(inOutPoint), true);
  const found = [];
  for await (const cell of cache.findCells({
    script: lock,
    scriptType: "lock",
    scriptSearchMode: "exact",
  })) {
    found.push(cell);
  }
  assert.equal(found.length, 1);
  assert.equal(found[0].outPoint.txHash, tx.hash());

  // After cache.clear() (recovery after RBF/eviction), orphaned output is gone and input is usable again.
  await cache.clear();
  assert.equal(await cache.isUnusable(inOutPoint), false);
  const afterClear = [];
  for await (const cell of cache.findCells({
    script: lock,
    scriptType: "lock",
    scriptSearchMode: "exact",
  })) {
    afterClear.push(cell);
  }
  assert.equal(afterClear.length, 0);
  console.log("PASS cache: markTransactions marks inputs unusable + outputs usable; clear() recovers");
}

function testBlockRangeClampingAndNumToHex() {
  // CCC numToHex throws on negative bigint (unclamped tip - (N + G) + 1 when tip < N + G).
  assert.throws(() => ccc.numToHex(-1n), /value must be non-negative/);

  // Half-open [start, end) covering (tip - (N + G), tip] = [max(0, tip - (N+G) + 1), tip + 1).
  const blockRangeFor = (tip, n, g) => {
    const window = n + g;
    const start = tip + 1n > window ? tip - window + 1n : 0n;
    const end = tip + 1n;
    return [ccc.numToHex(start), ccc.numToHex(end)];
  };

  assert.deepEqual(blockRangeFor(100n, 10n, 3n), ["0x58", "0x65"]); // [88, 101) => 88..=100
  assert.deepEqual(blockRangeFor(5n, 10n, 3n), ["0x0", "0x6"]);     // [0, 6) => 0..=5 (no underflow)
  console.log("PASS blockRange: numToHex(-1n) throws; clamped half-open [start, tip+1) verified");
}

function testSharedPaymentCancelCreateGuard() {
  const VAULT_CODE = "0x" + "cc".repeat(32);
  const PROVIDER = "0x" + "dd".repeat(32);
  const AMOUNT = 61_0000_0000n;
  const vaultLock = (ownerByte) => ({
    codeHash: VAULT_CODE,
    hashType: "data2",
    args: "0x" + "dd".repeat(32) + ownerByte.repeat(32) + "00".repeat(24),
  });
  const lockEq = (a, b) =>
    a.codeHash === b.codeHash && a.hashType === b.hashType && a.args === b.args;

  // Tightened Decision 9 payment rule (CKB mode):
  // - exactly 1 vault output across all vault codes, matching callerLock with type === null;
  // - 0 vault inputs (create) OR 1 vault input matching callerLock with type === null (collect);
  // - provider net receipt >= AMOUNT on outputs with type === null && data === "0x".
  function isPaymentFor(tx, callerLock) {
    const vaultOuts = tx.outputs.filter((o) => o.lock.codeHash === VAULT_CODE);
    if (vaultOuts.length !== 1 || !lockEq(vaultOuts[0].lock, callerLock) || vaultOuts[0].type !== null) {
      return false;
    }
    const providerOut = tx.outputs.reduce(
      (s, o) => (o.lock.hash === PROVIDER && o.type === null && o.data === "0x" ? s + o.capacity : s),
      0n,
    );
    if (providerOut < AMOUNT) return false; // output-first short-circuit before resolving inputs

    const vaultIns = tx.inputs.filter((i) => i.lock.codeHash === VAULT_CODE);
    if (vaultIns.length > 1) return false;
    if (vaultIns.length === 1 && (!lockEq(vaultIns[0].lock, callerLock) || vaultIns[0].type !== null)) {
      return false;
    }
    const providerIn = tx.inputs.reduce((s, i) => (i.lock.hash === PROVIDER ? s + i.capacity : s), 0n);
    return providerOut - providerIn >= AMOUNT;
  }

  const vaultA = vaultLock("aa");
  const vaultB = vaultLock("bb");

  // Sybil attack tx: cancel vaultA (input) + create vaultB (output) with 1x AMOUNT to provider.
  const sybilTx = {
    inputs: [{ lock: vaultA, type: null, capacity: 200_0000_0000n }],
    outputs: [
      { lock: vaultB, type: null, capacity: 200_0000_0000n, data: "0x" },
      { lock: { hash: PROVIDER }, type: null, capacity: AMOUNT, data: "0x" },
    ],
  };
  assert.equal(isPaymentFor(sybilTx, vaultA), false);
  assert.equal(isPaymentFor(sybilTx, vaultB), false);

  // Legit create for B (0 vault inputs, 1 vault output = B) passes for B only.
  const createB = {
    inputs: [{ lock: { codeHash: "0x99", hashType: "type", args: "0x01" }, type: null, capacity: 300_0000_0000n }],
    outputs: [
      { lock: vaultB, type: null, capacity: 200_0000_0000n, data: "0x" },
      { lock: { hash: PROVIDER }, type: null, capacity: AMOUNT, data: "0x" },
    ],
  };
  assert.equal(isPaymentFor(createB, vaultB), true);
  assert.equal(isPaymentFor(createB, vaultA), false);

  // Non-empty data on CKB payout output is rejected.
  const junkDataPayout = {
    inputs: [],
    outputs: [
      { lock: vaultB, type: null, capacity: 200_0000_0000n, data: "0x" },
      { lock: { hash: PROVIDER }, type: null, capacity: AMOUNT, data: "0x00" },
    ],
  };
  assert.equal(isPaymentFor(junkDataPayout, vaultB), false);

  console.log("PASS decision9: Sybil cancel+create rejected for both A and B; legit create passes; junk-data payout rejected");
}

function testMissingGetIndexerTipAndTimingSafeEqual() {
  const client = new ccc.ClientPublicTestnet();
  assert.equal(client.getIndexerTip, undefined);
  assert.throws(
    () => crypto.timingSafeEqual(Buffer.from("abcd"), Buffer.from("ab")),
    { code: "ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH" },
  );
  console.log("PASS rpc/hmac: ClientPublicTestnet.getIndexerTip is undefined (use raw get_indexer_tip); timingSafeEqual throws on mismatched length");
}

function testTwoSignerMergePrepareOrder() {
  const lock = ccc.Script.from({
    codeHash: "0x" + "11".repeat(32),
    hashType: "type",
    args: "0x" + "22".repeat(20),
  });
  const tx = ccc.Transaction.from({
    inputs: [
      { previousOutput: { txHash: "0x" + "aa".repeat(32), index: 0 } }, // vault
      { previousOutput: { txHash: "0x" + "bb".repeat(32), index: 0 } }, // provider T cell
      { previousOutput: { txHash: "0x" + "cc".repeat(32), index: 0 } }, // fee cell
    ],
    outputs: [
      { capacity: ccc.fixedPointFrom(214), lock },
      { capacity: ccc.fixedPointFrom(146), lock },
    ],
    outputsData: ["0x", "0x"],
    witnesses: ["0x", "0x", ccc.WitnessArgs.from({ lock: "0x" + "00".repeat(65) }).toBytes()],
  });
  const feeWithoutProviderWitness = tx.estimateFee(1000n);
  const hashBeforeCellDep = tx.hash();

  // Simulating providerSigner.prepareTransaction(tx): adds 65-byte WitnessArgs.lock placeholder + cellDep.
  tx.setWitnessArgs(1, ccc.WitnessArgs.from({ lock: "0x" + "00".repeat(65) }));
  const feeWithProviderWitness = tx.estimateFee(1000n);
  assert.ok(feeWithProviderWitness > feeWithoutProviderWitness);

  tx.addCellDeps({ outPoint: { txHash: "0x" + "dd".repeat(32), index: 0 }, depType: "code" });
  assert.notEqual(tx.hash(), hashBeforeCellDep);
  console.log(
    `PASS two-signer merge: adding provider witness raises min fee (${feeWithoutProviderWitness} -> ${feeWithProviderWitness} shannons); adding cellDep changes tx.hash()`,
  );
}

function testOwnerLockPreimageResolution() {
  const ownerLock = ccc.Script.from({
    codeHash: "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8",
    hashType: "type",
    args: "0x" + "33".repeat(20),
  });
  const providerLock = ccc.Script.from({
    codeHash: "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8",
    hashType: "type",
    args: "0x" + "44".repeat(20),
  });
  const feeLock = ccc.Script.from({
    codeHash: "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8",
    hashType: "type",
    args: "0x" + "55".repeat(20),
  });
  const ownerHash = ownerLock.hash();

  const findPreimage = (resolvedTx) =>
    [...resolvedTx.inputLocks, ...resolvedTx.outputLocks].find((s) => s.hash() === ownerHash);

  // Latest collect tx contains only vault, provider, and fee locks (no owner_lock preimage).
  const collectTx = { inputLocks: [providerLock, feeLock], outputLocks: [providerLock, feeLock] };
  assert.equal(findPreimage(collectTx), undefined);

  // Earliest tx (createVault, with explicit plain-CKB owner_lock input) exposes owner_lock even with no change output.
  const createTxNoChange = { inputLocks: [ownerLock], outputLocks: [providerLock] };
  assert.equal(findPreimage(createTxNoChange)?.eq(ownerLock), true);
  console.log("PASS close preimage: collect tx lacks owner_lock; earliest createVault tx with owner_lock input recovers preimage");
}

(async () => {
  await testClientCacheMemoryPoisoningAndClear();
  testBlockRangeClampingAndNumToHex();
  testSharedPaymentCancelCreateGuard();
  testMissingGetIndexerTipAndTimingSafeEqual();
  testTwoSignerMergePrepareOrder();
  testOwnerLockPreimageResolution();
})();
