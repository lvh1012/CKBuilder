import { useId, useState } from "react";
import { computePayableCharges, type VaultCellInfo } from "@autopay/sdk";
import { estimateMinutes, formatAmount, tryDecodePeriod, vaultBalance } from "../lib/format";
import { Alert, Badge, Icon, TxLink } from "./ui";

interface VaultCardProps {
  vault: VaultCellInfo;
  tipBlock: bigint;
  graceBlocks: bigint;
  /** Last payment block reported by the 402 gateway; null when the user has not unlocked yet. */
  lastPaymentBlock: bigint | null;
  busy: boolean;
  onTopUp: (v: VaultCellInfo, amount: string) => void;
  onWithdraw: (v: VaultCellInfo, amount: string) => void;
  onCancel: (v: VaultCellInfo) => void;
}

export function VaultCard({
  vault: v,
  tipBlock,
  graceBlocks,
  lastPaymentBlock,
  busy,
  onTopUp,
  onWithdraw,
  onCancel,
}: VaultCardProps) {
  const inputId = useId();
    const isCkb = v.cell.cellOutput.type == null;
    const period = tryDecodePeriod(v.config.periodSince);
    const nextChargeBlock = period !== null ? v.blockNumber + period : null;
    const blocksLeft =
      nextChargeBlock !== null && nextChargeBlock > tipBlock
        ? nextChargeBlock - tipBlock
        : 0n;
    const elapsedPct =
      period !== null && period > 0n
        ? Number(((period - (blocksLeft < period ? blocksLeft : period)) * 100n) / period)
        : 0;

    const bal = vaultBalance(v);
    const charges = computePayableCharges({
      mode: isCkb ? "ckb" : "xudt",
      depositAmount: bal,
      amount: v.config.amount,
    });

    const refBp = lastPaymentBlock ?? v.blockNumber;
    const gapBlocks =
      tipBlock > refBp + graceBlocks ? tipBlock - refBp - graceBlocks : 0n;
  const [amount, setAmount] = useState(isCkb ? "61" : "100");
  const [confirming, setConfirming] = useState(false);

  return (
    <article className="vault">
      <div className="vault-head">
        <div>
          <div className="stat-label">
            {isCkb ? "CKB vault" : "xUDT vault"} · charge{" "}
            {formatAmount(v.config.amount, isCkb)}
          </div>
          <div className="vault-balance">{formatAmount(bal, isCkb)}</div>
        </div>
        {period === null ? (
          <Badge tone="danger">Malformed periodSince</Badge>
        ) : blocksLeft === 0n ? (
          <Badge tone="warn">Due now</Badge>
        ) : charges <= 1n ? (
          <Badge tone="warn">Low balance</Badge>
        ) : (
          <Badge tone="ok">Active</Badge>
        )}
      </div>

      <div className="vault-metrics">
        <div className="metric">
          <span className="stat-label">Remaining charges</span>
          <strong>{charges.toString()}</strong>
        </div>
        <div className="metric">
          <span className="stat-label">Next charge</span>
          {period === null ? (
            <strong>Invalid period</strong>
          ) : (
            <>
              <strong>
                {blocksLeft === 0n ? "Due now" : `${blocksLeft.toString()} blocks`}
              </strong>
              <span className="small muted">
                of {period.toString()}-block period
                {blocksLeft > 0n && ` · ${estimateMinutes(blocksLeft)}`}
              </span>
              <div
                className={blocksLeft === 0n ? "bar due" : "bar"}
                role="progressbar"
                aria-label="Billing period elapsed"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={elapsedPct}
              >
                <span style={{ width: `${elapsedPct}%` }} />
              </div>
            </>
          )}
        </div>
        <div className="metric">
          <span className="stat-label">Vault cell</span>
          <TxLink hash={v.cell.outPoint.txHash} suffix={`:${v.cell.outPoint.index.toString()}`} />
          <span className="small muted">Base block #{v.blockNumber.toString()}</span>
        </div>
      </div>

      {charges <= 1n && (
        <Alert tone="warn">
          Low balance — top up right after the next charge.
        </Alert>
      )}

      <div className="vault-actions">
        <div className="field">
          <label className="label" htmlFor={inputId}>
            Amount to top up / withdraw
          </label>
          <div className="input-group">
            <input
              id={inputId}
              className="input"
              inputMode={isCkb ? "decimal" : "numeric"}
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
            <span className="input-suffix">{isCkb ? "CKB" : "units"}</span>
          </div>
        </div>
        <div className="btn-row">
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => onTopUp(v, amount.trim())}
          >
            <Icon name="plus" />
            Top up
          </button>
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => onWithdraw(v, amount.trim())}
          >
            <Icon name="withdraw" />
            Withdraw
          </button>
          {confirming ? (
            <>
              <span className="small">Cancel this vault and reclaim its funds?</span>
              <button
                type="button"
                className="btn btn-danger-solid"
                disabled={busy}
                onClick={() => {
                  setConfirming(false);
                  onCancel(v);
                }}
              >
                Yes, cancel vault
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setConfirming(false)}
              >
                Keep vault
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy}
              onClick={() => setConfirming(true)}
            >
              Cancel vault
            </button>
          )}
        </div>
      </div>

      {gapBlocks > 0n && (
        <Alert tone="warn">
          Timing note: modifying now resets since and interrupts 402 access for{" "}
          {gapBlocks.toString()} blocks (Bt - Bp &gt; G).
        </Alert>
      )}
    </article>
  );
}
