// Nervos DAO with CCC (RFC 0023). Examples:
//   NETWORK=testnet npm run dao -- deposit 200      # phase 0: lock 200 CKB in the DAO
//   NETWORK=testnet npm run dao -- status           # list DAO cells, phase, profit, claim epoch
//   NETWORK=testnet npm run dao -- withdraw         # phase 1: deposited -> withdrawing
//   NETWORK=testnet npm run dao -- claim            # phase 2: only after the lock period (180 epochs)
// Private key: --privkey-file <path> (default ./.privkey, git-ignored) or env PRIVKEY.
import { readFileSync } from "node:fs";
import { ccc } from "@ckb-ccc/core";
import { cccClient, explorerTxUrl, network } from "../ccc-client";
import { lockOf, signerFromPrivateKey, waitForCommit } from "../lib";

function readPrivateKey(args: string[]): string {
  const i = args.indexOf("--privkey-file");
  const file = i >= 0 ? args[i + 1] : ".privkey";
  const key = process.env.PRIVKEY ?? readFileSync(file, "utf8").trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new Error("Private key must be 0x + 64 hex characters");
  }
  return key;
}

function stripOption(args: string[], name: string): string[] {
  const i = args.indexOf(name);
  return i < 0 ? args : [...args.slice(0, i), ...args.slice(i + 2)];
}

const ckb = (n: bigint) => ccc.fixedPointToString(n);

async function send(signer: ccc.Signer, tx: ccc.Transaction) {
  const txHash = await signer.sendTransaction(tx);
  console.log(`tx hash : ${txHash}`);
  console.log(`explorer: ${explorerTxUrl(network, txHash)}`);
  const r = await waitForCommit(cccClient, txHash);
  console.log(
    `status  : ${r.status} in block ${r.blockNumber}, cycles ${r.cycles} (${ccc.numToHex(r.cycles ?? 0)})`,
  );
}

/** All Nervos DAO cells of the signer (the DAO type script has 33 bytes of script, 8 bytes of data). */
async function daoCells(signer: ccc.Signer) {
  const daoType = await ccc.Script.fromKnownScript(
    signer.client,
    ccc.KnownScript.NervosDao,
    "0x",
  );
  const out: ccc.Cell[] = [];
  for await (const cell of signer.findCells(
    { script: daoType, scriptLenRange: [33, 34], outputDataLenRange: [8, 9] },
    true,
  )) {
    // a cell still in the mempool has no block header yet
    const committed = await signer.client.getCellWithHeader(cell.outPoint);
    if (committed?.header) out.push(cell);
  }
  return out;
}

async function main() {
  const raw = process.argv.slice(2);
  const [cmd, ...rest] = stripOption(raw, "--privkey-file");
  const signer = signerFromPrivateKey(readPrivateKey(raw));
  const lock = await lockOf(signer);
  const client = signer.client;

  if (cmd === "deposit") {
    const amount = ccc.fixedPointFrom(rest[0] ?? "200");
    const tx = ccc.Transaction.default();
    // output = DAO type script + 8 zero bytes of data; the DAO cell deps are added too
    await tx.addNervosDaoDeposit(client, { lock, capacity: amount });
    await tx.completeInputsByCapacity(signer);
    await tx.completeFeeBy(signer);
    await send(signer, tx);
    return;
  }

  const tip = await client.getTipHeader();
  const cells = await daoCells(signer);

  if (cmd === "status") {
    console.log(`tip: block ${tip.number}, epoch ${tip.epoch.integer} (${ccc.epochToHex(tip.epoch)})`);
    if (cells.length === 0) console.log("no Nervos DAO cells");
    for (const cell of cells) {
      const deposited = await cell.isNervosDao(client, "deposited");
      const { depositHeader, withdrawHeader } = await cell.getNervosDaoInfo(client);
      const profit = await cell.getDaoProfit(client);
      console.log(
        `${cell.outPoint.txHash}:${cell.outPoint.index}`,
        `| ${ckb(cell.cellOutput.capacity)} CKB`,
        `| ${deposited ? "DEPOSITED" : "WITHDRAWING (phase 1 done)"}`,
        `| deposit block ${depositHeader?.number}, epoch ${depositHeader?.epoch.integer}`,
      );
      console.log(`  compensation so far: ${ckb(profit)} CKB`);
      if (!deposited && depositHeader && withdrawHeader) {
        const claimEpoch = ccc.calcDaoClaimEpoch(depositHeader, withdrawHeader);
        const ok = tip.epoch.ge(claimEpoch);
        console.log(
          `  withdrawing cell is in block ${withdrawHeader.number} (epoch ${withdrawHeader.epoch.integer}); ` +
            `claim possible from epoch ${claimEpoch.integer} (${ccc.epochToHex(claimEpoch)}): ` +
            `${ok ? "YES, now" : `${claimEpoch.integer - tip.epoch.integer} epochs to go`}`,
        );
      }
    }
    return;
  }

  if (cmd === "withdraw") {
    const tx = ccc.Transaction.default();
    for (const cell of cells) {
      if (await cell.isNervosDao(client, "deposited")) {
        // consumes the deposit cell, creates the withdrawing cell at the SAME index
        await tx.addNervosDaoWithdraw(client, cell);
      }
    }
    if (tx.inputs.length === 0) throw new Error("no deposited cell to withdraw");
    // the withdrawing cell keeps the full capacity, so the fee comes from other cells
    await tx.completeFeeBy(signer);
    await send(signer, tx);
    return;
  }

  if (cmd === "claim") {
    const tx = ccc.Transaction.default();
    for (const cell of cells) {
      if (await cell.isNervosDao(client, "deposited")) continue;
      const { depositHeader, withdrawHeader } = await cell.getNervosDaoInfo(client);
      if (!depositHeader || !withdrawHeader) continue;
      const claimEpoch = ccc.calcDaoClaimEpoch(depositHeader, withdrawHeader);
      if (tip.epoch.lt(claimEpoch)) {
        console.log(
          `skip ${cell.outPoint.txHash}:${cell.outPoint.index}: claimable from epoch ${claimEpoch.integer}, tip is ${tip.epoch.integer}`,
        );
        continue;
      }
      await tx.addNervosDaoClaim(client, cell);
    }
    if (tx.inputs.length === 0) throw new Error("nothing claimable yet");
    // deposit + compensation count as input capacity and come back as change
    await tx.completeFeeBy(signer);
    await send(signer, tx);
    return;
  }

  console.log("usage: deposit <ckb> | status | withdraw | claim");
  process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
