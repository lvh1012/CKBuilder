import { ccc } from "@ckb-ccc/connector-react";
import { SHANNONS_PER_CKB, decodePeriodSince, type VaultCellInfo } from "@autopay/sdk";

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
