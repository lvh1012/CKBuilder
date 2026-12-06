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
const owner = new ccc.SignerCkbPrivateKey(client, "0x6109170b275a09ad54877b82f7d9930f88cab5717d484fb4741ae9d1dd078cd6");
const keeper = new ccc.SignerCkbPrivateKey(client, "0x9f315d5a9618a39fdc487c7a67a8581d40b045bd7a42d83648ca80ef3b2cb4a1");
const providerSigner = new ccc.SignerCkbPrivateKey(client, "0x59ddda57ba06d6e9c5fa9040bdb98b4b098c2fce6520d39f51bc5e825364697a");
const rpc = async (method, params = []) =>
  (await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }) })).json());
const tip = async () => BigInt((await rpc("get_tip_block_number")).result);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function committedBlock(h) { for (;;) { const r = (await rpc("get_transaction", [h])).result; if (r?.tx_status?.status === "committed") return BigInt(r.tx_status.block_number); await wait(300); } }
const u64le = (n) => ccc.hexFrom(ccc.numLeToBytes(n, 8));

(async () => {
  const AS = sys.always_success.script;
  const providerLock = (await providerSigner.getRecommendedAddressObj()).script;
  const ownerLock = (await owner.getRecommendedAddressObj()).script;
  const P = providerLock.hash(); // Script.hash() (S4)
  const mkArgs = (ownerHash, amount) => ccc.hexFrom(ccc.bytesConcat(P, ownerHash, u64le(amount), u64le(ccc.Since.from({ relative: "relative", metric: "blockNumber", value: 5 }).toNum())));
  const amount = ccc.fixedPointFrom(61);
  // Two "vaults" paying provider P (different owners) + one vault paying someone else.
  const other = ccc.hexFrom(new Uint8Array(32).fill(7));
  const vaultLocks = [mkArgs(ownerLock.hash(), amount), mkArgs(other, amount)].map((args) => ccc.Script.from({ codeHash: AS.codeHash, hashType: AS.hashType, args }));
  const foreign = ccc.Script.from({ codeHash: AS.codeHash, hashType: AS.hashType, args: ccc.hexFrom(ccc.bytesConcat(other, ownerLock.hash(), u64le(amount), u64le(5n))) });
  console.log("args length bytes:", ccc.bytesFrom(vaultLocks[0].args).length);
  const tx1 = ccc.Transaction.from({ outputs: [...vaultLocks, foreign].map((lock) => ({ capacity: ccc.fixedPointFrom(300), lock })) });
  await tx1.completeInputsByCapacity(owner); await tx1.completeFeeBy(owner, 1000);
  const h1 = await owner.sendTransaction(tx1); const base = await committedBlock(h1);
  console.log("vaults created", h1, "block", base);
  await wait(1500); // let the indexer catch up

  // S2: prefix search on lock args = provider hash (32 bytes).
  const found = [];
  for await (const c of client.findCells({ script: { codeHash: AS.codeHash, hashType: AS.hashType, args: P }, scriptType: "lock", scriptSearchMode: "prefix" }, "asc", 2))
    found.push(c.outPoint.txHash === h1 ? `${h1.slice(0, 10)}:${c.outPoint.index}` : "other");
  console.log("S2 prefix(provider) ->", found, "(limit=2 paging)");
  const exact = []; for await (const c of client.findCellsByLock(ccc.Script.from({ codeHash: AS.codeHash, hashType: AS.hashType, args: P }))) exact.push(c.outPoint.index);
  console.log("S2 findCellsByLock(prefix-only args) ->", exact.length, "cells (exact mode)");
  const all = []; for await (const c of client.findCells({ script: { codeHash: AS.codeHash, hashType: AS.hashType, args: "0x" }, scriptType: "lock", scriptSearchMode: "prefix" })) if (c.outPoint.txHash === h1) all.push(c.outPoint.index);
  console.log("S2 prefix(code hash only, args 0x) ->", all);

  // S3: keeper collects vault #0: vault input added by hand with since, keeper pays the fee.
  while ((await tip()) < base + 2n) await wait(300);
  const since = ccc.Since.from({ relative: "relative", metric: "blockNumber", value: 5 }).toNum();
  const tx2 = ccc.Transaction.from({
    inputs: [{ previousOutput: { txHash: h1, index: 0 }, since }],
    outputs: [{ capacity: ccc.fixedPointFrom(300) - amount, lock: vaultLocks[0] }, { capacity: amount, lock: providerLock }],
  });
  await tx2.addCellDeps(AS.cellDeps.map((d) => d.cellDep));
  const added = await tx2.completeInputsByCapacity(keeper);
  const [feeAdded, change] = await tx2.completeFeeBy(keeper, 1000);
  console.log(`S3 keeper inputs added: ${added}+${feeAdded}, change=${change}; inputs=${tx2.inputs.length}, outputs=${tx2.outputs.length}`);
  console.log("S3 output caps:", tx2.outputs.map((o) => ccc.fixedPointToString(o.capacity)), "since[0]=0x" + tx2.inputs[0].since.toString(16));
  for (;;) {
    try { const h2 = await keeper.sendTransaction(tx2); const c = await committedBlock(h2); console.log(`S3 collect ACCEPTED ${h2}, committed block ${c} (commit-base=${c - base})`); break; }
    catch (e) { const m = String(e.message ?? e); console.log(`S3 tip-base=${(await tip()) - base}:`, m.includes("Immature") ? "Immature" : m); if (!m.includes("Immature")) break; await wait(900); }
  }
})().catch((e) => { console.error("FATAL", e); process.exit(1); });
