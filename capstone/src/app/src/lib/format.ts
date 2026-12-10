import { ccc } from "@ckb-ccc/connector-react";
import {
  SHANNONS_PER_CKB,
  VAULT_CKB_RESERVE_SHANNONS,
  decodePeriodSince,
  type VaultCellInfo,
} from "@autopay/sdk";

// The mempool accepts a time-locked charge from tip = base + N - 3 (expected commit block is
// tip + 1 + ProposalWindow(2, 10).closest()), so a keeper may collect that many blocks early.
const COLLECTION_LEAD_BLOCKS = 3n;

export function formatCkb(shannons: bigint): string {
  const whole = shannons / SHANNONS_PER_CKB;
  const frac = (shannons % SHANNONS_PER_CKB).toString().padStart(8, "0").replace(/0+$/, "");
  return frac ? `${whole.toString()}.${frac}` : whole.toString();
}

export function estimateMinutes(blocks: bigint): string {
  const mins = (Number(blocks) * 8) / 60;
  return mins < 1 ? `~${Math.round(Number(blocks) * 8)}s` : `~${mins.toFixed(1)} min`;
}

export function shortHex(h: string): string {
  return h.length > 18 ? `${h.slice(0, 10)}...${h.slice(-8)}` : h;
}

export function formatAmount(n: bigint, isCkb: boolean): string {
  return isCkb ? `${formatCkb(n)} CKB` : `${n.toString()} units`;
}

export function vaultBalance(v: VaultCellInfo): bigint {
  if (v.cell.cellOutput.type == null) return v.cell.cellOutput.capacity;
  const bytes = ccc.bytesFrom(v.cell.outputData);
  // xUDT amount is a little-endian u128 at the start of cell data.
  return bytes.length >= 16 ? ccc.numFromBytes(bytes.slice(0, 16)) : 0n;
}

/** Provider-side billing state; the summary cards and the table rows must agree, so both read this. */
export function vaultStatus(v: VaultCellInfo, tipBlock: bigint) {
  const isCkb = v.cell.cellOutput.type == null;
  const period = tryDecodePeriod(v.config.periodSince);
  const balance = vaultBalance(v);
  return {
    isCkb,
    period,
    balance,
    isDue: period !== null && tipBlock >= v.blockNumber + period - COLLECTION_LEAD_BLOCKS,
    // CKB vaults keep a fixed reserve that can never be charged.
    isDepleted: balance < (isCkb ? VAULT_CKB_RESERVE_SHANNONS : 0n) + v.config.amount,
  };
}

export function tryDecodePeriod(periodSince: bigint): bigint | null {
  try {
    return decodePeriodSince(periodSince);
  } catch {
    return null;
  }
}

export function tryParseBigInt(raw: string): bigint | null {
  try {
    return BigInt(raw);
  } catch {
    return null;
  }
}
