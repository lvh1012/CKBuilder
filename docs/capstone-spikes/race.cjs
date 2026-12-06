// Spike: what a keeper sees when it races the owner.
// (1) spending a cell that is already consumed, (2) a second conflicting spend while the first is still pending.
// Runs against the ISOLATED scratch chain on 127.0.0.1:38114 (see README.md).
const path = require("path");
const { ccc } = require(path.resolve(__dirname, "../../week-4/src/ccc-next-app/node_modules/@ckb-ccc/core"));
const sys = require(path.resolve(__dirname, "../../week-5/src/simple-lock/deployment/system-scripts.json")).devnet;

const RPC = "http://127.0.0.1:38114";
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
const signer = new ccc.SignerCkbPrivateKey(client, "0x6109170b275a09ad54877b82f7d9930f88cab5717d484fb4741ae9d1dd078cd6"); // offckb public devnet key #0
const rpc = async (m, p = []) => (await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: m, params: p }) })).json());
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function committed(h) { for (;;) { const r = (await rpc("get_transaction", [h])).result; if (r?.tx_status?.status === "committed") return; await wait(300); } }

const AS = sys.always_success.script;
const dep = { out_point: { tx_hash: AS.cellDeps[0].cellDep.outPoint.txHash, index: "0x" + AS.cellDeps[0].cellDep.outPoint.index.toString(16) }, dep_type: "code" };
const rawSpend = (prev, cap, args) => ({
  version: "0x0", cell_deps: [dep], header_deps: [], inputs: [{ previous_output: prev, since: "0x0" }],
  outputs: [{ capacity: "0x" + cap.toString(16), lock: { code_hash: AS.codeHash, hash_type: AS.hashType, args }, type: null }],
  outputs_data: ["0x"], witnesses: [],
});

(async () => {
  // Two always_success cells of 300 CKB each.
  const asLock = { codeHash: AS.codeHash, hashType: AS.hashType, args: "0x" };
  const tx = ccc.Transaction.from({ outputs: [0, 1].map(() => ({ capacity: ccc.fixedPointFrom(300), lock: asLock })) });
  await tx.completeInputsByCapacity(signer);
  await tx.completeFeeBy(signer, 1000);
  const h = await signer.sendTransaction(tx);
  await committed(h);
  const c0 = { tx_hash: h, index: "0x0" }, c1 = { tx_hash: h, index: "0x1" };

  // (1) Consume cell 0, wait for commit, then try to spend it again.
  const r0 = await rpc("send_transaction", [rawSpend(c0, 29_999_000_000n, "0x00"), "passthrough"]);
  await committed(r0.result);
  let r = await rpc("send_transaction", [rawSpend(c0, 29_999_000_000n, "0x01"), "passthrough"]);
  console.log("dead outpoint:", r.error?.message ?? r.result);

  // (2) Two spends of cell 1 back to back, same fee: the second arrives while the first is pending.
  r = await rpc("send_transaction", [rawSpend(c1, 29_999_000_000n, "0x01"), "passthrough"]);
  console.log("first spend:", r.error?.message ?? r.result);
  r = await rpc("send_transaction", [rawSpend(c1, 29_999_000_000n, "0x02"), "passthrough"]);
  console.log("second spend (same fee, pending conflict):", r.error?.message ?? r.result);
  // (3) Same conflict but with a higher fee: replace-by-fee.
  r = await rpc("send_transaction", [rawSpend(c1, 29_990_000_000n, "0x03"), "passthrough"]);
  console.log("third spend (higher fee):", r.error?.message ?? `ACCEPTED (replaced the pending one) ${r.result}`);
})().catch((e) => { console.error("FATAL", e); process.exit(1); });
