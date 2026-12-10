import { useMemo } from "react";
import { VAULT_CKB_RESERVE_SHANNONS, type VaultCellInfo } from "@autopay/sdk";
import { formatAmount, formatCkb, shortHex, tryDecodePeriod, vaultBalance } from "../lib/format";
import { ActionMessage, Badge, Icon, Spinner, TxLink } from "./ui";

interface ProviderViewProps {
  connected: boolean;
  vaults: VaultCellInfo[];
  tipBlock: bigint;
  filterAddr: string;
  onFilterAddrChange: (value: string) => void;
  scanning: boolean;
  onScan: () => void;
  actionMessage: string;
  onConnect: () => void;
}

/** Provider tab: scan controls, aggregate stats and the table of vaults paying this provider. */
export function ProviderView({
  connected,
  vaults,
  tipBlock,
  filterAddr,
  onFilterAddrChange,
  scanning,
  onScan,
  actionMessage,
  onConnect,
}: ProviderViewProps) {
  const summary = useMemo(() => {
    let totalCkbLocked = 0n;
    let ckbRecurringPerPeriod = 0n;
    let totalXudtLocked = 0n;
    let xudtRecurringPerPeriod = 0n;
    let dueCount = 0;
    let depletedCount = 0;

    for (const v of vaults) {
      const period = tryDecodePeriod(v.config.periodSince);
      if (period !== null && tipBlock >= v.blockNumber + period - 3n) {
        dueCount += 1;
      }

      if (v.cell.cellOutput.type == null) {
        totalCkbLocked += v.cell.cellOutput.capacity;
        const free =
          v.cell.cellOutput.capacity > VAULT_CKB_RESERVE_SHANNONS
            ? v.cell.cellOutput.capacity - VAULT_CKB_RESERVE_SHANNONS
            : 0n;
        if (free < v.config.amount) {
          depletedCount += 1;
        } else {
          ckbRecurringPerPeriod += v.config.amount;
        }
      } else {
        const bal = vaultBalance(v);
        totalXudtLocked += bal;
        if (bal < v.config.amount) {
          depletedCount += 1;
        } else {
          xudtRecurringPerPeriod += v.config.amount;
        }
      }
    }

    return {
      totalCkbLocked,
      ckbRecurringPerPeriod,
      totalXudtLocked,
      xudtRecurringPerPeriod,
      dueCount,
      depletedCount,
    };
  }, [vaults, tipBlock]);

  return (
    <>
      <section className="card" aria-labelledby="provider-scan-title">
        <div className="card-head">
          <div>
            <h2 id="provider-scan-title">Scan provider vaults</h2>
            <p>Find every active vault locked to a provider.</p>
          </div>
        </div>
        <div className="stack">
          <form
            className="field"
            onSubmit={(e) => {
              e.preventDefault();
              onScan();
            }}
          >
            <label className="label" htmlFor="provider-addr">
              Provider CKB address <span className="muted">(optional)</span>
            </label>
            <div className="row">
              <input
                id="provider-addr"
                className="input"
                value={filterAddr}
                onChange={(e) => onFilterAddrChange(e.target.value)}
                placeholder="ckt1…"
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="go"
                aria-describedby="provider-addr-hint"
              />
              <button
                type="submit"
                className="btn btn-primary"
                disabled={!connected || scanning}
                aria-busy={scanning}
              >
                {scanning && <Spinner />}
                {scanning ? "Scanning…" : "Scan vaults"}
              </button>
            </div>
            <span id="provider-addr-hint" className="hint">
              Defaults to the fetched offer&apos;s provider, or your connected wallet.
            </span>
          </form>
          <ActionMessage message={actionMessage} />
        </div>
      </section>

      <div className="stats">
        <div className="stat">
          <span className="stat-label">Locked CKB</span>
          <span className="stat-value">
            {formatCkb(summary.totalCkbLocked)} <small>CKB</small>
          </span>
          <span className="stat-hint">
            {formatCkb(summary.ckbRecurringPerPeriod)} CKB / period recurring
          </span>
        </div>
        <div className="stat">
          <span className="stat-label">Locked xUDT</span>
          <span className="stat-value">
            {summary.totalXudtLocked.toString()} <small>units</small>
          </span>
          <span className="stat-hint">
            {summary.xudtRecurringPerPeriod.toString()} units / period recurring
          </span>
        </div>
        <div className="stat">
          <span className="stat-label">Due for collection</span>
          <span className="stat-value">{summary.dueCount}</span>
          <span className="stat-hint">Period elapsed, ready to charge</span>
        </div>
        <div className="stat">
          <span className="stat-label">Depleted</span>
          <span className="stat-value">{summary.depletedCount}</span>
          <span className="stat-hint">Closeable once due</span>
        </div>
      </div>

      <section className="card" aria-labelledby="provider-vaults-title">
        <div className="card-head">
          <div>
            <h2 id="provider-vaults-title">Active vaults ({vaults.length})</h2>
            <p>Subscribers currently funding your offer.</p>
          </div>
        </div>

        {vaults.length === 0 ? (
          <div className="empty">
            <strong>{connected ? "No vaults found" : "Wallet not connected"}</strong>
            <p>
              {connected
                ? "No active vaults found for this provider lock prefix. Run a scan after subscribers create vaults."
                : "Connect a wallet to scan for the vaults paying you."}
            </p>
            {!connected && (
              <button type="button" className="btn btn-primary" onClick={onConnect}>
                <Icon name="wallet" size={18} />
                Connect wallet
              </button>
            )}
          </div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Vault</th>
                  <th scope="col">Owner lock</th>
                  <th scope="col">Balance &amp; charge</th>
                  <th scope="col">Base block / period</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {vaults.map((v) => {
                  const key = `${v.cell.outPoint.txHash}:${v.cell.outPoint.index.toString()}`;
                  const isCkb = v.cell.cellOutput.type == null;
                  const period = tryDecodePeriod(v.config.periodSince);
                  const isDue = period !== null && tipBlock >= v.blockNumber + period - 3n;
                  const bal = vaultBalance(v);
                  const isDepleted = isCkb
                    ? bal < VAULT_CKB_RESERVE_SHANNONS + v.config.amount
                    : bal < v.config.amount;

                  return (
                    <tr key={key}>
                      <td data-label="Vault">
                        <TxLink hash={v.cell.outPoint.txHash} suffix={`:${v.cell.outPoint.index.toString()}`} />
                      </td>
                      <td data-label="Owner lock" className="mono">
                        {shortHex(v.config.ownerLockHash)}
                      </td>
                      <td data-label="Balance">
                        <div>
                          <b className="num">{formatAmount(bal, isCkb)}</b>
                          <div className="muted small">
                            Charge: {formatAmount(v.config.amount, isCkb)}
                          </div>
                        </div>
                      </td>
                      <td data-label="Base block" className="mono">
                        #{v.blockNumber.toString()} (
                        {period !== null ? `+${period.toString()}` : "invalid"})
                      </td>
                      <td data-label="Status">
                        {period === null ? (
                          <Badge tone="danger">Malformed periodSince</Badge>
                        ) : isDepleted ? (
                          <Badge tone="danger">
                            {isDue ? "Depleted — ready to close" : "Depleted (waiting grace)"}
                          </Badge>
                        ) : isDue ? (
                          <Badge tone="warn">Due for collection</Badge>
                        ) : (
                          <Badge tone="ok">Active</Badge>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
