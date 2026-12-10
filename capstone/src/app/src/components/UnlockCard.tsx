import { shortHex, tryParseBigInt } from "../lib/format";
import type { PremiumAccessResponse } from "../lib/offer";
import { Alert, Badge, CopyButton, Icon, Spinner, TxLink } from "./ui";

interface UnlockCardProps {
  connected: boolean;
  canUnlock: boolean;
  busy: boolean;
  wakeNotice: string;
  error: string;
  result: PremiumAccessResponse | null;
  tipBlock: bigint;
  onUnlock: () => void;
  onRecheck: () => void;
}

/** Step 2: sign the server challenge and show the HTTP 402 access it grants. */
export function UnlockCard({
  connected,
  canUnlock,
  busy,
  wakeNotice,
  error,
  result,
  tipBlock,
  onUnlock,
  onRecheck,
}: UnlockCardProps) {
  const expiry = result ? tryParseBigInt(result.access.expiresAtBlock) : null;
  const blocksLeft = expiry === null ? null : expiry - tipBlock;

  return (
    <section className="card" aria-labelledby="step2-title">
      <div className="card-head">
        <span className="step-no" aria-hidden="true">
          2
        </span>
        <div>
          <h2 id="step2-title">Unlock HTTP 402 endpoint</h2>
          <p>Prove your subscription by signing a one-time challenge.</p>
        </div>
      </div>

      <div className="stack">
        <p className="small muted">
          Signs the server-reconstructed canonical challenge message with your wallet (
          <code>EvmPersonal</code> for MetaMask or <code>CkbSecp256k1</code>) and verifies
          your on-chain payment within <code>(effectiveTip - (N + G), effectiveTip]</code>.
        </p>

        <div className="field">
          <div className="btn-row">
            <button
              type="button"
              className="btn btn-primary"
              disabled={!canUnlock || busy}
              aria-busy={busy}
              onClick={onUnlock}
            >
              {busy ? <Spinner /> : <Icon name="key" />}
              {busy ? "Waiting…" : "Sign challenge & unlock"}
            </button>
            {result && (
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={onRecheck}
              >
                Re-verify with bearer token
              </button>
            )}
          </div>
          {!connected && (
            <span className="hint">Connect your wallet to sign the challenge.</span>
          )}
        </div>

        {wakeNotice && (
          <Alert tone="info" busy>
            {wakeNotice}
          </Alert>
        )}
        {error && <Alert tone="danger">{error}</Alert>}

        {result && (
          <div className="panel">
            <div>
              <Badge tone="ok">
                <Icon name="success" size={13} />
                200 OK · Premium unlocked
              </Badge>
            </div>
            <dl className="dl">
              <dt>Payload</dt>
              <dd className="mono">{JSON.stringify(result.resource)}</dd>
              <dt>Last payment tx</dt>
              <dd>
                <TxLink hash={result.access.lastPaymentTxHash} />
              </dd>
              <dt>Access valid until</dt>
              <dd className="mono">
                Block #{result.access.expiresAtBlock} (
                {blocksLeft === null
                  ? "unknown"
                  : blocksLeft > 0n
                    ? `${blocksLeft.toString()} blocks left`
                    : "expired"}
                )
              </dd>
              <dt>Session token</dt>
              <dd>
                <span className="inline">
                  <span className="mono">{shortHex(result.sessionToken)}</span>
                  <CopyButton value={result.sessionToken} label="session token" />
                </span>
              </dd>
            </dl>
          </div>
        )}
      </div>
    </section>
  );
}
