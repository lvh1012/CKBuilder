import { ccc } from "@ckb-ccc/connector-react";
import { shortHex } from "../lib/format";
import { Alert, Badge, CopyButton, Icon, Spinner } from "./ui";

interface WalletStatusProps {
  connected: boolean;
  ownerLock: ccc.Script | null;
  ownerAddress: string;
  ownerPlainCkb: bigint;
  ownerPlainCellCount: number;
  totalWalletCkb: bigint;
  tipBlock: bigint;
  refreshing: boolean;
  ownerValidationError: string;
  onRefresh: () => void;
  onConnect: () => void;
}

/** Connect prompt when logged out; owner lock, balances and chain tip when connected. */
export function WalletStatus({
  connected,
  ownerLock,
  ownerAddress,
  ownerPlainCkb,
  ownerPlainCellCount,
  totalWalletCkb,
  tipBlock,
  refreshing,
  ownerValidationError,
  onRefresh,
  onConnect,
}: WalletStatusProps) {
  return !connected ? (
    <section className="callout" aria-label="Wallet connection">
      <span className="callout-icon">
        <Icon name="wallet" size={22} />
      </span>
      <div className="callout-body">
        <strong>Connect a wallet to get started</strong>
        <span>
          Use MetaMask (pinned to OmniLock 0x12, flags 0x00) or a Secp256k1 CKB wallet to
          create vaults, unlock HTTP 402 endpoints, or manage active subscriptions.
        </span>
      </div>
      <button type="button" className="btn btn-primary" onClick={onConnect}>
        <Icon name="wallet" size={18} />
        Connect wallet
      </button>
    </section>
  ) : (
    <section className="stack" style={{ gap: 12 }} aria-label="Wallet and chain status">
      <div className="stats">
        <div className="stat">
          <span className="stat-label">Owner lock</span>
          <div>
            {ownerLock ? (
              <Badge tone="ok">
                Allowlisted ·{" "}
                {ownerLock.args.length === 46 ? "OmniLock 0x12" : "Secp256k1Blake160"}
              </Badge>
            ) : (
              <Badge tone="danger">Not allowlisted</Badge>
            )}
          </div>
          <div className="stat-hint">
            <span className="mono" title={ownerAddress}>
              {ownerAddress ? shortHex(ownerAddress) : "…"}
            </span>
            {ownerAddress && <CopyButton value={ownerAddress} label="owner address" />}
          </div>
        </div>
        <div className="stat">
          <span className="stat-label">Spendable CKB</span>
          <span className="stat-value">
            {ccc.fixedPointToString(ownerPlainCkb)} <small>CKB</small>
          </span>
          <span className="stat-hint">
            {ownerPlainCellCount} plain cell{ownerPlainCellCount === 1 ? "" : "s"} at
            owner_lock
          </span>
        </div>
        <div className="stat">
          <span className="stat-label">Wallet total</span>
          <span className="stat-value">
            {ccc.fixedPointToString(totalWalletCkb)} <small>CKB</small>
          </span>
          <span className="stat-hint">Balance reported by your wallet</span>
        </div>
        <div className="stat">
          <div className="stat-row">
            <span className="stat-label">Chain tip</span>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={refreshing}
              aria-busy={refreshing}
              onClick={onRefresh}
            >
              {refreshing ? <Spinner /> : <Icon name="refresh" size={14} />}
              Refresh
            </button>
          </div>
          <span className="stat-value mono">#{tipBlock.toString()}</span>
          <span className="stat-hint">Latest block seen</span>
        </div>
      </div>
      {ownerValidationError && <Alert tone="danger">{ownerValidationError}</Alert>}
    </section>
  );
}
