import { ccc, Hex, Script } from "@ckb-ccc/core";
import deployment from "./deployment/scripts.json";
import { cccClient, network as defaultNetwork, Network, ScriptInfo } from "./ccc-client";

/** Name of the artifact `offckb deploy` used = the file name of the binary (`simple-udt`). */
export const UDT_ARTIFACT = "simple-udt";

/** Amount unit: the Script stores a raw `uint128` (no decimals). */
export const UDT_DATA_LEN = 16;

type ScriptsJson = Record<string, Record<string, ScriptInfo>>;

/**
 * The deployed Script as `offckb deploy` wrote it to `deployment/scripts.json`:
 *  - `codeHash` = hash of the Type ID Type Script of the code cell (NOT the hash of the binary)
 *  - `hashType` = `type`
 *  - `cellDeps` = the outpoint of the *current* code cell (it changes on every upgrade)
 */
export function getUdtDeployment(
  net: Network = defaultNetwork,
  scripts: ScriptsJson = deployment as unknown as ScriptsJson,
): ScriptInfo {
  const info = scripts[net]?.[UDT_ARTIFACT];
  if (!info) {
    throw new Error(
      `No "${UDT_ARTIFACT}" deployment for ${net} in deployment/scripts.json. ` +
        `Run: offckb deploy --network ${net} --type-id --target <path>/${UDT_ARTIFACT} --output ./deployment`,
    );
  }
  return info;
}

/** simple-udt Type Script: args = owner lock hash (32 bytes), see Week 6 / RFC 0025. */
export function udtTypeScript(info: ScriptInfo, ownerLockHash: Hex): Script {
  return Script.from({
    codeHash: info.codeHash,
    hashType: info.hashType,
    args: ownerLockHash,
  });
}

export function encodeAmount(amount: bigint): Hex {
  return ccc.hexFrom(ccc.numLeToBytes(amount, UDT_DATA_LEN));
}

export function decodeAmount(data: Hex): bigint {
  // the Script reads only the first 16 bytes
  return ccc.numLeFromBytes(ccc.bytesFrom(data).slice(0, UDT_DATA_LEN));
}

export function signerFromPrivateKey(privateKey: string, client = cccClient) {
  return new ccc.SignerCkbPrivateKey(client, privateKey);
}

export async function lockOf(signer: ccc.Signer): Promise<Script> {
  return (await signer.getRecommendedAddressObj()).script;
}

export type Sent = { txHash: Hex; tx: ccc.Transaction };

function addCodeCellDeps(tx: ccc.Transaction, info: ScriptInfo) {
  for (const dep of info.cellDeps) {
    tx.cellDeps.push(ccc.CellDep.from(dep.cellDep));
  }
}

/**
 * Mint: the Script runs in *owner mode* when one input is locked by the owner lock. Here the
 * owner is the signer, and `completeInputsByCapacity` adds the signer's own cells as inputs,
 * so that condition holds without anything extra (the secp256k1 Lock then has to be satisfied
 * by the signature, which is what makes it safe).
 */
export async function mint(
  signer: ccc.Signer,
  amount: bigint,
  info: ScriptInfo = getUdtDeployment(),
  toAddress?: string,
  feeRate = 1000,
): Promise<Sent> {
  const ownerLock = await lockOf(signer);
  const type = udtTypeScript(info, ownerLock.hash());
  const toLock = toAddress
    ? (await ccc.Address.fromString(toAddress, signer.client)).script
    : ownerLock;

  const tx = ccc.Transaction.from({
    outputs: [{ lock: toLock, type }],
    outputsData: [encodeAmount(amount)],
  });
  addCodeCellDeps(tx, info);

  await tx.completeInputsByCapacity(signer);
  await tx.completeFeeBy(signer, feeRate);
  const txHash = await signer.sendTransaction(tx);
  return { txHash, tx };
}

/**
 * Transfer `amount` of the token owned by `ownerLockHash` from the signer to `toAddress`.
 * If the signer *is* the owner, an input carries the owner lock, so the Script runs in owner
 * mode; a holder other than the owner runs in normal mode.
 */
export async function transfer(
  signer: ccc.Signer,
  ownerLockHash: Hex,
  toAddress: string,
  amount: bigint,
  info: ScriptInfo = getUdtDeployment(),
  feeRate = 1000,
): Promise<Sent> {
  const type = udtTypeScript(info, ownerLockHash);
  const senderLock = await lockOf(signer);
  const toLock = (await ccc.Address.fromString(toAddress, signer.client)).script;

  const tx = ccc.Transaction.from({
    outputs: [{ lock: toLock, type }],
    outputsData: [encodeAmount(amount)],
  });
  addCodeCellDeps(tx, info);

  // inputs: enough token cells of the signer
  await tx.completeInputsByUdt(signer, type);
  // Token change back to the sender. The Script would not stop a missing change output (owner
  // mode skips the balance rule, normal mode only needs sum(in) >= sum(out)) and the difference
  // would be burned, so give it back explicitly.
  const change =
    (await tx.getInputsUdtBalance(signer.client, type)) - tx.getOutputsUdtBalance(type);
  if (change > ccc.Zero) {
    tx.addOutput({ lock: senderLock, type }, encodeAmount(change));
  }

  await tx.completeInputsByCapacity(signer);
  await tx.completeFeeBy(signer, feeRate);
  const txHash = await signer.sendTransaction(tx);
  return { txHash, tx };
}

/** Token balance of the signer's address for the token owned by `ownerLockHash`. */
export async function udtBalance(
  signer: ccc.Signer,
  ownerLockHash: Hex,
  info: ScriptInfo = getUdtDeployment(),
): Promise<{ balance: bigint; cells: number }> {
  const type = udtTypeScript(info, ownerLockHash);
  let balance = 0n;
  let cells = 0;
  for await (const cell of signer.findCells(
    { script: type, outputDataLenRange: [UDT_DATA_LEN, 0xffffffff] },
    true,
  )) {
    balance += decodeAmount(cell.outputData);
    cells += 1;
  }
  return { balance, cells };
}

/** Wait until committed, then return block number and cycles (what the Explorer shows). */
export async function waitForCommit(client: ccc.Client, txHash: Hex) {
  const res = await client.waitTransaction(txHash, 0, 120000);
  return {
    status: res?.status,
    blockNumber: res?.blockNumber,
    cycles: res?.cycles,
  };
}
