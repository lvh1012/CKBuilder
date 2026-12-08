// Spike: reproduce Review 5 off-chain findings against the installed @ckb-ccc/core 1.24.0
// (no network / no chain needed).
const assert = require("node:assert/strict");
const { ccc } = require("../../week-4/src/ccc-next-app/node_modules/@ckb-ccc/core");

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

(async () => {
  await testClientCacheMemoryPoisoningAndClear();
  testBlockRangeClampingAndNumToHex();
  testSharedPaymentCancelCreateGuard();
})();
