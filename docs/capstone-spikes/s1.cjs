// Spike S1: what does a CKB node say about an input whose relative `since` is not yet met,
// and at exactly which tip does the same tx get accepted? Also: invalid since flags.
// Runs against an ISOLATED scratch chain on 127.0.0.1:38114 (not the user's devnet).
const { ccc } = require(require("path").resolve(__dirname, "../../week-4/src/ccc-next-app/node_modules/@ckb-ccc/core"));

const RPC = "http://127.0.0.1:38114";
const KEY = "0x6109170b275a09ad54877b82f7d9930f88cab5717d484fb4741ae9d1dd078cd6"; // offckb public devnet key #0
const N = 10n; // relative block count

const sys = require(require("path").resolve(__dirname, "../../week-5/src/simple-lock/deployment/system-scripts.json")).devnet;
const K = ccc.KnownScript;
const client = new ccc.ClientPublicTestnet({
  url: RPC,
  scripts: {
    [K.Secp256k1Blake160]: sys.secp256k1_blake160_sighash_all.script,
    [K.Secp256k1Multisig]: sys.secp256k1_blake160_multisig_all.script,
    [K.NervosDao]: sys.dao.script,
    [K.AnyoneCanPay]: sys.anyone_can_pay.script,
    [K.OmniLock]: sys.omnilock.script,
    [K.XUdt]: sys.xudt.script,
  },
});
const signer = new ccc.SignerCkbPrivateKey(client, KEY);
const rpc = async (method, params = []) =>
  (await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }) })).json());
const tip = async () => BigInt((await rpc("get_tip_block_number")).result);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function committedBlock(txHash) {
  for (;;) {
    const r = (await rpc("get_transaction", [txHash])).result;
    if (r?.tx_status?.status === "committed") return BigInt(r.tx_status.block_number);
    await wait(300);
  }
}

(async () => {
  const { script: lock } = await signer.getRecommendedAddressObj();

  // 1. Fresh cell (index 0 of tx1) owned by key #0.
  const tx1 = ccc.Transaction.from({ outputs: [{ capacity: ccc.fixedPointFrom(200), lock }] });
  console.log("lock", lock.args); console.log("bal", await client.getBalanceSingle(lock)); await tx1.completeInputsByCapacity(signer); console.log("inputs", tx1.inputs.length);
  await tx1.completeFeeBy(signer, 1000);
  const h1 = await signer.sendTransaction(tx1);
  const base = await committedBlock(h1);
  console.log(`tx1 ${h1} committed in block ${base}`);
  const outPoint = { txHash: h1, index: 0 };

  // 2a. Invalid flags: reserved bits 60..56 set (0x1f << 56) on a relative block since.
  const bad = ccc.Transaction.from({
    inputs: [{ previousOutput: outPoint, since: (1n << 63n) | (1n << 56n) | N }],
    outputs: [{ capacity: ccc.fixedPointFrom("199.9999"), lock }],
  });
  try { await signer.sendTransaction(bad); console.log("BAD-FLAGS: accepted (unexpected)"); }
  catch (e) { console.log(`BAD-FLAGS rejected at tip ${await tip()}: ${e.message ?? e}`); }

  // 2b. Relative block since = N, retried until accepted.
  const since = ccc.Since.from({ relative: "relative", metric: "blockNumber", value: N }).toNum();
  console.log(`since = 0x${since.toString(16)}`);
  let last = -1n;
  for (;;) {
    const t = await tip();
    if (t === last) { await wait(200); continue; }
    last = t;
    const tx2 = ccc.Transaction.from({
      inputs: [{ previousOutput: outPoint, since }],
      outputs: [{ capacity: ccc.fixedPointFrom("199.9999"), lock }],
    });
    try {
      const h2 = await signer.sendTransaction(tx2);
      const c = await committedBlock(h2);
      console.log(`ACCEPTED at tip ${t} (tip-base=${t - base}); committed in block ${c} (commit-base=${c - base})`);
      break;
    } catch (e) {
      console.log(`tip ${t} (tip-base=${t - base}) rejected: ${e.message ?? e}`);
    }
  }
})().catch((e) => { console.error("FATAL", e); process.exit(1); });
