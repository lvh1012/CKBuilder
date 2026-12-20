import { ccc } from "@ckb-ccc/core";
import {
  SporeScriptInfoLike,
  SporeVersion,
  findSpore,
  getSporeScriptInfos,
} from "@ckb-ccc/spore";
import { unpackToRawSporeData } from "@ckb-ccc/spore/advanced";
import { network, SPORE_V2_PREVIEW_TESTNET } from "./ccc-client";

// ---------------------------------------------------------------- signer, waiting

export function signerFromPrivateKey(client: ccc.Client, key: string) {
  return new ccc.SignerCkbPrivateKey(client, key);
}

export async function waitForCommit(client: ccc.Client, txHash: ccc.Hex) {
  const r = await client.waitTransaction(txHash, 0, 120_000);
  if (!r) throw new Error(`transaction ${txHash} was not committed in time`);
  return r;
}

// ---------------------------------------------------------------- script registry

export type NamedSporeScript = { label: string; info: SporeScriptInfoLike };

/** Every Spore build this tool knows on the current network, newest first. */
export function knownSporeScripts(client: ccc.Client): NamedSporeScript[] {
  const infos = getSporeScriptInfos(client);
  const list: NamedSporeScript[] = [];
  for (const v of [SporeVersion.V2, SporeVersion.V1, SporeVersion.DID]) {
    const info = infos[v];
    if (info) list.push({ label: `Spore ${v}`, info });
  }
  if (network === "testnet") {
    list.push({
      label: "Spore V2 preview (what the official tutorial mints)",
      info: SPORE_V2_PREVIEW_TESTNET,
    });
  }
  return list;
}

export function labelOfSporeType(
  client: ccc.Client,
  type: ccc.Script | undefined,
): string {
  if (!type) return "(no type script)";
  const hit = knownSporeScripts(client).find(
    (s) => ccc.hexFrom(s.info.codeHash) === type.codeHash,
  );
  return hit ? hit.label : "unknown build";
}

// ---------------------------------------------------------------- Molecule by hand

export type SporeDataByHand = {
  totalSize: number;
  offsets: number[];
  contentType: string;
  content: Uint8Array;
  clusterId?: ccc.Hex;
  /** bytes taken in the table by each field: content_type, content, cluster_id */
  fieldSizes: [number, number, number];
};

function u32le(b: Uint8Array, at: number): number {
  if (at + 4 > b.length) throw new Error(`need 4 bytes at ${at}, data has ${b.length}`);
  return (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
}

/** A Molecule `Bytes` (fixvec<byte>): item count (u32 LE) + the items. */
function readFixvecBytes(slice: Uint8Array): Uint8Array {
  const n = u32le(slice, 0);
  if (slice.length !== 4 + n) {
    throw new Error(`Bytes field: header says ${n} bytes, field has ${slice.length - 4}`);
  }
  return slice.subarray(4);
}

/**
 * Decode `table SporeData { content_type: Bytes, content: Bytes, cluster_id: BytesOpt }`
 * with nothing but the Molecule layout of Week 6: total size, three field offsets, fields.
 * An option is empty (0 bytes) for `None`, which shows as two equal consecutive offsets.
 */
export function decodeSporeDataByHand(data: ccc.BytesLike): SporeDataByHand {
  const b = ccc.bytesFrom(data);
  const FIELDS = 3;
  const headerSize = 4 + 4 * FIELDS;
  const totalSize = u32le(b, 0);
  if (totalSize !== b.length) {
    throw new Error(`table total size ${totalSize} != data length ${b.length}`);
  }
  const offsets = Array.from({ length: FIELDS }, (_, i) => u32le(b, 4 + 4 * i));
  if (offsets[0] !== headerSize) {
    throw new Error(`first offset ${offsets[0]} != header size ${headerSize} (a different field count?)`);
  }
  const ends = [...offsets.slice(1), totalSize];
  for (let i = 0; i < FIELDS; i++) {
    if (ends[i] < offsets[i] || ends[i] > totalSize) throw new Error(`bad offset at field ${i}`);
  }
  const field = (i: number) => b.subarray(offsets[i], ends[i]);
  const contentType = new TextDecoder("utf-8", { fatal: true }).decode(readFixvecBytes(field(0)));
  const content = readFixvecBytes(field(1));
  const opt = field(2);
  const clusterId = opt.length === 0 ? undefined : ccc.hexFrom(readFixvecBytes(opt));
  return {
    totalSize,
    offsets,
    contentType,
    content,
    clusterId,
    fieldSizes: [field(0).length, field(1).length, opt.length],
  };
}

// ---------------------------------------------------------------- finding and checking

/** Find a Spore cell by its id in every known build; returns the cell and its build label. */
export async function findSporeAnyBuild(client: ccc.Client, id: ccc.HexLike) {
  const found = await findSpore(client, id, allSporeInfos(client));
  if (!found) return undefined;
  return { ...found, label: labelOfSporeType(client, found.cell.cellOutput.type) };
}

export function allSporeInfos(client: ccc.Client): SporeScriptInfoLike[] {
  return knownSporeScripts(client).map((s) => s.info);
}

/**
 * Spore ID = Type ID rule (Week 7): blake2b("ckb-default-hash", first_input_of_the_tx ‖ output_index u64 LE).
 * Recomputed from the transaction that created the cell, then compared with the type `args`.
 */
export async function checkSporeId(client: ccc.Client, cell: ccc.Cell) {
  const res = await client.getTransaction(cell.outPoint.txHash);
  if (!res) throw new Error(`creating transaction ${cell.outPoint.txHash} not found`);
  const tx = res.transaction;
  const index = Number(cell.outPoint.index);
  const expected = ccc.hashTypeId(tx.inputs[0], index);
  const actual = cell.cellOutput.type?.args;
  return {
    expected,
    actual,
    match: actual !== undefined && ccc.hexFrom(actual) === expected,
    firstInput: `${tx.inputs[0].previousOutput.txHash}:${tx.inputs[0].previousOutput.index}`,
    outputIndex: index,
  };
}

/** capacity = occupied bytes (8 + lock + type + data) + margin; the margin pays future fees (zero-fee transfers). */
export function capacityBreakdown(cell: ccc.Cell) {
  const dataBytes = ccc.bytesFrom(cell.outputData).length;
  const lockBytes = cell.cellOutput.lock.occupiedSize;
  const typeBytes = cell.cellOutput.type?.occupiedSize ?? 0;
  const occupied = 8 + lockBytes + typeBytes + dataBytes;
  const capacity = cell.cellOutput.capacity;
  return {
    capacity,
    dataBytes,
    lockBytes,
    typeBytes,
    occupied,
    margin: capacity - ccc.fixedPointFrom(occupied),
  };
}

export function decodeWithCcc(data: ccc.BytesLike) {
  return unpackToRawSporeData(data);
}
