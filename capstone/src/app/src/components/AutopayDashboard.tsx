"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { ccc } from "@ckb-ccc/connector-react";
import {
  SHANNONS_PER_CKB,
  TESTNET_VAULT_DEPLOYMENT,
  VAULT_CKB_RESERVE_SHANNONS,
  buildCanonicalAuthMessage,
  cancel,
  computePayableCharges,
  createVault,
  decodePeriodSince,
  encodeAutopayAuthHeader,
  findPlainCkbCellsAtLock,
  listVaultsByOwner,
  listVaultsByProvider,
  partialWithdraw,
  resolveOwnerLockForSigner,
  topUp,
  validateOffer,
  waitForCommitAndIndexer,
  type Hex,
  type VaultCellInfo,
  type VaultOffer,
} from "@autopay/sdk";
import { Alert, Badge, CopyButton, Icon, Spinner } from "./ui";

const EXPLORER_TX = "https://pudge.explorer.nervos.org/transaction/";
const DEFAULT_API_URL =
  process.env.NEXT_PUBLIC_DEMO_API_URL ?? "http://localhost:4020";
// U1: Short periods (< 100 blocks) are NEVER enabled dynamically from untrusted API responses.
const ALLOW_SHORT_PERIOD_DEVNET =
  process.env.NEXT_PUBLIC_ALLOW_SHORT_PERIOD_DEVNET === "true";

const HEX_32B_RE = /^0x[0-9a-fA-F]{64}$/;
const CONTROL_NEWLINE_RE = /[\r\n]/;

type SyncStage =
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

interface OfferChallengeResponse {
  error?: string;
  origin: string;
  offer: {
    offerId: string;
    providerLock: { codeHash: string; hashType: string; args: string };
    tokenType: { codeHash: string; hashType: string; args: string } | null;
    amount: string;
    periodBlocks: string;
    graceBlocks: string;
    vaultCodeHash: string;
    vaultHashType: string;
    vaultCodeCellDep?: {
      outPoint: { txHash: string; index: number };
      depType: string;
    };
  };
  challenge: {
    nonce: string;
    expiresAt: string;
  };
}

interface ParsedOfferState {
  origin: string;
  sdkOffer: VaultOffer;
  graceBlocks: bigint;
  challenge: { nonce: string; expiresAt: string };
}

interface PremiumAccessResponse {
  status: string;
  resource: Record<string, unknown>;
  access: {
    ownerLockHash: string;
    lastPaymentTxHash: string;
    lastPaymentBlock: string;
    expiresAtBlock: string;
  };
  sessionToken: string;
}

function formatCkb(shannons: bigint): string {
  const whole = shannons / SHANNONS_PER_CKB;
  const frac = (shannons % SHANNONS_PER_CKB).toString().padStart(8, "0").replace(/0+$/, "");
  return frac ? `${whole.toString()}.${frac}` : whole.toString();
}

function estimateMinutes(blocks: bigint): string {
  const mins = (Number(blocks) * 8) / 60;
  return mins < 1 ? `~${Math.round(Number(blocks) * 8)}s` : `~${mins.toFixed(1)} min`;
}

function shortHex(h: string): string {
  return h.length > 18 ? `${h.slice(0, 10)}...${h.slice(-8)}` : h;
}

// The hash may come from an untrusted API response, so only well-formed tx hashes become links.
function TxLink({ hash, suffix = "" }: { hash: string; suffix?: string }) {
  if (!HEX_32B_RE.test(hash)) return <span className="mono">{shortHex(hash)}</span>;
  return (
    <a className="mono" href={EXPLORER_TX + hash} target="_blank" rel="noreferrer">
      {shortHex(hash)}
      {suffix} <Icon name="external" size={12} />
      <span className="sr-only"> (opens in explorer)</span>
    </a>
  );
}

function formatAmount(n: bigint, isCkb: boolean): string {
  return isCkb ? `${formatCkb(n)} CKB` : `${n.toString()} units`;
}

function vaultBalance(v: VaultCellInfo): bigint {
  if (v.cell.cellOutput.type == null) return v.cell.cellOutput.capacity;
  const bytes = ccc.bytesFrom(v.cell.outputData);
  // xUDT amount is a little-endian u128 at the start of cell data.
  return bytes.length >= 16 ? ccc.numFromBytes(bytes.slice(0, 16)) : 0n;
}

function toggleTheme() {
  const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem("theme", next);
  } catch {
    // Storage blocked (private mode): the choice still applies for this session.
  }
}

function tryDecodePeriod(periodSince: bigint): bigint | null {
  try {
    return decodePeriodSince(periodSince);
  } catch {
    return null;
  }
}

function tryParseBigInt(raw: string): bigint | null {
  try {
    return BigInt(raw);
  } catch {
    return null;
  }
}

function parseHttpUrl(raw: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error(`${label} is not a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label} must use http: or https: protocol`);
  }
  return parsed;
}

function parseOfferChallengeResponse(
  raw: OfferChallengeResponse,
  expectedApiUrl: string,
): ParsedOfferState {
  const expectedOrigin = parseHttpUrl(expectedApiUrl, "Demo API URL").origin;
  if (typeof raw?.origin !== "string" || CONTROL_NEWLINE_RE.test(raw.origin)) {
    throw new Error("Invalid origin in 402 response");
  }
  const reportedOrigin = parseHttpUrl(raw.origin, "402 response origin").origin;
  // U2: Prevent cross-origin challenge relay / session hijack!
  if (reportedOrigin !== expectedOrigin) {
    throw new Error(
      `Origin mismatch: API at ${expectedOrigin} returned challenge bound to ${reportedOrigin}`,
    );
  }

  if (!raw.offer || typeof raw.offer !== "object") {
    throw new Error("Missing offer object in 402 response");
  }
  if (
    !raw.challenge ||
    typeof raw.challenge.nonce !== "string" ||
    typeof raw.challenge.expiresAt !== "string" ||
    CONTROL_NEWLINE_RE.test(raw.challenge.nonce) ||
    CONTROL_NEWLINE_RE.test(raw.challenge.expiresAt)
  ) {
    throw new Error("Malformed challenge object in 402 response");
  }

  const o = raw.offer;
  const dep = o.vaultCodeCellDep ?? {
    outPoint: {
      txHash: TESTNET_VAULT_DEPLOYMENT.cellDep.outPoint.txHash,
      index: Number(TESTNET_VAULT_DEPLOYMENT.cellDep.outPoint.index),
    },
    depType: TESTNET_VAULT_DEPLOYMENT.cellDep.depType,
  };

  const sdkOffer: VaultOffer = {
    offerId: o.offerId,
    providerLock: ccc.Script.from({
      codeHash: o.providerLock.codeHash,
      hashType: o.providerLock.hashType,
      args: o.providerLock.args,
    }),
    tokenType: o.tokenType
      ? ccc.Script.from({
          codeHash: o.tokenType.codeHash,
          hashType: o.tokenType.hashType,
          args: o.tokenType.args,
        })
      : null,
    amount: BigInt(o.amount),
    periodBlocks: BigInt(o.periodBlocks),
    vaultCodeHash: o.vaultCodeHash as Hex,
    vaultHashType: ccc.hashTypeFrom(o.vaultHashType),
    vaultCodeCellDep: ccc.CellDep.from({
      outPoint: { txHash: dep.outPoint.txHash, index: dep.outPoint.index },
      depType: dep.depType,
    }),
  };

  const graceBlocks = BigInt(o.graceBlocks);
  if (graceBlocks < 0n) {
    throw new Error("Invalid negative graceBlocks in 402 offer");
  }

  return {
    origin: reportedOrigin,
    sdkOffer,
    graceBlocks,
    challenge: {
      nonce: raw.challenge.nonce,
      expiresAt: raw.challenge.expiresAt,
    },
  };
}

/**
 * Cold-start resilient fetch for Render Free Web Services (~30–50s wake-up after 15m idle).
 * Surfaces a friendly wake notice if the request takes > 3.5s and retries once on transient 502/503/504 or network error.
 */
async function fetchApiWithColdStart(
  url: string,
  init: RequestInit,
  onWakeNotice: (msg: string) => void,
): Promise<Response> {
  const MAX_ATTEMPTS = 2;
  const ATTEMPT_TIMEOUT_MS = 65_000;
  let lastError: unknown;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const controller = new AbortController();
    const wakeTimer = setTimeout(() => {
      onWakeNotice(
        attempt === 1
          ? "Waking up Demo API on Render Free (~30–50s on cold start)..."
          : "Still waking up Demo API (retry 2/2)...",
      );
    }, 3_500);
    const timeoutTimer = setTimeout(() => controller.abort(), ATTEMPT_TIMEOUT_MS);

    try {
      const res = await fetch(url, { ...init, signal: controller.signal });
      if ((res.status === 502 || res.status === 503 || res.status === 504) && attempt < MAX_ATTEMPTS) {
        onWakeNotice(`Demo API returned HTTP ${res.status} while waking up; retrying in 3s...`);
        await new Promise((r) => setTimeout(r, 3_000));
        continue;
      }
      return res;
    } catch (err) {
      lastError = err;
      if (attempt < MAX_ATTEMPTS) {
        onWakeNotice("Demo API is waking up on Render Free; retrying automatically in 3s...");
        await new Promise((r) => setTimeout(r, 3_000));
        continue;
      }
    } finally {
      clearTimeout(wakeTimer);
      clearTimeout(timeoutTimer);
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error("Demo API request failed after cold-start retry");
}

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

function DashboardInner() {
  const { open, disconnect, wallet } = ccc.useCcc();
  const signer = ccc.useSigner();

  const [tab, setTab] = useState<"subscriber" | "provider">("subscriber");
  const [apiUrl, setApiUrl] = useState(DEFAULT_API_URL);

  // Wallet & chain state
  const [ownerAddress, setOwnerAddress] = useState("");
  const [ownerLock, setOwnerLock] = useState<ccc.Script | null>(null);
  const [ownerValidationError, setOwnerValidationError] = useState("");
  const [ownerPlainCkb, setOwnerPlainCkb] = useState<bigint>(0n);
  const [ownerPlainCellCount, setOwnerPlainCellCount] = useState<number>(0);
  const [totalWalletCkb, setTotalWalletCkb] = useState<bigint>(0n);
  const [tipBlock, setTipBlock] = useState<bigint>(0n);

  // Offer & 402 challenge state (parsed & validated upfront — never in render!)
  const [parsedOffer, setParsedOffer] = useState<ParsedOfferState | null>(null);
  const [offerValidated, setOfferValidated] = useState(false);
  const [offerError, setOfferError] = useState("");
  const [apiWakeNotice, setApiWakeNotice] = useState("");
  const [depositInput, setDepositInput] = useState("251");
  const [deadlockWarning, setDeadlockWarning] = useState("");

  // Create vault + sync state
  const [syncStage, setSyncStage] = useState<SyncStage>("idle");
  const [syncError, setSyncError] = useState("");
  const [lastTxHash, setLastTxHash] = useState("");

  // Premium unlock state
  const [premiumResult, setPremiumResult] = useState<PremiumAccessResponse | null>(null);
  const [premiumError, setPremiumError] = useState("");

  // Vault lists
  const [subscriberVaults, setSubscriberVaults] = useState<VaultCellInfo[]>([]);
  const [providerVaults, setProviderVaults] = useState<VaultCellInfo[]>([]);
  const [vaultActionMsg, setVaultActionMsg] = useState("");
  const [actionBusy, setActionBusy] = useState(false);
  const [modifyInputs, setModifyInputs] = useState<Record<string, string>>({});
  const [providerFilterAddr, setProviderFilterAddr] = useState("");
  const [cancelConfirmKey, setCancelConfirmKey] = useState<string | null>(null);

  // Per-action loading flags so every async button can show progress instead of silently waiting.
  const [offerLoading, setOfferLoading] = useState(false);
  const [unlockBusy, setUnlockBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [scanning, setScanning] = useState(false);

  const sdkOffer = parsedOffer?.sdkOffer ?? null;
  const graceBlocks = parsedOffer?.graceBlocks ?? 15n;

  const fetchOffer = useCallback(async (): Promise<ParsedOfferState | null> => {
    setOfferError("");
    setOfferValidated(false);
    setApiWakeNotice("");
    setOfferLoading(true);
    try {
      const targetUrl = parseHttpUrl(apiUrl, "Demo API URL");
      const res = await fetchApiWithColdStart(
        `${targetUrl.origin}/premium`,
        { method: "GET" },
        setApiWakeNotice,
      );
      const json = (await res.json()) as OfferChallengeResponse;
      if (res.status === 429) {
        setOfferError("Demo API returned 429 Too Many Requests (nonce store full). Retry shortly.");
        return null;
      }

      const parsed = parseOfferChallengeResponse(json, targetUrl.origin);

      // U4: Validate offer against SDK rules (periodBlocks >= 100, non-ACP providerLock, valid cellDep)
      if (signer) {
        await validateOffer(signer.client, parsed.sdkOffer, {
          allowShortPeriodDevnet: ALLOW_SHORT_PERIOD_DEVNET,
        });
        setOfferValidated(true);
      } else if (!ALLOW_SHORT_PERIOD_DEVNET && parsed.sdkOffer.periodBlocks < 100n) {
        throw new Error(
          `Unsafe offer rejected: periodBlocks=${parsed.sdkOffer.periodBlocks.toString()} is below minimum 100 blocks`,
        );
      }

      setParsedOffer(parsed);
      return parsed;
    } catch (e) {
      setParsedOffer(null);
      setOfferError(
        `Offer check failed for ${apiUrl}: ${e instanceof Error ? e.message : String(e)}`,
      );
      return null;
    } finally {
      setApiWakeNotice("");
      setOfferLoading(false);
    }
  }, [apiUrl, signer]);

  // Re-validate fetched offer as soon as wallet connects
  useEffect(() => {
    if (!signer || !parsedOffer || offerValidated) return;
    validateOffer(signer.client, parsedOffer.sdkOffer, {
      allowShortPeriodDevnet: ALLOW_SHORT_PERIOD_DEVNET,
    })
      .then(() => {
        setOfferValidated(true);
        setOfferError("");
      })
      .catch((e) => {
        setOfferValidated(false);
        setOfferError(
          `Offer rejected by SDK validation: ${e instanceof Error ? e.message : String(e)}`,
        );
      });
  }, [signer, parsedOffer, offerValidated]);

  const refreshWalletAndVaults = useCallback(async () => {
    if (!signer) return;
    setOwnerValidationError("");
    setRefreshing(true);

    try {
      const [recAddr, totalBal, currentTip] = await Promise.all([
        signer.getRecommendedAddress(),
        signer.getBalance(),
        signer.client.getTip(),
      ]);
      setOwnerAddress(recAddr);
      setTotalWalletCkb(totalBal);
      setTipBlock(currentTip);

      let validatedLock: ccc.Script;
      try {
        validatedLock = await resolveOwnerLockForSigner(signer);
        setOwnerLock(validatedLock);
      } catch (err) {
        setOwnerLock(null);
        setOwnerValidationError(err instanceof Error ? err.message : String(err));
        return;
      }

      const plainCells = await findPlainCkbCellsAtLock(signer.client, validatedLock, 50);
      setOwnerPlainCellCount(plainCells.length);
      setOwnerPlainCkb(plainCells.reduce((sum, c) => sum + c.cellOutput.capacity, 0n));

      const vaultCodeHash = (sdkOffer?.vaultCodeHash ??
        TESTNET_VAULT_DEPLOYMENT.codeHash) as Hex;
      const vaultHashType = sdkOffer?.vaultHashType ?? TESTNET_VAULT_DEPLOYMENT.hashType;

      const owned: VaultCellInfo[] = [];
      for await (const v of listVaultsByOwner(
        signer.client,
        { codeHash: vaultCodeHash, hashType: vaultHashType },
        validatedLock.hash() as Hex,
      )) {
        owned.push(v);
      }
      setSubscriberVaults(owned);
    } catch (err) {
      setVaultActionMsg(`Refresh failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRefreshing(false);
    }
  }, [signer, sdkOffer]);

  const refreshProviderVaults = useCallback(async () => {
    if (!signer) return;
    setScanning(true);
    try {
      let targetOffer: VaultOffer | null = sdkOffer;
      if (!targetOffer) {
        const providerLock = providerFilterAddr
          ? (await ccc.Address.fromString(providerFilterAddr, signer.client)).script
          : (await signer.getRecommendedAddressObj()).script;
        targetOffer = {
          offerId: "provider-scan",
          providerLock,
          tokenType: null,
          amount: 61n * SHANNONS_PER_CKB,
          periodBlocks: 100n,
          vaultCodeHash: TESTNET_VAULT_DEPLOYMENT.codeHash,
          vaultHashType: TESTNET_VAULT_DEPLOYMENT.hashType,
          vaultCodeCellDep: TESTNET_VAULT_DEPLOYMENT.cellDep,
        };
      }
      const list: VaultCellInfo[] = [];
      for await (const v of listVaultsByProvider(signer.client, targetOffer)) {
        list.push(v);
      }
      setProviderVaults(list);
      setTipBlock(await signer.client.getTip());
    } catch (err) {
      setVaultActionMsg(
        `Provider scan failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setScanning(false);
    }
  }, [signer, sdkOffer, providerFilterAddr]);

  useEffect(() => {
    void refreshWalletAndVaults();
  }, [refreshWalletAndVaults]);

  const depositBigInt = useMemo(() => {
    try {
      if (!sdkOffer) return 0n;
      const trimmed = depositInput.trim();
      if (!trimmed) return 0n;
      if (sdkOffer.tokenType == null) {
        return ccc.fixedPointFrom(trimmed);
      }
      return BigInt(trimmed);
    } catch {
      return 0n;
    }
  }, [depositInput, sdkOffer]);

  // U5: Compute exact xUDT vault reserve dynamically via occupiedSize + 16
  const xudtVaultReserveCkb = useMemo(() => {
    if (!sdkOffer?.tokenType) return 129n;
    try {
      const dummyVaultLock = ccc.Script.from({
        codeHash: sdkOffer.vaultCodeHash,
        hashType: sdkOffer.vaultHashType,
        args: `0x${"00".repeat(88)}`,
      });
      const occupied = ccc.CellOutput.from({
        capacity: 0n,
        lock: dummyVaultLock,
        type: ccc.Script.from(sdkOffer.tokenType),
      }).occupiedSize;
      return BigInt(occupied + 16);
    } catch {
      return 214n;
    }
  }, [sdkOffer]);

  const payableCharges = useMemo(() => {
    if (!sdkOffer) return 0n;
    return computePayableCharges({
      mode: sdkOffer.tokenType == null ? "ckb" : "xudt",
      depositAmount: depositBigInt,
      amount: sdkOffer.amount,
      reserveCapacity: VAULT_CKB_RESERVE_SHANNONS,
    });
  }, [sdkOffer, depositBigInt]);

  // U4: Pre-sign 0-cell deadlock warning covering BOTH CKB and xUDT modes
  useEffect(() => {
    if (!sdkOffer || !ownerLock) {
      setDeadlockWarning("");
      return;
    }
    if (ownerPlainCellCount === 0) {
      setDeadlockWarning(
        "No plain-CKB cell found at your pinned owner_lock address. Fund at least 61 CKB (Secp256k1) or 63 CKB (OmniLock 0x12) to create, top up, or cancel a vault.",
      );
      return;
    }

    let ckbNeededShannons: bigint;
    if (sdkOffer.tokenType == null) {
      ckbNeededShannons = depositBigInt + sdkOffer.amount;
    } else {
      const providerLock = ccc.Script.from(sdkOffer.providerLock);
      const tokenType = ccc.Script.from(sdkOffer.tokenType);
      const payoutCap =
        BigInt(
          ccc.CellOutput.from({ capacity: 0n, lock: providerLock, type: tokenType }).occupiedSize +
            16,
        ) * SHANNONS_PER_CKB;
      ckbNeededShannons = xudtVaultReserveCkb * SHANNONS_PER_CKB + payoutCap;
    }

    if (
      ownerPlainCellCount === 1 &&
      ownerPlainCkb - ckbNeededShannons < 65n * SHANNONS_PER_CKB
    ) {
      setDeadlockWarning(
        "0-cell deadlock warning: this transaction may consume your last plain-CKB cell at owner_lock with no plain-CKB change output, preventing cancel/rescue until you fund >= 63 CKB back to owner_lock.",
      );
    } else {
      setDeadlockWarning("");
    }
  }, [sdkOffer, ownerLock, ownerPlainCellCount, ownerPlainCkb, depositBigInt, xudtVaultReserveCkb]);

  async function handleCreateVault() {
    if (!signer || !sdkOffer || !offerValidated) return;
    setSyncError("");
    setVaultActionMsg("");
    setLastTxHash("");
    setSyncStage("signing");

    try {
      // U4: Pre-sign dry-run to surface exact SDK 0-cell deadlock warnings BEFORE broadcasting
      const preview = await createVault(signer, {
        offer: sdkOffer,
        depositAmount: depositBigInt,
        allowShortPeriodDevnet: ALLOW_SHORT_PERIOD_DEVNET,
        buildOnly: true,
      });
      if (preview.warnings.length > 0) {
        setDeadlockWarning(preview.warnings.join(" "));
      }

      const res = await createVault(signer, {
        offer: sdkOffer,
        depositAmount: depositBigInt,
        allowShortPeriodDevnet: ALLOW_SHORT_PERIOD_DEVNET,
      });

      if (res.warnings.length > 0) {
        setDeadlockWarning(res.warnings.join(" "));
      }
      setLastTxHash(res.txHash);
      setSyncStage("pending");

      await waitForCommitAndIndexer(signer.client, res.txHash, {
        timeoutMs: 180_000,
        pollMs: 2_000,
        onStatus: (st) => {
          if (
            st === "pending" ||
            st === "proposed" ||
            st === "committed" ||
            st === "indexer_synced"
          ) {
            setSyncStage(st);
          }
        },
      });

      await refreshWalletAndVaults();
    } catch (err) {
      setSyncStage("error");
      setSyncError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleUnlockPremium() {
    if (!signer) return;
    setPremiumError("");
    setPremiumResult(null);
    setUnlockBusy(true);

    try {
      const targetUrl = parseHttpUrl(apiUrl, "Demo API URL");
      const fresh = await fetchOffer();
      if (!fresh) return;

      // U2: Double-check origin matches requested API origin before signing
      if (fresh.origin !== targetUrl.origin) {
        throw new Error(
          `Refusing to sign cross-origin challenge: expected ${targetUrl.origin}, got ${fresh.origin}`,
        );
      }

      const canonicalMsg = buildCanonicalAuthMessage({
        origin: fresh.origin,
        offerId: fresh.sdkOffer.offerId,
        nonce: fresh.challenge.nonce,
        expiresAt: fresh.challenge.expiresAt,
      });

      const sig = await signer.signMessage(canonicalMsg);
      const header = encodeAutopayAuthHeader({
        nonce: fresh.challenge.nonce,
        signature: sig.signature,
        identity: sig.identity,
        signType: sig.signType,
      });

      const res = await fetchApiWithColdStart(
        `${targetUrl.origin}/premium`,
        {
          method: "GET",
          headers: { "X-Autopay-Auth": header },
        },
        setApiWakeNotice,
      );
      const body = (await res.json()) as Record<string, unknown>;
      if (res.status !== 200) {
        setPremiumError(`HTTP ${res.status}: ${JSON.stringify(body)}`);
        return;
      }
      setPremiumResult(body as unknown as PremiumAccessResponse);
      setTipBlock(await signer.client.getTip());
    } catch (err) {
      setPremiumError(err instanceof Error ? err.message : String(err));
    } finally {
      setApiWakeNotice("");
      setUnlockBusy(false);
    }
  }

  async function handleRecheckSessionToken() {
    if (!premiumResult) return;
    setPremiumError("");
    setApiWakeNotice("");
    setUnlockBusy(true);
    try {
      const targetUrl = parseHttpUrl(apiUrl, "Demo API URL");
      const res = await fetchApiWithColdStart(
        `${targetUrl.origin}/premium`,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${premiumResult.sessionToken}` },
        },
        setApiWakeNotice,
      );
      const body = (await res.json()) as Record<string, unknown>;
      if (res.status !== 200) {
        setPremiumError(`Bearer re-check returned HTTP ${res.status}: ${JSON.stringify(body)}`);
        return;
      }
      setPremiumResult(body as unknown as PremiumAccessResponse);
      if (signer) setTipBlock(await signer.client.getTip());
    } catch (err) {
      setPremiumError(err instanceof Error ? err.message : String(err));
    } finally {
      setApiWakeNotice("");
      setUnlockBusy(false);
    }
  }

  async function handleTopUp(v: VaultCellInfo) {
    if (!signer || actionBusy) return;
    setVaultActionMsg("");
    setActionBusy(true);
    try {
      const key = `${v.cell.outPoint.txHash}:${v.cell.outPoint.index.toString()}`;
      const rawVal = modifyInputs[key]?.trim() ?? (v.cell.cellOutput.type == null ? "61" : "100");
      const addAmount =
        v.cell.cellOutput.type == null ? ccc.fixedPointFrom(rawVal) : BigInt(rawVal);

      const parsedBp = premiumResult
        ? tryParseBigInt(premiumResult.access.lastPaymentBlock)
        : null;
      const lastPaymentBlock = parsedBp ?? v.blockNumber;

      const res = await topUp(signer, {
        vaultCell: v.cell,
        vaultCodeCellDep: sdkOffer?.vaultCodeCellDep ?? TESTNET_VAULT_DEPLOYMENT.cellDep,
        addAmount,
        lastPaymentBlock,
        graceBlocks,
        currentTip: tipBlock,
      });
      setVaultActionMsg(
        `Top-up sent: ${res.txHash}${res.warning ? ` | ${res.warning}` : ""}`,
      );
      await waitForCommitAndIndexer(signer.client, res.txHash);
      await refreshWalletAndVaults();
    } catch (err) {
      setVaultActionMsg(`Top-up failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setActionBusy(false);
    }
  }

  async function handleWithdraw(v: VaultCellInfo) {
    if (!signer || actionBusy) return;
    setVaultActionMsg("");
    setActionBusy(true);
    try {
      const key = `${v.cell.outPoint.txHash}:${v.cell.outPoint.index.toString()}`;
      const rawVal = modifyInputs[key]?.trim() ?? (v.cell.cellOutput.type == null ? "61" : "100");
      const withdrawAmount =
        v.cell.cellOutput.type == null ? ccc.fixedPointFrom(rawVal) : BigInt(rawVal);

      const parsedBp = premiumResult
        ? tryParseBigInt(premiumResult.access.lastPaymentBlock)
        : null;
      const lastPaymentBlock = parsedBp ?? v.blockNumber;

      const res = await partialWithdraw(signer, {
        vaultCell: v.cell,
        vaultCodeCellDep: sdkOffer?.vaultCodeCellDep ?? TESTNET_VAULT_DEPLOYMENT.cellDep,
        withdrawAmount,
        lastPaymentBlock,
        graceBlocks,
        currentTip: tipBlock,
      });
      setVaultActionMsg(
        `Partial withdraw sent: ${res.txHash}${res.warning ? ` | ${res.warning}` : ""}`,
      );
      await waitForCommitAndIndexer(signer.client, res.txHash);
      await refreshWalletAndVaults();
    } catch (err) {
      setVaultActionMsg(`Withdraw failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setActionBusy(false);
    }
  }

  async function handleCancel(v: VaultCellInfo) {
    if (!signer || actionBusy) return;
    setVaultActionMsg("");
    setActionBusy(true);
    try {
      const res = await cancel(signer, [v.cell], {
        vaultCodeCellDep: sdkOffer?.vaultCodeCellDep ?? TESTNET_VAULT_DEPLOYMENT.cellDep,
      });
      setVaultActionMsg(`Cancel sent: ${res.txHash}`);
      await waitForCommitAndIndexer(signer.client, res.txHash);
      await refreshWalletAndVaults();
    } catch (err) {
      setVaultActionMsg(`Cancel failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setActionBusy(false);
    }
  }

  const providerSummary = useMemo(() => {
    let totalCkbLocked = 0n;
    let ckbRecurringPerPeriod = 0n;
    let totalXudtLocked = 0n;
    let xudtRecurringPerPeriod = 0n;
    let dueCount = 0;
    let depletedCount = 0;

    for (const v of providerVaults) {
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
  }, [providerVaults, tipBlock]);

  const isVaultCodeCustom =
    sdkOffer !== null &&
    sdkOffer.vaultCodeHash.toLowerCase() !== TESTNET_VAULT_DEPLOYMENT.codeHash.toLowerCase();

  const createBlockedReason = !signer
    ? "Connect your wallet to create a vault."
    : !ownerLock
      ? "Your wallet's owner lock is not allowlisted."
      : !offerValidated
        ? "Waiting for the offer to pass SDK validation."
        : payableCharges < 1n
          ? "Deposit must cover at least one recurring charge."
          : "";
  const createInFlight = SYNC_IN_FLIGHT.includes(syncStage);

  const premiumExpiry = premiumResult ? tryParseBigInt(premiumResult.access.expiresAtBlock) : null;
  const premiumBlocksLeft = premiumExpiry === null ? null : premiumExpiry - tipBlock;

  // Handlers write plain strings and every failure message contains "failed".
  const actionMsgTone = /failed/i.test(vaultActionMsg) ? "danger" : "info";

  return (
    <>
      <header className="topbar">
        <div className="topbar-inner">
          <div className="brand">
            <span className="brand-mark">
              <Icon name="vault" size={22} />
            </span>
            <div>
              <span className="brand-name">Autopay Vault</span>
              <span className="brand-sub">Nervos CKB · Pudge Testnet</span>
            </div>
          </div>

          <div className="segmented" role="group" aria-label="Dashboard view">
            <button
              type="button"
              aria-pressed={tab === "subscriber"}
              onClick={() => {
                setTab("subscriber");
                setVaultActionMsg(""); // a result from the other tab would be stale here
              }}
            >
              Subscriber
            </button>
            <button
              type="button"
              aria-pressed={tab === "provider"}
              onClick={() => {
                setTab("provider");
                setVaultActionMsg("");
                void refreshProviderVaults();
              }}
            >
              Provider
            </button>
          </div>

          <div className="topbar-actions">
            <button
              type="button"
              className="btn btn-ghost btn-icon theme-toggle"
              aria-label="Toggle light / dark theme"
              title="Toggle light / dark theme"
              onClick={toggleTheme}
            >
              <Icon name="sun" size={18} className="i-sun" />
              <Icon name="moon" size={18} className="i-moon" />
            </button>
            {signer ? (
              <>
                <span className="wallet-pill">
                  <span className="dot" aria-hidden="true" />
                  <span className="wallet-name">{wallet?.name ?? "Connected"}</span>
                </span>
                <button
                  type="button"
                  className="btn btn-ghost btn-icon"
                  aria-label="Disconnect wallet"
                  title="Disconnect wallet"
                  onClick={disconnect}
                >
                  <Icon name="logout" size={18} />
                </button>
              </>
            ) : (
              <button type="button" className="btn btn-primary" onClick={open}>
                <Icon name="wallet" size={18} />
                Connect wallet
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="container stack">
        <div className="page-head">
          <h1>{tab === "subscriber" ? "Subscriber dashboard" : "Provider dashboard"}</h1>
          <p className="lead">
            {tab === "subscriber"
              ? "Pay for HTTP 402 services straight from your own on-chain vault. Non-custodial: you can top up, withdraw or cancel at any time."
              : "Monitor the vaults subscribed to your offer, see which are due for collection and which are depleted."}
          </p>
        </div>

        {/* Wallet & chain status */}
        {!signer ? (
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
            <button type="button" className="btn btn-primary" onClick={open}>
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
                  {formatCkb(ownerPlainCkb)} <small>CKB</small>
                </span>
                <span className="stat-hint">
                  {ownerPlainCellCount} plain cell{ownerPlainCellCount === 1 ? "" : "s"} at
                  owner_lock
                </span>
              </div>
              <div className="stat">
                <span className="stat-label">Wallet total</span>
                <span className="stat-value">
                  {formatCkb(totalWalletCkb)} <small>CKB</small>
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
                    onClick={() => void refreshWalletAndVaults()}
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
        )}

        {tab === "subscriber" ? (
          <>
            <div className="grid-2">
              {/* Step 1: Fetch 402 offer & create vault */}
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
                  <div className="field">
                    <label className="label" htmlFor="api-url">
                      Demo API URL
                    </label>
                    <div className="row">
                      <input
                        id="api-url"
                        className="input"
                        value={apiUrl}
                        onChange={(e) => setApiUrl(e.target.value)}
                        placeholder="http://localhost:4020"
                        inputMode="url"
                        autoComplete="off"
                        spellCheck={false}
                      />
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={offerLoading}
                        aria-busy={offerLoading}
                        onClick={() => void fetchOffer()}
                      >
                        {offerLoading && <Spinner />}
                        {offerLoading ? "Fetching…" : "Fetch 402 offer"}
                      </button>
                    </div>
                  </div>

                  {apiWakeNotice && !unlockBusy && (
                    <Alert tone="info" busy>
                      {apiWakeNotice}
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
                              ? formatCkb(sdkOffer.amount)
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
                          <dd>{graceBlocks.toString()} blocks</dd>
                          <dt>Vault reserve</dt>
                          <dd>
                            {sdkOffer.tokenType == null ? "129" : xudtVaultReserveCkb.toString()} CKB
                            (reclaimed on cancel/close)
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
                            onChange={(e) => setDepositInput(e.target.value)}
                            placeholder={sdkOffer.tokenType == null ? "251" : "500"}
                            aria-describedby="deposit-hint"
                          />
                          <span className="input-suffix">
                            {sdkOffer.tokenType == null ? "CKB" : "units"}
                          </span>
                        </div>
                        <span id="deposit-hint" className="hint">
                          {sdkOffer.tokenType == null
                            ? "Must be at least 129 CKB reserve + 1 charge. Period 1 is paid separately."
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
                          onClick={() => void handleCreateVault()}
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

              {/* Step 2: Unlock /premium via EvmPersonal / CkbSecp256k1 */}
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
                        disabled={!signer || !ownerLock || unlockBusy}
                        aria-busy={unlockBusy}
                        onClick={() => void handleUnlockPremium()}
                      >
                        {unlockBusy ? <Spinner /> : <Icon name="key" />}
                        {unlockBusy ? "Waiting…" : "Sign challenge & unlock"}
                      </button>
                      {premiumResult && (
                        <button
                          type="button"
                          className="btn"
                          disabled={unlockBusy}
                          onClick={() => void handleRecheckSessionToken()}
                        >
                          Re-verify with bearer token
                        </button>
                      )}
                    </div>
                    {!signer && (
                      <span className="hint">Connect your wallet to sign the challenge.</span>
                    )}
                  </div>

                  {apiWakeNotice && unlockBusy && (
                    <Alert tone="info" busy>
                      {apiWakeNotice}
                    </Alert>
                  )}
                  {premiumError && <Alert tone="danger">{premiumError}</Alert>}

                  {premiumResult && (
                    <div className="panel">
                      <div>
                        <Badge tone="ok">
                          <Icon name="success" size={13} />
                          200 OK · Premium unlocked
                        </Badge>
                      </div>
                      <dl className="dl">
                        <dt>Payload</dt>
                        <dd className="mono">{JSON.stringify(premiumResult.resource)}</dd>
                        <dt>Last payment tx</dt>
                        <dd>
                          <TxLink hash={premiumResult.access.lastPaymentTxHash} />
                        </dd>
                        <dt>Access valid until</dt>
                        <dd className="mono">
                          Block #{premiumResult.access.expiresAtBlock} (
                          {premiumBlocksLeft === null
                            ? "unknown"
                            : premiumBlocksLeft > 0n
                              ? `${premiumBlocksLeft.toString()} blocks left`
                              : "expired"}
                          )
                        </dd>
                        <dt>Session token</dt>
                        <dd>
                          <span className="inline">
                            <span className="mono">{shortHex(premiumResult.sessionToken)}</span>
                            <CopyButton value={premiumResult.sessionToken} label="session token" />
                          </span>
                        </dd>
                      </dl>
                    </div>
                  )}
                </div>
              </section>
            </div>

            {/* Step 3: Active subscriber vaults */}
            <section className="card" aria-labelledby="vaults-title">
              <div className="card-head">
                <span className="step-no" aria-hidden="true">
                  3
                </span>
                <div>
                  <h2 id="vaults-title">Your vaults ({subscriberVaults.length})</h2>
                  <p>Top up, withdraw from or cancel the vaults owned by your wallet.</p>
                </div>
              </div>

              <div className="stack">
                {actionBusy && (
                  <Alert tone="info" busy>
                    Waiting for wallet signature and on-chain confirmation…
                  </Alert>
                )}
                {vaultActionMsg && <Alert tone={actionMsgTone}>{vaultActionMsg}</Alert>}

                {subscriberVaults.length === 0 ? (
                  <div className="empty">
                    <strong>{signer ? "No active vaults yet" : "Wallet not connected"}</strong>
                    <p>
                      {signer
                        ? "No active vaults found for your owner_lock. Create one in step 1 and it will appear here."
                        : "Connect your wallet to see the vaults you own."}
                    </p>
                    {!signer && (
                      <button type="button" className="btn btn-primary" onClick={open}>
                        <Icon name="wallet" size={18} />
                        Connect wallet
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="vaults">
                    {subscriberVaults.map((v) => {
                      const key = `${v.cell.outPoint.txHash}:${v.cell.outPoint.index.toString()}`;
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

                      const parsedBp = premiumResult
                        ? tryParseBigInt(premiumResult.access.lastPaymentBlock)
                        : null;
                      const refBp = parsedBp ?? v.blockNumber;
                      const gapBlocks =
                        tipBlock > refBp + graceBlocks ? tipBlock - refBp - graceBlocks : 0n;
                      const confirming = cancelConfirmKey === key;

                      return (
                        <article key={key} className="vault">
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
                              <label className="label" htmlFor={`amt-${key}`}>
                                Amount to top up / withdraw
                              </label>
                              <div className="input-group">
                                <input
                                  id={`amt-${key}`}
                                  className="input"
                                  inputMode={isCkb ? "decimal" : "numeric"}
                                  value={modifyInputs[key] ?? (isCkb ? "61" : "100")}
                                  onChange={(e) =>
                                    setModifyInputs((prev) => ({
                                      ...prev,
                                      [key]: e.target.value,
                                    }))
                                  }
                                />
                                <span className="input-suffix">{isCkb ? "CKB" : "units"}</span>
                              </div>
                            </div>
                            <div className="btn-row">
                              <button
                                type="button"
                                className="btn"
                                disabled={actionBusy}
                                onClick={() => void handleTopUp(v)}
                              >
                                <Icon name="plus" />
                                Top up
                              </button>
                              <button
                                type="button"
                                className="btn"
                                disabled={actionBusy}
                                onClick={() => void handleWithdraw(v)}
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
                                    disabled={actionBusy}
                                    onClick={() => {
                                      setCancelConfirmKey(null);
                                      void handleCancel(v);
                                    }}
                                  >
                                    Yes, cancel vault
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-ghost"
                                    onClick={() => setCancelConfirmKey(null)}
                                  >
                                    Keep vault
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  className="btn btn-danger"
                                  disabled={actionBusy}
                                  onClick={() => setCancelConfirmKey(key)}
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
                    })}
                  </div>
                )}
              </div>
            </section>
          </>
        ) : (
          /* Provider tab */
          <>
            <section className="card" aria-labelledby="provider-scan-title">
              <div className="card-head">
                <div>
                  <h2 id="provider-scan-title">Scan provider vaults</h2>
                  <p>Find every active vault locked to a provider.</p>
                </div>
              </div>
              <div className="stack">
                <div className="field">
                  <label className="label" htmlFor="provider-addr">
                    Provider CKB address <span className="muted">(optional)</span>
                  </label>
                  <div className="row">
                    <input
                      id="provider-addr"
                      className="input"
                      value={providerFilterAddr}
                      onChange={(e) => setProviderFilterAddr(e.target.value)}
                      placeholder="ckt1…"
                      autoComplete="off"
                      spellCheck={false}
                      aria-describedby="provider-addr-hint"
                    />
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={!signer || scanning}
                      aria-busy={scanning}
                      onClick={() => void refreshProviderVaults()}
                    >
                      {scanning && <Spinner />}
                      {scanning ? "Scanning…" : "Scan vaults"}
                    </button>
                  </div>
                  <span id="provider-addr-hint" className="hint">
                    Defaults to the fetched offer&apos;s provider, or your connected wallet.
                  </span>
                </div>
                {vaultActionMsg && <Alert tone={actionMsgTone}>{vaultActionMsg}</Alert>}
              </div>
            </section>

            <div className="stats">
              <div className="stat">
                <span className="stat-label">Locked CKB</span>
                <span className="stat-value">
                  {formatCkb(providerSummary.totalCkbLocked)} <small>CKB</small>
                </span>
                <span className="stat-hint">
                  {formatCkb(providerSummary.ckbRecurringPerPeriod)} CKB / period recurring
                </span>
              </div>
              <div className="stat">
                <span className="stat-label">Locked xUDT</span>
                <span className="stat-value">
                  {providerSummary.totalXudtLocked.toString()} <small>units</small>
                </span>
                <span className="stat-hint">
                  {providerSummary.xudtRecurringPerPeriod.toString()} units / period recurring
                </span>
              </div>
              <div className="stat">
                <span className="stat-label">Due for collection</span>
                <span className="stat-value">{providerSummary.dueCount}</span>
                <span className="stat-hint">Period elapsed, ready to charge</span>
              </div>
              <div className="stat">
                <span className="stat-label">Depleted</span>
                <span className="stat-value">{providerSummary.depletedCount}</span>
                <span className="stat-hint">Closeable once due</span>
              </div>
            </div>

            <section className="card" aria-labelledby="provider-vaults-title">
              <div className="card-head">
                <div>
                  <h2 id="provider-vaults-title">Active vaults ({providerVaults.length})</h2>
                  <p>Subscribers currently funding your offer.</p>
                </div>
              </div>

              {providerVaults.length === 0 ? (
                <div className="empty">
                  <strong>{signer ? "No vaults found" : "Wallet not connected"}</strong>
                  <p>
                    {signer
                      ? "No active vaults found for this provider lock prefix. Run a scan after subscribers create vaults."
                      : "Connect a wallet to scan for the vaults paying you."}
                  </p>
                  {!signer && (
                    <button type="button" className="btn btn-primary" onClick={open}>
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
                      {providerVaults.map((v) => {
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
        )}
      </main>

      <footer className="footer">
        CKB Autopay Vault · Non-custodial L1 recurring payments (CKB &amp; xUDT) with an HTTP 402
        access gateway · Pudge Testnet
      </footer>
    </>
  );
}

export function AutopayDashboard() {
  return (
    <ccc.Provider name="CKB Autopay Vault">
      <DashboardInner />
    </ccc.Provider>
  );
}
