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
  const AS = sys.always_success.script;
  const asLock = { codeHash: AS.codeHash, hashType: AS.hashType, args: "0x" };
  const tx1 = ccc.Transaction.from({ outputs: [{ capacity: ccc.fixedPointFrom(200), lock: asLock }] });
  await tx1.completeInputsByCapacity(signer);
  await tx1.completeFeeBy(signer, 1000);
  const h1 = await signer.sendTransaction(tx1);
  const base = await committedBlock(h1);
  console.log(`always_success cell ${h1}:0 in block ${base}`);
  while ((await tip()) < base + 15n) await wait(300);
  const { script: lock } = await signer.getRecommendedAddressObj();
  const raw = (since) => ({
    version: "0x0",
    cell_deps: [{ out_point: { tx_hash: AS.cellDeps[0].cellDep.outPoint.txHash, index: "0x" + AS.cellDeps[0].cellDep.outPoint.index.toString(16) }, dep_type: "code" }],
    header_deps: [],
    inputs: [{ previous_output: { tx_hash: h1, index: "0x0" }, since }],
    outputs: [{ capacity: "0x" + ccc.fixedPointFrom("199.9999").toString(16), lock: { code_hash: lock.codeHash, hash_type: lock.hashType, args: lock.args }, type: null }],
    outputs_data: ["0x"],
    witnesses: [],
  });
  for (const [name, since] of [["reserved-bit-56", "0x810000000000000a"], ["metric-0b11", "0xe00000000000000a"], ["relative-block-10 (valid)", "0x800000000000000a"]]) {
    const r = await rpc("send_transaction", [raw(since), "passthrough"]);
    console.log(`${name} ${since} at tip-base=${(await tip()) - base}:`, r.error ? r.error.message : `ACCEPTED ${r.result}`);
  }
})().catch((e) => { console.error("FATAL", e); process.exit(1); });
