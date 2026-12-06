// Risk 1: can a keeper find only the vaults that hold the token its provider accepts?
// Four vault-like cells (always_success lock, 80-byte args starting with provider P) in one tx:
// A = xUDT T (args = issuer hash, 32 B), B = xUDT T36 (issuer hash + flags 0, 36 B),
// C = fake token (always_success as type, same 16-byte data layout), D = no type.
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
const XU = sys.xudt.script;
const amt = (v) => ccc.numLeToBytes(v, 16);

(async () => {
  const { script: me } = await signer.getRecommendedAddressObj();
  const P = "0x" + "aa".repeat(32);
  const vaultLock = { codeHash: AS.codeHash, hashType: AS.hashType, args: P + "bb".repeat(48) };
  const T = ccc.Script.from({ codeHash: XU.codeHash, hashType: XU.hashType, args: me.hash() });
  const T36 = ccc.Script.from({ codeHash: XU.codeHash, hashType: XU.hashType, args: me.hash() + "00000000" });
  const F = ccc.Script.from({ codeHash: AS.codeHash, hashType: AS.hashType, args: "0x66616b65" });
  const cap = ccc.fixedPointFrom(210);
  const tx = ccc.Transaction.from({
    outputs: [
      { capacity: cap, lock: vaultLock, type: T },
      { capacity: cap, lock: vaultLock, type: T36 },
      { capacity: cap, lock: vaultLock, type: F },
      { capacity: cap, lock: vaultLock },
    ],
    outputsData: [amt(1000), amt(1000), amt(1000), "0x"],
  });
  await tx.addCellDepsOfKnownScripts(client, K.XUdt);
  tx.addCellDeps({ outPoint: AS.cellDeps[0].cellDep.outPoint, depType: "code" });
  await tx.completeInputsByCapacity(signer); // signer's own inputs => xUDT owner mode for T and T36 (mint)
  await tx.completeFeeBy(signer, 1000);
  const h = await signer.sendTransaction(tx);
  await committed(h);
  console.log("mint tx", h);
  const name = (c) => ["A(T)", "B(T36)", "C(fake)", "D(none)"][Number(c.outPoint.index)];
  const find = async (filter) => {
    const out = [];
    for await (const c of client.findCells({ script: { codeHash: AS.codeHash, hashType: AS.hashType, args: P }, scriptType: "lock", scriptSearchMode: "prefix", filter }))
      if (c.outPoint.txHash === h) out.push(c);
    return out;
  };
  console.log("prefix(P), no filter          ->", (await find(undefined)).map(name));
  console.log("filter.script = T             ->", (await find({ script: T })).map(name));
  console.log("filter.script = T36           ->", (await find({ script: T36 })).map(name));
  console.log("filter.script = xUDT code, 0x ->", (await find({ script: { codeHash: XU.codeHash, hashType: XU.hashType, args: "0x" } })).map(name));
  console.log("filter T + scriptLenRange[65,66) ->", (await find({ script: T, scriptLenRange: [65, 66] })).map(name));
  const exact = (await find({ script: T })).filter((c) => c.cellOutput.type?.eq(T));
  console.log("filter T, then type.eq(T) client-side ->", exact.map(name));
})().catch((e) => { console.error("FATAL", e); process.exit(1); });
