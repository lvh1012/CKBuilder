import { ccc } from "@ckb-ccc/connector-react";
import { TESTNET_VAULT_DEPLOYMENT, VAULT_CKB_RESERVE_SHANNONS } from "@autopay/sdk";
import { estimateMinutes, shortHex } from "../lib/format";
import type { ParsedOfferState } from "../lib/offer";
import { Alert, Badge, CopyButton, Icon, Spinner, TxLink } from "./ui";

export type SyncStage =
  | "idle"
  | "signing"
  | "pending"
  | "proposed"
  | "committed"
  | "indexer_synced"
  | "error";

const SYNC_STEPS: Array<{ key: SyncStage; label: string }> = [
  { key: "signing", label: "Signing" },
  { key: "pending", label: "Pending" },
  { key: "proposed", label: "Proposed" },
  { key: "committed", label: "Committed" },
  { key: "indexer_synced", label: "Indexed" },
];

// While any of these is current, a vault transaction is still in flight.
const SYNC_IN_FLIGHT: SyncStage[] = ["signing", "pending", "proposed", "committed"];

function SyncProgress({ stage, errorText }: { stage: SyncStage; errorText: string }) {
  if (stage === "idle") return null;
  const currentIdx = SYNC_STEPS.findIndex((s) => s.key === stage);
  return (
    <div className="stack" style={{ gap: 12 }}>
      <ol className="progress" aria-label="Transaction progress">
        {SYNC_STEPS.map((s, idx) => {
          const isDone = stage === "indexer_synced" || (currentIdx > idx && stage !== "error");
          const isActive = currentIdx === idx && stage !== "indexer_synced" && stage !== "error";
          return (
            <li
              key={s.key}
              className={isDone ? "done" : isActive ? "active" : undefined}
              aria-current={isActive ? "step" : undefined}
            >
              <span className="node">
                {isDone ? <Icon name="check" size={14} /> : isActive ? <Spinner /> : idx + 1}
              </span>
              {s.label}
              <span className="sr-only">{isDone ? " (done)" : isActive ? " (in progress)" : ""}</span>
            </li>
          );
        })}
      </ol>
      {errorText && <Alert tone="danger">{errorText}</Alert>}
    </div>
  );
}

interface OfferCardProps {
  apiUrl: string;
  onApiUrlChange: (value: string) => void;
  offerLoading: boolean;
  onFetch: () => void;
  wakeNotice: string;
  offerError: string;
  parsedOffer: ParsedOfferState | null;
  offerValidated: boolean;
  xudtVaultReserveCkb: bigint;
  depositInput: string;
  onDepositChange: (value: string) => void;
  payableCharges: bigint;
  deadlockWarning: string;
  createBlockedReason: string;
  syncStage: SyncStage;
  syncError: string;
  lastTxHash: string;
  onCreate: () => void;
}

/** Step 1: fetch the 402 offer, review its terms and create the vault. */
export function OfferCard({
  apiUrl,
  onApiUrlChange,
  offerLoading,
  onFetch,
  wakeNotice,
  offerError,
  parsedOffer,
  offerValidated,
  xudtVaultReserveCkb,
  depositInput,
  onDepositChange,
  payableCharges,
  deadlockWarning,
  createBlockedReason,
  syncStage,
  syncError,
  lastTxHash,
  onCreate,
}: OfferCardProps) {
  const sdkOffer = parsedOffer?.sdkOffer ?? null;
  const isVaultCodeCustom =
    sdkOffer !== null &&
    sdkOffer.vaultCodeHash.toLowerCase() !== TESTNET_VAULT_DEPLOYMENT.codeHash.toLowerCase();
  const createInFlight = SYNC_IN_FLIGHT.includes(syncStage);

  return (
    <section className="card" aria-labelledby="step1-title">
      <div className="card-head">
        <span className="step-no" aria-hidden="true">
          1
        </span>
        <div>
          <h2 id="step1-title">Review offer &amp; create vault</h2>
          <p>Fetch the provider&apos;s 402 offer, check the terms, then fund your vault.</p>
        </div>
      </div>

      <div className="stack">
        <form
          className="field"
          onSubmit={(e) => {
            e.preventDefault();
            onFetch();
          }}
        >
          <label className="label" htmlFor="api-url">
            Demo API URL
          </label>
          <div className="row">
            <input
              id="api-url"
              className="input"
              value={apiUrl}
              onChange={(e) => onApiUrlChange(e.target.value)}
              placeholder="http://localhost:4020"
              inputMode="url"
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="go"
            />
            <button
              type="submit"
              className="btn btn-primary"
              disabled={offerLoading}
              aria-busy={offerLoading}
            >
              {offerLoading && <Spinner />}
              {offerLoading ? "Fetching…" : "Fetch 402 offer"}
            </button>
          </div>
        </form>

        {wakeNotice && (
          <Alert tone="info" busy>
            {wakeNotice}
          </Alert>
        )}
        {offerError && <Alert tone="danger">{offerError}</Alert>}

        {!sdkOffer && !offerLoading && !offerError && (
          <div className="empty">
            <strong>No offer loaded yet</strong>
            <p>
              Fetch the offer to review price, billing period and vault terms before
              depositing anything.
            </p>
          </div>
        )}

        {sdkOffer && parsedOffer && (
          <>
            <div className="panel">
              <div className="offer-price">
                <span className="amount">
                  {sdkOffer.tokenType == null
                    ? ccc.fixedPointToString(sdkOffer.amount)
                    : sdkOffer.amount.toString()}
                </span>
                <span className="unit">{sdkOffer.tokenType == null ? "CKB" : "units"}</span>
                <span className="per">
                  every {sdkOffer.periodBlocks.toString()} blocks (
                  {estimateMinutes(sdkOffer.periodBlocks)})
                </span>
              </div>
              <div className="btn-row">
                <Badge>{sdkOffer.tokenType == null ? "CKB" : "xUDT"}</Badge>
                {offerValidated ? (
                  <Badge tone="ok">Verified by SDK</Badge>
                ) : (
                  <Badge tone="info">Not verified yet</Badge>
                )}
              </div>
              <dl className="dl">
                <dt>Grace window (G)</dt>
                <dd>{parsedOffer.graceBlocks.toString()} blocks</dd>
                <dt>Vault reserve</dt>
                <dd>
                  {sdkOffer.tokenType == null
                    ? ccc.fixedPointToString(VAULT_CKB_RESERVE_SHANNONS)
                    : xudtVaultReserveCkb.toString()}{" "}
                  CKB (reclaimed on cancel/close)
                </dd>
                <dt>Provider lock</dt>
                <dd className="mono">
                  {shortHex(ccc.Script.from(sdkOffer.providerLock).hash())}
                </dd>
                {sdkOffer.tokenType != null && (
                  <>
                    <dt>Token type</dt>
                    <dd className="mono">
                      {shortHex(ccc.Script.from(sdkOffer.tokenType).hash())}
                    </dd>
                  </>
                )}
              </dl>
              <details className="disclosure">
                <summary>Technical details</summary>
                <dl className="dl">
                  <dt>Offer ID</dt>
                  <dd className="mono">{sdkOffer.offerId}</dd>
                  <dt>API origin</dt>
                  <dd className="mono">{parsedOffer.origin}</dd>
                  <dt>Vault script</dt>
                  <dd className="mono">
                    {shortHex(sdkOffer.vaultCodeHash)} ({String(sdkOffer.vaultHashType)})
                  </dd>
                </dl>
              </details>
            </div>

            {isVaultCodeCustom && (
              <Alert tone="danger">
                <strong>Unverified vault code.</strong> Offer vaultCodeHash (
                {shortHex(sdkOffer.vaultCodeHash)}) does NOT match the audited Pudge
                Testnet deployment ({shortHex(TESTNET_VAULT_DEPLOYMENT.codeHash)}). Verify
                carefully before depositing funds!
              </Alert>
            )}

            <div className="field">
              <label className="label" htmlFor="deposit">
                {sdkOffer.tokenType == null ? "Vault deposit" : "Vault token deposit"}
              </label>
              <div className="input-group">
                <input
                  id="deposit"
                  className="input"
                  inputMode={sdkOffer.tokenType == null ? "decimal" : "numeric"}
                  value={depositInput}
                  onChange={(e) => onDepositChange(e.target.value)}
                  placeholder={sdkOffer.tokenType == null ? "251" : "500"}
                  aria-describedby="deposit-hint"
                />
                <span className="input-suffix">
                  {sdkOffer.tokenType == null ? "CKB" : "units"}
                </span>
              </div>
              <span id="deposit-hint" className="hint">
                {sdkOffer.tokenType == null
                  ? `Must be at least ${ccc.fixedPointToString(VAULT_CKB_RESERVE_SHANNONS)} CKB reserve + 1 charge. Period 1 is paid separately.`
                  : "Base units; must cover at least 1 charge. Period 1 is paid separately."}
              </span>
            </div>

            <div className="callout-inline">
              <strong>{payableCharges.toString()}</strong>
              <span>
                recurring charge{payableCharges === 1n ? "" : "s"} covered inside the
                vault, plus 1 immediate Period-1 charge on creation.
              </span>
            </div>

            {deadlockWarning && <Alert tone="warn">{deadlockWarning}</Alert>}

            <div className="field">
              <button
                type="button"
                className="btn btn-primary btn-block"
                disabled={Boolean(createBlockedReason) || createInFlight}
                aria-busy={createInFlight}
                aria-describedby={createBlockedReason ? "create-hint" : undefined}
                onClick={onCreate}
              >
                {createInFlight && <Spinner />}
                {createInFlight ? "Creating vault…" : "Create vault & pay period 1"}
              </button>
              {createBlockedReason && !createInFlight && (
                <span id="create-hint" className="hint">
                  {createBlockedReason}
                </span>
              )}
            </div>

            <SyncProgress stage={syncStage} errorText={syncError} />

            {lastTxHash && (
              <div className="stat-hint">
                Transaction <TxLink hash={lastTxHash} />
                <CopyButton value={lastTxHash} label="transaction hash" />
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}
