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
  { key: "idle", label: "Idle" },
  { key: "signing", label: "Signing" },
  { key: "pending", label: "Pending" },
  { key: "proposed", label: "Proposed" },
  { key: "committed", label: "Committed" },
  { key: "indexer_synced", label: "Indexer Synced" },
];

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
  const currentIdx = SYNC_STEPS.findIndex((s) => s.key === stage);
  return (
    <div>
      <div className="stepper">
        {SYNC_STEPS.map((s, idx) => {
          const isDone = stage === "indexer_synced" || (currentIdx > idx && stage !== "error");
          const isActive = currentIdx === idx && stage !== "indexer_synced" && stage !== "error";
          const cls = isDone ? "step step-done" : isActive ? "step step-active" : "step";
          return (
            <div key={s.key} className={cls}>
              {s.label}
            </div>
          );
        })}
      </div>
      {errorText && <div className="alert alert-danger">{errorText}</div>}
    </div>
  );
}

function DashboardInner() {
  const { open, disconnect, wallet } = ccc.useCcc();
  const signer = ccc.useSigner();

  const [theme, setTheme] = useState<"dark" | "light">("dark");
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

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  const sdkOffer = parsedOffer?.sdkOffer ?? null;
  const graceBlocks = parsedOffer?.graceBlocks ?? 15n;

  const fetchOffer = useCallback(async (): Promise<ParsedOfferState | null> => {
    setOfferError("");
    setOfferValidated(false);
    setApiWakeNotice("");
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
    }
  }, [signer, sdkOffer]);

  const refreshProviderVaults = useCallback(async () => {
    if (!signer) return;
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
    }
  }

  async function handleRecheckSessionToken() {
    if (!premiumResult) return;
    setPremiumError("");
    setApiWakeNotice("");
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
        const bytes = ccc.bytesFrom(v.cell.outputData);
        const bal = bytes.length >= 16 ? ccc.numFromBytes(bytes.slice(0, 16)) : 0n;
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

  return (
    <div className="container">
      <header className="header">
        <div>
          <h1 style={{ margin: 0, fontSize: "1.45rem" }}>CKB Autopay Vault</h1>
          <div className="muted">
            L1 Non-Custodial Recurring Payments (CKB &amp; xUDT) · HTTP 402 Access Gateway
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <button
            type="button"
            onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
          >
            {theme === "dark" ? "Light Mode" : "Dark Mode"}
          </button>
          {signer ? (
            <>
              <span className="badge badge-ok">{wallet?.name ?? "Connected"}</span>
              <button type="button" onClick={disconnect}>
                Disconnect
              </button>
            </>
          ) : (
            <button type="button" className="primary" onClick={open}>
              Connect Wallet (MetaMask / CKB)
            </button>
          )}
        </div>
      </header>

      <div className="tabs">
        <button
          type="button"
          className={tab === "subscriber" ? "tab-active" : ""}
          onClick={() => setTab("subscriber")}
        >
          Subscriber Dashboard
        </button>
        <button
          type="button"
          className={tab === "provider" ? "tab-active" : ""}
          onClick={() => {
            setTab("provider");
            void refreshProviderVaults();
          }}
        >
          Provider Dashboard
        </button>
      </div>

      {/* Wallet Status Card */}
      <section className="card" style={{ marginBottom: 16 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <h2 style={{ marginBottom: 4 }}>Pinned Owner Lock &amp; Chain Status</h2>
          {signer && (
            <button type="button" onClick={() => void refreshWalletAndVaults()}>
              Refresh
            </button>
          )}
        </div>
        {!signer ? (
          <p className="muted">
            Connect MetaMask (pinned to OmniLock 0x12, flags 0x00) or a Secp256k1 CKB wallet to
            create vaults, unlock HTTP 402 endpoints, or manage active subscriptions.
          </p>
        ) : (
          <div className="kv">
            <span className="muted">Recommended Address</span>
            <span className="mono break-all">{ownerAddress || "..."}</span>
            <span className="muted">Owner Lock Status</span>
            <span>
              {ownerLock ? (
                <span className="badge badge-ok">
                  Allowlisted ({ownerLock.args.length === 46 ? "OmniLock 0x12" : "Secp256k1Blake160"})
                </span>
              ) : (
                <span className="badge badge-danger">Not Allowlisted</span>
              )}
            </span>
            <span className="muted">Plain CKB at owner_lock</span>
            <span>
              <b>{formatCkb(ownerPlainCkb)} CKB</b> ({ownerPlainCellCount} plain cell
              {ownerPlainCellCount === 1 ? "" : "s"}) · Total wallet:{" "}
              {formatCkb(totalWalletCkb)} CKB
            </span>
            <span className="muted">Chain Tip</span>
            <span className="mono">#{tipBlock.toString()}</span>
          </div>
        )}
        {ownerValidationError && (
          <div className="alert alert-danger">{ownerValidationError}</div>
        )}
      </section>

      {tab === "subscriber" ? (
        <div className="grid">
          <div className="grid-2">
            {/* Step 1: Fetch 402 Offer & Create Vault */}
            <section className="card">
              <h2>1. Offer Confirmation &amp; Create Vault</h2>
              <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
                <input
                  value={apiUrl}
                  onChange={(e) => setApiUrl(e.target.value)}
                  placeholder="http://localhost:4020"
                  aria-label="Demo API URL"
                />
                <button type="button" className="primary" onClick={() => void fetchOffer()}>
                  Fetch 402 Offer
                </button>
              </div>
              {apiWakeNotice && <div className="alert alert-warn">{apiWakeNotice}</div>}
              {offerError && <div className="alert alert-danger">{offerError}</div>}

              {sdkOffer && parsedOffer && (
                <>
                  <div className="kv" style={{ marginBottom: 12 }}>
                    <span className="muted">Offer ID</span>
                    <span className="mono">{sdkOffer.offerId}</span>
                    <span className="muted">API Origin</span>
                    <span className="mono">{parsedOffer.origin}</span>
                    <span className="muted">Provider Lock Hash</span>
                    <span className="mono">
                      {shortHex(ccc.Script.from(sdkOffer.providerLock).hash())}
                    </span>
                    <span className="muted">Vault Script</span>
                    <span className="mono">
                      {shortHex(sdkOffer.vaultCodeHash)} ({String(sdkOffer.vaultHashType)})
                    </span>
                    <span className="muted">Asset Mode</span>
                    <span>
                      {sdkOffer.tokenType == null ? (
                        <span className="badge">CKB</span>
                      ) : (
                        <span className="badge badge-ok">
                          xUDT ({shortHex(ccc.Script.from(sdkOffer.tokenType).hash())})
                        </span>
                      )}
                    </span>
                    <span className="muted">Charge / Period</span>
                    <span>
                      <b>
                        {sdkOffer.tokenType == null
                          ? `${formatCkb(sdkOffer.amount)} CKB`
                          : `${sdkOffer.amount.toString()} units`}
                      </b>{" "}
                      every <b>{sdkOffer.periodBlocks.toString()} blocks</b> (
                      {estimateMinutes(sdkOffer.periodBlocks)})
                    </span>
                    <span className="muted">Grace Window (G)</span>
                    <span>{graceBlocks.toString()} blocks</span>
                    <span className="muted">Vault Reserve</span>
                    <span>
                      {sdkOffer.tokenType == null
                        ? "129 CKB (reclaimed on cancel/close)"
                        : `${xudtVaultReserveCkb.toString()} CKB (reclaimed on cancel/close)`}
                    </span>
                  </div>

                  {isVaultCodeCustom && (
                    <div className="alert alert-danger">
                      WARNING: Offer vaultCodeHash ({shortHex(sdkOffer.vaultCodeHash)}) does NOT
                      match the audited Pudge Testnet deployment (
                      {shortHex(TESTNET_VAULT_DEPLOYMENT.codeHash)}). Verify carefully before
                      depositing funds!
                    </div>
                  )}

                  <label style={{ display: "block", marginBottom: 6, marginTop: 10 }} className="muted">
                    {sdkOffer.tokenType == null
                      ? "Vault Deposit (CKB, must be >= 129 CKB + 1 charge; Period 1 is paid separately)"
                      : "Vault Token Deposit (base units, must be >= 1 charge; Period 1 is paid separately)"}
                  </label>
                  <input
                    value={depositInput}
                    onChange={(e) => setDepositInput(e.target.value)}
                    placeholder={sdkOffer.tokenType == null ? "251" : "500"}
                  />
                  <div className="muted" style={{ marginTop: 6 }}>
                    Payable recurring charges inside vault: <b>{payableCharges.toString()}</b>{" "}
                    (+ 1 immediate Period-1 charge on creation)
                  </div>

                  {deadlockWarning && (
                    <div className="alert alert-warn">{deadlockWarning}</div>
                  )}

                  <div style={{ marginTop: 12 }}>
                    <button
                      type="button"
                      className="primary"
                      disabled={
                        !signer ||
                        !ownerLock ||
                        !offerValidated ||
                        payableCharges < 1n ||
                        syncStage === "signing"
                      }
                      onClick={() => void handleCreateVault()}
                    >
                      Create Vault &amp; Pay Period 1
                    </button>
                  </div>

                  <SyncProgress stage={syncStage} errorText={syncError} />

                  {lastTxHash && HEX_32B_RE.test(lastTxHash) && (
                    <div className="muted" style={{ marginTop: 8 }}>
                      Tx:{" "}
                      <a href={EXPLORER_TX + lastTxHash} target="_blank" rel="noreferrer">
                        {shortHex(lastTxHash)}
                      </a>
                    </div>
                  )}
                </>
              )}
            </section>

            {/* Step 2: Unlock /premium via EvmPersonal / CkbSecp256k1 */}
            <section className="card">
              <h2>2. Unlock HTTP 402 Endpoint</h2>
              <p className="muted">
                Signs the server-reconstructed canonical challenge message with your wallet
                (<code>EvmPersonal</code> for MetaMask or <code>CkbSecp256k1</code>) and verifies
                your on-chain payment within <code>(effectiveTip - (N + G), effectiveTip]</code>.
              </p>

              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="primary"
                  disabled={!signer || !ownerLock}
                  onClick={() => void handleUnlockPremium()}
                >
                  Unlock /premium (Sign Challenge)
                </button>
                {premiumResult && (
                  <button type="button" onClick={() => void handleRecheckSessionToken()}>
                    Re-verify via Bearer Token
                  </button>
                )}
              </div>

              {premiumError && <div className="alert alert-danger">{premiumError}</div>}

              {premiumResult && (
                <div className="alert alert-ok" style={{ color: "var(--text)" }}>
                  <div style={{ marginBottom: 8 }}>
                    <span className="badge badge-ok">200 OK — Premium Unlocked</span>
                  </div>
                  <div className="kv">
                    <span className="muted">Payload</span>
                    <span className="mono">{JSON.stringify(premiumResult.resource)}</span>
                    <span className="muted">Last Payment Tx</span>
                    {HEX_32B_RE.test(premiumResult.access.lastPaymentTxHash) ? (
                      <a
                        className="mono"
                        href={EXPLORER_TX + premiumResult.access.lastPaymentTxHash}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {shortHex(premiumResult.access.lastPaymentTxHash)}
                      </a>
                    ) : (
                      <span className="mono">{shortHex(premiumResult.access.lastPaymentTxHash)}</span>
                    )}
                    <span className="muted">Access Valid Until</span>
                    <span className="mono">
                      Block #{premiumResult.access.expiresAtBlock} (
                      {(() => {
                        const exp = tryParseBigInt(premiumResult.access.expiresAtBlock);
                        if (exp === null) return "unknown";
                        const rem = exp - tipBlock;
                        return rem > 0n ? `${rem.toString()} blocks left` : "expired";
                      })()}
                      )
                    </span>
                    <span className="muted">Session Token</span>
                    <span className="mono">{shortHex(premiumResult.sessionToken)}</span>
                  </div>
                </div>
              )}
            </section>
          </div>

          {/* Step 3: Active Subscriber Vaults */}
          <section className="card">
            <h2>3. Active Subscriber Vaults ({subscriberVaults.length})</h2>
            {vaultActionMsg && <div className="alert">{vaultActionMsg}</div>}
            {subscriberVaults.length === 0 ? (
              <p className="muted">No active vaults found for your owner_lock.</p>
            ) : (
              <div style={{ overflowX: "auto" }}>
                <table>
                  <thead>
                    <tr>
                      <th>OutPoint</th>
                      <th>Asset &amp; Balance</th>
                      <th>Remaining Charges</th>
                      <th>Period Countdown</th>
                      <th>Owner Actions (Top Up / Withdraw / Cancel)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {subscriberVaults.map((v) => {
                      const key = `${v.cell.outPoint.txHash}:${v.cell.outPoint.index.toString()}`;
                      const isCkb = v.cell.cellOutput.type == null;
                      const period = tryDecodePeriod(v.config.periodSince);
                      const nextChargeBlock = period !== null ? v.blockNumber + period : null;
                      const blocksLeft =
                        nextChargeBlock !== null && nextChargeBlock > tipBlock
                          ? nextChargeBlock - tipBlock
                          : 0n;

                      const bal = isCkb
                        ? v.cell.cellOutput.capacity
                        : ccc.bytesFrom(v.cell.outputData).length >= 16
                          ? ccc.numFromBytes(ccc.bytesFrom(v.cell.outputData).slice(0, 16))
                          : 0n;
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

                      return (
                        <tr key={key}>
                          <td className="mono">
                            <a
                              href={EXPLORER_TX + v.cell.outPoint.txHash}
                              target="_blank"
                              rel="noreferrer"
                            >
                              {shortHex(v.cell.outPoint.txHash)}:{v.cell.outPoint.index.toString()}
                            </a>
                            <div className="muted">Base block #{v.blockNumber.toString()}</div>
                          </td>
                          <td>
                            <b>
                              {isCkb ? `${formatCkb(bal)} CKB` : `${bal.toString()} xUDT`}
                            </b>
                            <div className="muted">
                              Charge:{" "}
                              {isCkb
                                ? `${formatCkb(v.config.amount)} CKB`
                                : `${v.config.amount.toString()} units`}
                            </div>
                          </td>
                          <td>
                            <b>{charges.toString()}</b>
                            {charges <= 1n && (
                              <div className="badge badge-warn" style={{ marginTop: 4 }}>
                                Low balance — top up right after next charge
                              </div>
                            )}
                          </td>
                          <td className="mono">
                            {period === null ? (
                              <span className="badge badge-danger">Malformed periodSince</span>
                            ) : blocksLeft === 0n ? (
                              <span className="badge badge-warn">Due now</span>
                            ) : (
                              <span>{blocksLeft.toString()} blocks</span>
                            )}
                            <div className="muted">
                              Period: {period !== null ? `${period.toString()} blk` : "invalid"}
                            </div>
                          </td>
                          <td>
                            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                              <input
                                style={{ width: 92 }}
                                value={modifyInputs[key] ?? (isCkb ? "61" : "100")}
                                onChange={(e) =>
                                  setModifyInputs((prev) => ({
                                    ...prev,
                                    [key]: e.target.value,
                                  }))
                                }
                                aria-label="Modify amount"
                              />
                              <button
                                type="button"
                                disabled={actionBusy}
                                onClick={() => void handleTopUp(v)}
                              >
                                Top Up
                              </button>
                              <button
                                type="button"
                                disabled={actionBusy}
                                onClick={() => void handleWithdraw(v)}
                              >
                                Withdraw
                              </button>
                              <button
                                type="button"
                                className="danger"
                                disabled={actionBusy}
                                onClick={() => void handleCancel(v)}
                              >
                                Cancel
                              </button>
                            </div>
                            {gapBlocks > 0n && (
                              <div className="muted" style={{ color: "var(--warn)", marginTop: 4 }}>
                                Timing note: modifying now resets since and interrupts 402 access
                                for {gapBlocks.toString()} blocks (Bt - Bp &gt; G).
                              </div>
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
        </div>
      ) : (
        /* Provider Tab */
        <div className="grid">
          <section className="card">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <h2>Provider Active Vaults ({providerVaults.length})</h2>
              <button type="button" className="primary" onClick={() => void refreshProviderVaults()}>
                Scan Provider Vaults
              </button>
            </div>
            <div style={{ display: "flex", gap: 8, marginBottom: 14 }}>
              <input
                value={providerFilterAddr}
                onChange={(e) => setProviderFilterAddr(e.target.value)}
                placeholder="Optional Provider CKB address (defaults to fetched offer or connected wallet)"
              />
            </div>

            <div className="grid-2" style={{ marginBottom: 16 }}>
              <div className="alert">
                <div className="muted">CKB Mode Aggregate</div>
                <div>
                  Locked: <b>{formatCkb(providerSummary.totalCkbLocked)} CKB</b>
                </div>
                <div>
                  Active Recurring Revenue:{" "}
                  <b>{formatCkb(providerSummary.ckbRecurringPerPeriod)} CKB / period</b>
                </div>
              </div>
              <div className="alert">
                <div className="muted">xUDT Mode &amp; Collection Queue</div>
                <div>
                  Locked xUDT: <b>{providerSummary.totalXudtLocked.toString()} units</b> (
                  {providerSummary.xudtRecurringPerPeriod.toString()} / period)
                </div>
                <div>
                  Due Now: <b>{providerSummary.dueCount}</b> · Depleted (Closeable):{" "}
                  <b>{providerSummary.depletedCount}</b>
                </div>
              </div>
            </div>

            {providerVaults.length === 0 ? (
              <p className="muted">No active vaults found for this provider lock prefix.</p>
            ) : (
              <div style={{ overflowX: "auto" }}>
                <table>
                  <thead>
                    <tr>
                      <th>OutPoint</th>
                      <th>Owner Lock Hash</th>
                      <th>Asset &amp; Balance</th>
                      <th>Base Block / Period</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {providerVaults.map((v) => {
                      const key = `${v.cell.outPoint.txHash}:${v.cell.outPoint.index.toString()}`;
                      const isCkb = v.cell.cellOutput.type == null;
                      const period = tryDecodePeriod(v.config.periodSince);
                      const isDue = period !== null && tipBlock >= v.blockNumber + period - 3n;
                      const bal = isCkb
                        ? v.cell.cellOutput.capacity
                        : ccc.bytesFrom(v.cell.outputData).length >= 16
                          ? ccc.numFromBytes(ccc.bytesFrom(v.cell.outputData).slice(0, 16))
                          : 0n;
                      const isDepleted = isCkb
                        ? bal < VAULT_CKB_RESERVE_SHANNONS + v.config.amount
                        : bal < v.config.amount;

                      return (
                        <tr key={key}>
                          <td className="mono">
                            <a
                              href={EXPLORER_TX + v.cell.outPoint.txHash}
                              target="_blank"
                              rel="noreferrer"
                            >
                              {shortHex(v.cell.outPoint.txHash)}:{v.cell.outPoint.index.toString()}
                            </a>
                          </td>
                          <td className="mono">{shortHex(v.config.ownerLockHash)}</td>
                          <td>
                            <b>
                              {isCkb ? `${formatCkb(bal)} CKB` : `${bal.toString()} xUDT`}
                            </b>
                            <div className="muted">
                              Charge:{" "}
                              {isCkb
                                ? `${formatCkb(v.config.amount)} CKB`
                                : `${v.config.amount.toString()} units`}
                            </div>
                          </td>
                          <td className="mono">
                            #{v.blockNumber.toString()} (
                            {period !== null ? `+${period.toString()}` : "invalid"})
                          </td>
                          <td>
                            {period === null ? (
                              <span className="badge badge-danger">Malformed periodSince</span>
                            ) : isDepleted ? (
                              <span className="badge badge-danger">
                                {isDue ? "Depleted — Ready to Close" : "Depleted (Waiting Grace)"}
                              </span>
                            ) : isDue ? (
                              <span className="badge badge-warn">Due for Collection</span>
                            ) : (
                              <span className="badge badge-ok">Active</span>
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
        </div>
      )}
    </div>
  );
}

export function AutopayDashboard() {
  return (
    <ccc.Provider name="CKB Autopay Vault">
      <DashboardInner />
    </ccc.Provider>
  );
}
