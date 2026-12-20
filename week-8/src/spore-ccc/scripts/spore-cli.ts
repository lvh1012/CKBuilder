// Spore with CCC (no Lumos). Examples:
//   NETWORK=testnet npm run spore -- ckb                      # address + CKB balance
//   NETWORK=testnet npm run spore -- cluster "Week 8" "my first cluster"
//   NETWORK=testnet npm run spore -- mint ../create-dob/assets/week8-dob.svg [--cluster <id>]
//   NETWORK=testnet npm run spore -- show <spore id>          # decode by hand + checks
//   NETWORK=testnet npm run spore -- list                     # my spores, per Spore build
//   NETWORK=testnet npm run spore -- transfer <spore id> <ckt1... address>
//   NETWORK=testnet npm run spore -- tamper <spore id>        # try to change content: must be rejected
//   NETWORK=testnet npm run spore -- melt <spore id>          # destroy it, get the CKB back
// Private key: --privkey-file <path> (default ./.privkey, git-ignored) or env PRIVKEY.
// On devnet OffCKB account #0 is used (./.privkey is ignored there unless --privkey-file is given).
import { readFileSync, existsSync } from "node:fs";
import { extname } from "node:path";
import { ccc } from "@ckb-ccc/core";
import {
  createSpore,
  createSporeCluster,
  findCluster,
  meltSpore,
  transferSpore,
} from "@ckb-ccc/spore";
import { cccClient, explorerTxUrl, network } from "../ccc-client";
import {
  allSporeInfos,
  capacityBreakdown,
  checkSporeId,
  decodeSporeDataByHand,
  decodeWithCcc,
  findSporeAnyBuild,
  knownSporeScripts,
  signerFromPrivateKey,
  waitForCommit,
} from "../lib";

const DEVNET_KEY = "0x6109170b275a09ad54877b82f7d9930f88cab5717d484fb4741ae9d1dd078cd6";

const MIME_BY_EXT: Record<string, string> = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".txt": "text/plain",
  ".json": "application/json",
};

function readOption(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function stripOption(args: string[], name: string): string[] {
  const i = args.indexOf(name);
  return i < 0 ? args : [...args.slice(0, i), ...args.slice(i + 2)];
}

function readPrivateKey(args: string[]): string {
  // ./.privkey is the testnet key: on devnet it is used only when --privkey-file is given explicitly
  const explicit = readOption(args, "--privkey-file");
  const file = explicit ?? ".privkey";
  let key = process.env.PRIVKEY;
  if (!key && (explicit || network !== "devnet") && existsSync(file)) {
    key = readFileSync(file, "utf8").trim();
  }
  if (!key && network === "devnet") key = DEVNET_KEY;
  if (!key) throw new Error(`No private key: create ${file} or set PRIVKEY`);
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new Error("Private key must be 0x + 64 hex characters");
  }
  return key;
}

const ckb = (n: bigint) => ccc.fixedPointToString(n);

async function report(txHash: ccc.Hex) {
  console.log(`tx hash : ${txHash}`);
  console.log(`explorer: ${explorerTxUrl(network, txHash)}`);
  const r = await waitForCommit(cccClient, txHash);
  console.log(
    `status  : ${r.status} in block ${r.blockNumber}, cycles ${r.cycles} (${ccc.numToHex(r.cycles ?? 0)})`,
  );
}

async function send(signer: ccc.Signer, tx: ccc.Transaction) {
  await tx.completeFeeBy(signer);
  return signer.sendTransaction(tx);
}

function printCell(label: string, cell: ccc.Cell) {
  const b = capacityBreakdown(cell);
  console.log(`${label}`);
  console.log(`  out point : ${cell.outPoint.txHash}:${cell.outPoint.index}`);
  console.log(`  lock args : ${cell.cellOutput.lock.args}`);
  console.log(
    `  capacity  : ${ckb(b.capacity)} CKB = occupied ${b.occupied} (8 capacity + ${b.lockBytes} lock + ${b.typeBytes} type + ${b.dataBytes} data) + margin ${ckb(b.margin)} CKB`,
  );
}

async function main() {
  const raw = process.argv.slice(2);
  const stripped = stripOption(stripOption(stripOption(stripOption(raw, "--privkey-file"), "--cluster"), "--type"), "--agent");
  const [cmd, ...rest] = stripped;
  const signer = signerFromPrivateKey(cccClient, readPrivateKey(raw));

  if (cmd === "ckb") {
    console.log("network :", network);
    console.log("address :", await signer.getRecommendedAddress());
    console.log("CKB     :", ckb(await signer.getBalance()));
    return;
  }

  if (cmd === "cluster") {
    const [name, description = ""] = rest;
    if (!name) throw new Error('usage: cluster "<name>" ["<description>"]');
    const { tx, id } = await createSporeCluster({ signer, data: { name, description } });
    const txHash = await send(signer, tx);
    console.log("cluster id:", id);
    await report(txHash);
    return;
  }

  if (cmd === "mint") {
    const file = rest[0];
    if (!file) throw new Error("usage: mint <file> [--type <mime>] [--cluster <cluster id>]");
    const content = new Uint8Array(readFileSync(file));
    const contentType = readOption(raw, "--type") ?? MIME_BY_EXT[extname(file).toLowerCase()];
    if (!contentType) throw new Error(`Unknown extension ${extname(file)}; pass --type <mime>`);
    const clusterId = readOption(raw, "--cluster") as ccc.Hex | undefined;
    if (clusterId && !(await findCluster(cccClient, clusterId))) {
      throw new Error(`cluster ${clusterId} not found`);
    }
    console.log(`minting ${content.length} bytes as ${contentType}${clusterId ? ` in cluster ${clusterId}` : ""}`);
    const { tx, id } = await createSpore({
      signer,
      data: { contentType, content, clusterId },
      // the cluster cell goes into the inputs and the outputs, so its own lock authorises the mint
      clusterMode: clusterId ? "clusterCell" : undefined,
    });
    const txHash = await send(signer, tx);
    console.log("spore id:", id);
    await report(txHash);
    return;
  }

  if (cmd === "show") {
    const id = rest[0] as ccc.Hex;
    if (!id) throw new Error("usage: show <spore id>");
    const found = await findSporeAnyBuild(cccClient, id);
    if (!found) {
      throw new Error(
        `spore ${id} not found in: ${knownSporeScripts(cccClient).map((s) => s.label).join("; ")}`,
      );
    }
    const { cell, label } = found;
    console.log(`spore id : ${id}`);
    console.log(`build    : ${label}`);
    console.log(`type     : code_hash ${cell.cellOutput.type!.codeHash}, hash_type ${cell.cellOutput.type!.hashType}`);
    printCell("cell", cell);

    const data = ccc.bytesFrom(cell.outputData);
    const head = ccc.hexFrom(data.subarray(0, 40));
    console.log(`raw data : ${data.length} bytes, starts ${head}…`);
    const h = decodeSporeDataByHand(data);
    console.log("Molecule table SporeData, decoded by hand:");
    console.log(`  total_size   = ${h.totalSize} (${ccc.numToHex(h.totalSize)}), offsets = [${h.offsets.join(", ")}]`);
    console.log(`  content_type = "${h.contentType}" (field ${h.fieldSizes[0]} bytes = 4 + ${h.fieldSizes[0] - 4})`);
    console.log(`  content      = ${h.content.length} bytes (field ${h.fieldSizes[1]} bytes), blake2b ${ccc.hashCkb(h.content)}`);
    console.log(
      `  cluster_id   = ${h.clusterId ?? "None"} (${h.fieldSizes[2]} bytes${h.clusterId ? "" : `: offset ${h.offsets[2]} == total_size ${h.totalSize}`})`,
    );
    const lib = decodeWithCcc(data);
    const same =
      lib.contentType === h.contentType &&
      ccc.hexFrom(lib.content) === ccc.hexFrom(h.content) &&
      (lib.clusterId ? ccc.hexFrom(lib.clusterId) : undefined) === h.clusterId;
    console.log(`CCC codec (unpackToRawSporeData) agrees with the hand decode: ${same ? "MATCH" : "MISMATCH"}`);

    const idCheck = await checkSporeId(cccClient, cell);
    console.log(`Spore ID check: blake2b(first input ${idCheck.firstInput} ‖ output index ${idCheck.outputIndex} as u64 LE)`);
    console.log(`  recomputed ${idCheck.expected}`);
    console.log(`  type args  ${idCheck.actual}  ->  ${idCheck.match ? "MATCH" : "MISMATCH"}`);
    return;
  }

  if (cmd === "list") {
    console.log("network :", network);
    for (const s of knownSporeScripts(cccClient)) {
      let n = 0;
      const ids: string[] = [];
      const lock = (await signer.getRecommendedAddressObj()).script;
      for await (const sp of (await import("@ckb-ccc/spore")).findSpores({
        client: cccClient,
        lock,
        scriptInfos: [s.info],
      })) {
        n++;
        const d = decodeWithCcc(sp.cell.outputData);
        ids.push(`${sp.cell.cellOutput.type!.args}  ${d.contentType}  ${ccc.bytesFrom(d.content).length} bytes  ${ckb(sp.cell.cellOutput.capacity)} CKB`);
      }
      console.log(`${s.label}: ${n} spore(s)`);
      ids.forEach((l) => console.log(`  ${l}`));
    }
    return;
  }

  if (cmd === "transfer") {
    const [id, to] = rest;
    if (!id || !to) throw new Error("usage: transfer <spore id> <ckt1… address>");
    const toLock = (await ccc.Address.fromString(to, cccClient)).script;
    const { tx } = await transferSpore({ signer, id, to: toLock, scripts: allSporeInfos(cccClient) });
    const txHash = await send(signer, tx);
    await report(txHash);
    return;
  }

  if (cmd === "melt") {
    const id = rest[0];
    if (!id) throw new Error("usage: melt <spore id>");
    const before = await signer.getBalance();
    const { tx } = await meltSpore({ signer, id, scripts: allSporeInfos(cccClient) });
    const txHash = await send(signer, tx);
    await report(txHash);
    // the indexer can be a block behind the node: poll until the balance reflects the melt
    let after = await signer.getBalance();
    for (let i = 0; i < 20 && after === before; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      after = await signer.getBalance();
    }
    console.log(`balance : ${ckb(before)} -> ${ckb(after)} CKB (+${ckb(after - before)})`);
    return;
  }

  if (cmd === "tamper") {
    // Build a valid transfer to myself, then flip the last byte of the content in the output.
    // The Spore Type Script compares the whole cell data of input and output: error 61.
    const id = rest[0] as ccc.Hex;
    if (!id) throw new Error("usage: tamper <spore id>");
    const me = (await signer.getRecommendedAddressObj()).script;
    const { tx } = await transferSpore({ signer, id, to: me, scripts: allSporeInfos(cccClient) });
    const i = tx.outputs.findIndex((o) => o.type && ccc.hexFrom(o.type.args) === id);
    const data = ccc.bytesFrom(tx.outputsData[i]);
    data[data.length - 1] ^= 0x01;
    tx.outputsData[i] = ccc.hexFrom(data);
    console.log(`output #${i}: last byte of the content flipped (data ${data.length} bytes)`);
    await tx.completeFeeBy(signer);
    try {
      const txHash = await signer.sendTransaction(tx);
      console.log(`UNEXPECTED: the tampered transaction was accepted: ${txHash}`);
      process.exitCode = 1;
    } catch (e) {
      console.log("rejected by the node, as expected:");
      console.log(String((e as Error).message ?? e).split("\n").slice(0, 6).join("\n"));
    }
    return;
  }

  throw new Error(`Unknown command "${cmd}". See the header of scripts/spore-cli.ts`);
}

main().then(
  () => process.exit(process.exitCode ?? 0),
  (e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  },
);
