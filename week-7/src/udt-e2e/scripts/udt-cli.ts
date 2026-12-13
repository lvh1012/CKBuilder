// CLI twin of the web UI (same lib.ts). Examples:
//   NETWORK=testnet npm run udt -- ckb        # address + CKB balance (no deployment needed)
//   NETWORK=testnet npm run udt -- show       # deployment, token Type Script, Type ID check
//   NETWORK=testnet npm run udt -- mint 1000
//   NETWORK=testnet npm run udt -- transfer <ckt1... address> 300
//   NETWORK=testnet npm run udt -- balance
// Add `--owner <owner lock hash>` to balance/transfer when the signer is a holder, not the owner
// (the token is identified by its owner): then the Script runs in normal mode (sum(in) >= sum(out)).
// Private key: --privkey-file <path> (default ./.privkey, git-ignored) or env PRIVKEY.
import { readFileSync } from "node:fs";
import { ccc } from "@ckb-ccc/core";
import { cccClient, explorerTxUrl, network } from "../ccc-client";
import {
  getUdtDeployment,
  lockOf,
  mint,
  signerFromPrivateKey,
  transfer,
  udtBalance,
  udtTypeScript,
  waitForCommit,
} from "../lib";

function readPrivateKey(args: string[]): string {
  const i = args.indexOf("--privkey-file");
  const file = i >= 0 ? args[i + 1] : ".privkey";
  const key = process.env.PRIVKEY ?? readFileSync(file, "utf8").trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new Error("Private key must be 0x + 64 hex characters");
  }
  return key;
}

function readOption(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function stripOption(args: string[], name: string): string[] {
  const i = args.indexOf(name);
  return i < 0 ? args : [...args.slice(0, i), ...args.slice(i + 2)];
}

async function report(txHash: string) {
  console.log(`tx hash : ${txHash}`);
  console.log(`explorer: ${explorerTxUrl(network, txHash)}`);
  const r = await waitForCommit(cccClient, txHash as ccc.Hex);
  console.log(
    `status  : ${r.status} in block ${r.blockNumber}, cycles ${r.cycles} (${ccc.numToHex(r.cycles ?? 0)})`,
  );
}

async function main() {
  const raw = process.argv.slice(2);
  const owner = readOption(raw, "--owner") as ccc.Hex | undefined;
  const [cmd, ...rest] = stripOption(stripOption(raw, "--privkey-file"), "--owner");

  if (cmd === "ckb") {
    const signer = signerFromPrivateKey(readPrivateKey(raw));
    console.log("network :", network);
    console.log("address :", await signer.getRecommendedAddress());
    console.log("CKB     :", ccc.fixedPointToString(await signer.getBalance()));
    return;
  }

  const info = getUdtDeployment();

  if (cmd === "show") {
    const signer = signerFromPrivateKey(readPrivateKey(raw));
    const lock = await lockOf(signer);
    const type = udtTypeScript(info, lock.hash());
    const outPoint = info.cellDeps[0].cellDep.outPoint;
    console.log("network            :", network);
    console.log("address            :", await signer.getRecommendedAddress());
    console.log("owner lock hash    :", lock.hash());
    console.log("deployed codeHash  :", info.codeHash, `(hashType ${info.hashType})`);
    console.log("code cell dep      :", JSON.stringify(info.cellDeps[0].cellDep));
    console.log("token type script  :", JSON.stringify(type));
    console.log("token type hash    :", type.hash());

    // Type ID check: codeHash must be the hash of the Type Script of the code cell,
    // not the hash of the binary.
    const codeCell = await cccClient.getCell(outPoint);
    if (!codeCell) throw new Error("code cell not found (dead? wrong network?)");
    const codeType = codeCell.cellOutput.type;
    console.log("code cell          :", `${ccc.fixedPointToString(codeCell.cellOutput.capacity)} CKB,`,
      `${ccc.bytesFrom(codeCell.outputData).length} bytes of code`);
    console.log("code cell type     :", JSON.stringify(codeType));
    console.log("hash of that type  :", codeType?.hash());
    console.log("hash of the binary :", ccc.hashCkb(codeCell.outputData), "(changes on every upgrade)");
    console.log(
      "Type ID check      :",
      codeType?.hash() === info.codeHash ? "MATCH (codeHash = hash of the Type ID Type Script)" : "MISMATCH",
    );
    return;
  }

  const signer = signerFromPrivateKey(readPrivateKey(raw));
  const lock = await lockOf(signer);
  const ownerHash = owner ?? lock.hash();

  if (cmd === "balance") {
    const { balance, cells } = await udtBalance(signer, ownerHash, info);
    console.log(`CKB   : ${ccc.fixedPointToString(await signer.getBalance())}`);
    console.log(`token : ${balance} in ${cells} cell(s) (owner lock hash ${ownerHash})`);
  } else if (cmd === "mint") {
    const [amount, to] = rest;
    const { txHash } = await mint(signer, BigInt(amount), info, to);
    await report(txHash);
  } else if (cmd === "transfer") {
    const [to, amount] = rest;
    const { txHash } = await transfer(signer, ownerHash, to, BigInt(amount), info);
    await report(txHash);
  } else {
    console.log("usage: ckb | show | balance | mint <amount> [to] | transfer <to> <amount>   [--owner <lock hash>] [--privkey-file <path>]");
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
