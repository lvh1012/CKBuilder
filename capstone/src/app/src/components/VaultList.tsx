import type { VaultCellInfo } from "@autopay/sdk";
import { ActionMessage, type ActionNote, Alert, Icon } from "./ui";
import { VaultCard } from "./VaultCard";

interface VaultListProps {
  connected: boolean;
  vaults: VaultCellInfo[];
  tipBlock: bigint;
  graceBlocks: bigint;
  lastPaymentBlock: bigint | null;
  actionBusy: boolean;
  actionNote: ActionNote | null;
  onConnect: () => void;
  onTopUp: (v: VaultCellInfo, amount: string) => void;
  onWithdraw: (v: VaultCellInfo, amount: string) => void;
  onCancel: (v: VaultCellInfo) => void;
}

/** Step 3: the subscriber's vaults, or an empty / not-connected state. */
export function VaultList({
  connected,
  vaults,
  tipBlock,
  graceBlocks,
  lastPaymentBlock,
  actionBusy,
  actionNote,
  onConnect,
  onTopUp,
  onWithdraw,
  onCancel,
}: VaultListProps) {
  return (
    <section className="card" aria-labelledby="vaults-title">
      <div className="card-head">
        <span className="step-no" aria-hidden="true">
          3
        </span>
        <div>
          <h2 id="vaults-title">Your vaults ({vaults.length})</h2>
          <p>Top up, withdraw from or cancel the vaults owned by your wallet.</p>
        </div>
      </div>

      <div className="stack">
        {actionBusy && (
          <Alert tone="info" busy>
            Waiting for wallet signature and on-chain confirmation…
          </Alert>
        )}
        <ActionMessage note={actionNote} />

        {vaults.length === 0 ? (
          <div className="empty">
            <strong>{connected ? "No active vaults yet" : "Wallet not connected"}</strong>
            <p>
              {connected
                ? "No active vaults found for your owner_lock. Create one in step 1 and it will appear here."
                : "Connect your wallet to see the vaults you own."}
            </p>
            {!connected && (
              <button type="button" className="btn btn-primary" onClick={onConnect}>
                <Icon name="wallet" size={18} />
                Connect wallet
              </button>
            )}
          </div>
        ) : (
          <div className="vaults">
            {vaults.map((v) => (
              <VaultCard
                key={`${v.cell.outPoint.txHash}:${v.cell.outPoint.index.toString()}`}
                vault={v}
                tipBlock={tipBlock}
                graceBlocks={graceBlocks}
                lastPaymentBlock={lastPaymentBlock}
                busy={actionBusy}
                onTopUp={onTopUp}
                onWithdraw={onWithdraw}
                onCancel={onCancel}
              />
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
