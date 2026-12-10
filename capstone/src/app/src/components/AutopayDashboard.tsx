"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ccc } from "@ckb-ccc/connector-react";
import {
  SHANNONS_PER_CKB,
  TESTNET_VAULT_DEPLOYMENT,
  VAULT_CKB_RESERVE_SHANNONS,
  buildCanonicalAuthMessage,
  cancel,
  computePayableCharges,
  createVault,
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
import { tryParseBigInt } from "../lib/format";
import {
  fetchApiWithColdStart,
  parseHttpUrl,
  parseOfferChallengeResponse,
  parsePremiumAccessResponse,
  type OfferChallengeResponse,
  type ParsedOfferState,
  type PremiumAccessResponse,
} from "../lib/offer";
import { OfferCard, type SyncStage } from "./OfferCard";
import { ProviderView } from "./ProviderView";
import { Topbar, type Tab } from "./Topbar";
import { UnlockCard } from "./UnlockCard";
import type { ActionNote } from "./ui";
import { VaultList } from "./VaultList";
import { WalletStatus } from "./WalletStatus";

const DEFAULT_API_URL =
  process.env.NEXT_PUBLIC_DEMO_API_URL ?? "http://localhost:4020";
// U1: Short periods (< 100 blocks) are NEVER enabled dynamically from untrusted API responses.
const ALLOW_SHORT_PERIOD_DEVNET =
  process.env.NEXT_PUBLIC_ALLOW_SHORT_PERIOD_DEVNET === "true";

// When unset, CCC falls back to its own default nodes (wss://testnet.ckb.dev first in browsers).
// Opened once and never disposed: the client lives as long as the page.
const ckbClient = ccc.ClientPublicTestnet.open(
  process.env.NEXT_PUBLIC_CKB_RPC_URL
    ? { urls: [process.env.NEXT_PUBLIC_CKB_RPC_URL] }
    : undefined,
).value;

function DashboardInner() {
  const { open, disconnect, wallet } = ccc.useCcc();
  const signer = ccc.useSigner();

  const [tab, setTab] = useState<Tab>("subscriber");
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
  // Each tab owns its message so a background failure on one tab never shows up on the other.
  const [vaultActionMsg, setVaultActionMsg] = useState<ActionNote | null>(null);
  const [scanNote, setScanNote] = useState<ActionNote | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [providerFilterAddr, setProviderFilterAddr] = useState("");

  // Per-action loading flags so every async button can show progress instead of silently waiting.
  const [offerLoading, setOfferLoading] = useState(false);
  const [unlockBusy, setUnlockBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [scanning, setScanning] = useState(false);

  const sdkOffer = parsedOffer?.sdkOffer ?? null;
  const graceBlocks = parsedOffer?.graceBlocks ?? 15n;
  // Gateway-reported last payment; vaults fall back to their own base block until the user unlocks.
  const premiumPaymentBlock = premiumResult
    ? tryParseBigInt(premiumResult.access.lastPaymentBlock)
    : null;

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

  // Primitives, so fetching an offer with the same vault code does not re-run the wallet scan.
  const vaultCodeHash = (sdkOffer?.vaultCodeHash ?? TESTNET_VAULT_DEPLOYMENT.codeHash) as Hex;
  const vaultHashType = sdkOffer?.vaultHashType ?? TESTNET_VAULT_DEPLOYMENT.hashType;
  // Refreshes overlap (offer change, manual refresh, after each tx); only the latest one may write state.
  const refreshSeq = useRef(0);

  const refreshWalletAndVaults = useCallback(async () => {
    const seq = ++refreshSeq.current;
    const isStale = () => seq !== refreshSeq.current;
    if (!signer) {
      // Wallet-bound state must not outlive the wallet, or the old account's vaults stay on screen with live-looking buttons.
      setRefreshing(false);
      setPremiumResult(null);
      setPremiumError("");
      setOwnerLock(null);
      setOwnerAddress("");
      setOwnerValidationError("");
      setOwnerPlainCkb(0n);
      setOwnerPlainCellCount(0);
      setTotalWalletCkb(0n);
      setSubscriberVaults([]);
      setProviderVaults([]);
      return;
    }
    setOwnerValidationError("");
    setRefreshing(true);

    try {
      const [recAddr, totalBal, currentTip] = await Promise.all([
        signer.getRecommendedAddress(),
        signer.getBalance(),
        signer.client.getTip(),
      ]);
      if (isStale()) return;
      setOwnerAddress(recAddr);
      setTotalWalletCkb(totalBal);
      setTipBlock(currentTip);

      let validatedLock: ccc.Script;
      try {
        validatedLock = await resolveOwnerLockForSigner(signer);
      } catch (err) {
        if (isStale()) return;
        setOwnerLock(null);
        setOwnerPlainCkb(0n);
        setOwnerPlainCellCount(0);
        setSubscriberVaults([]);
        setOwnerValidationError(err instanceof Error ? err.message : String(err));
        return;
      }
      if (isStale()) return;
      setOwnerLock(validatedLock);

      const plainCells = await findPlainCkbCellsAtLock(signer.client, validatedLock, 50);
      if (isStale()) return;
      setOwnerPlainCellCount(plainCells.length);
      setOwnerPlainCkb(plainCells.reduce((sum, c) => sum + c.cellOutput.capacity, 0n));

      const owned: VaultCellInfo[] = [];
      for await (const v of listVaultsByOwner(
        signer.client,
        { codeHash: vaultCodeHash, hashType: vaultHashType },
        validatedLock.hash() as Hex,
      )) {
        owned.push(v);
      }
      if (isStale()) return;
      setSubscriberVaults(owned);
    } catch (err) {
      if (isStale()) return;
      setVaultActionMsg({
        tone: "danger",
        text: `Refresh failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      // A newer refresh owns the flag now and clears it when it finishes.
      if (!isStale()) setRefreshing(false);
    }
  }, [signer, vaultCodeHash, vaultHashType]);

  const refreshProviderVaults = useCallback(async () => {
    if (!signer) return;
    setScanNote(null);
    setScanning(true);
    try {
      // An explicit address wins; the offer only supplies the default and the token/vault-code to match.
      const filterAddr = providerFilterAddr.trim();
      const providerLock = filterAddr
        ? (await ccc.Address.fromString(filterAddr, signer.client)).script
        : (sdkOffer?.providerLock ?? (await signer.getRecommendedAddressObj()).script);
      const targetOffer: VaultOffer = sdkOffer
        ? { ...sdkOffer, providerLock }
        : {
            offerId: "provider-scan",
            providerLock,
            tokenType: null,
            amount: 61n * SHANNONS_PER_CKB,
            periodBlocks: 100n,
            vaultCodeHash: TESTNET_VAULT_DEPLOYMENT.codeHash,
            vaultHashType: TESTNET_VAULT_DEPLOYMENT.hashType,
            vaultCodeCellDep: TESTNET_VAULT_DEPLOYMENT.cellDep,
          };
      const list: VaultCellInfo[] = [];
      for await (const v of listVaultsByProvider(signer.client, targetOffer)) {
        list.push(v);
      }
      setProviderVaults(list);
      setTipBlock(await signer.client.getTip());
    } catch (err) {
      setScanNote({
        tone: "danger",
        text: `Provider scan failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setScanning(false);
    }
  }, [signer, sdkOffer, providerFilterAddr]);

  useEffect(() => {
    void refreshWalletAndVaults();
  }, [refreshWalletAndVaults]);

  // null = the text is not a number at all (e.g. "251,5"); empty counts as 0 so the "cover one charge" hint applies.
  const parsedDeposit = useMemo(() => {
    try {
      if (!sdkOffer) return 0n;
      const trimmed = depositInput.trim();
      if (!trimmed) return 0n;
      if (sdkOffer.tokenType == null) {
        return ccc.fixedPointFrom(trimmed);
      }
      return BigInt(trimmed);
    } catch {
      return null;
    }
  }, [depositInput, sdkOffer]);
  const depositBigInt = parsedDeposit ?? 0n;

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
    setVaultActionMsg(null);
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
      setPremiumResult(parsePremiumAccessResponse(body));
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
      setPremiumResult(parsePremiumAccessResponse(body));
      if (signer) setTipBlock(await signer.client.getTip());
    } catch (err) {
      setPremiumError(err instanceof Error ? err.message : String(err));
    } finally {
      setApiWakeNotice("");
      setUnlockBusy(false);
    }
  }

  async function handleTopUp(v: VaultCellInfo, rawAmount: string) {
    if (!signer || actionBusy) return;
    setVaultActionMsg(null);
    setActionBusy(true);
    try {
      const addAmount =
        v.cell.cellOutput.type == null ? ccc.fixedPointFrom(rawAmount) : BigInt(rawAmount);
      const lastPaymentBlock = premiumPaymentBlock ?? v.blockNumber;

      const res = await topUp(signer, {
        vaultCell: v.cell,
        vaultCodeCellDep: sdkOffer?.vaultCodeCellDep ?? TESTNET_VAULT_DEPLOYMENT.cellDep,
        addAmount,
        lastPaymentBlock,
        graceBlocks,
        currentTip: tipBlock,
      });
      setVaultActionMsg({
        tone: "info",
        text: `Top-up sent: ${res.txHash}${res.warning ? ` | ${res.warning}` : ""}`,
      });
      await waitForCommitAndIndexer(signer.client, res.txHash);
      await refreshWalletAndVaults();
    } catch (err) {
      setVaultActionMsg({
        tone: "danger",
        text: `Top-up failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setActionBusy(false);
    }
  }

  async function handleWithdraw(v: VaultCellInfo, rawAmount: string) {
    if (!signer || actionBusy) return;
    setVaultActionMsg(null);
    setActionBusy(true);
    try {
      const withdrawAmount =
        v.cell.cellOutput.type == null ? ccc.fixedPointFrom(rawAmount) : BigInt(rawAmount);
      const lastPaymentBlock = premiumPaymentBlock ?? v.blockNumber;

      const res = await partialWithdraw(signer, {
        vaultCell: v.cell,
        vaultCodeCellDep: sdkOffer?.vaultCodeCellDep ?? TESTNET_VAULT_DEPLOYMENT.cellDep,
        withdrawAmount,
        lastPaymentBlock,
        graceBlocks,
        currentTip: tipBlock,
      });
      setVaultActionMsg({
        tone: "info",
        text: `Partial withdraw sent: ${res.txHash}${res.warning ? ` | ${res.warning}` : ""}`,
      });
      await waitForCommitAndIndexer(signer.client, res.txHash);
      await refreshWalletAndVaults();
    } catch (err) {
      setVaultActionMsg({
        tone: "danger",
        text: `Withdraw failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setActionBusy(false);
    }
  }

  async function handleCancel(v: VaultCellInfo) {
    if (!signer || actionBusy) return;
    setVaultActionMsg(null);
    setActionBusy(true);
    try {
      const res = await cancel(signer, [v.cell], {
        vaultCodeCellDep: sdkOffer?.vaultCodeCellDep ?? TESTNET_VAULT_DEPLOYMENT.cellDep,
      });
      setVaultActionMsg({ tone: "info", text: `Cancel sent: ${res.txHash}` });
      await waitForCommitAndIndexer(signer.client, res.txHash);
      await refreshWalletAndVaults();
    } catch (err) {
      setVaultActionMsg({
        tone: "danger",
        text: `Cancel failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setActionBusy(false);
    }
  }

  const connected = Boolean(signer);

  const createBlockedReason = !signer
    ? "Connect your wallet to create a vault."
    : !ownerLock
      ? "Your wallet's owner lock is not allowlisted."
      : !offerValidated
        ? offerError
          ? "Resolve the offer error above before creating a vault."
          : "Waiting for the offer to pass SDK validation."
        : parsedDeposit === null
          ? sdkOffer?.tokenType == null
            ? 'Enter a valid amount, using "." as the decimal separator.'
            : "Enter a whole number of token units."
          : payableCharges < 1n
            ? "Deposit must cover at least one recurring charge."
            : "";

  function handleTabChange(next: Tab) {
    setTab(next);
    if (next === "provider") void refreshProviderVaults();
  }

  return (
    <>
      <Topbar
        tab={tab}
        onTabChange={handleTabChange}
        connected={connected}
        walletName={wallet?.name}
        onConnect={open}
        onDisconnect={disconnect}
      />

      <main className="container stack">
        <div className="page-head">
          <h1>{tab === "subscriber" ? "Subscriber dashboard" : "Provider dashboard"}</h1>
          <p className="lead">
            {tab === "subscriber"
              ? "Pay for HTTP 402 services straight from your own on-chain vault. Non-custodial: you can top up, withdraw or cancel at any time."
              : "Monitor the vaults subscribed to your offer, see which are due for collection and which are depleted."}
          </p>
        </div>

        <WalletStatus
          connected={connected}
          ownerLock={ownerLock}
          ownerAddress={ownerAddress}
          ownerPlainCkb={ownerPlainCkb}
          ownerPlainCellCount={ownerPlainCellCount}
          totalWalletCkb={totalWalletCkb}
          tipBlock={tipBlock}
          refreshing={refreshing}
          ownerValidationError={ownerValidationError}
          onRefresh={() => void refreshWalletAndVaults()}
          onConnect={open}
        />

        {tab === "subscriber" ? (
          <>
            <div className="grid-2">
              <OfferCard
                apiUrl={apiUrl}
                onApiUrlChange={setApiUrl}
                offerLoading={offerLoading}
                onFetch={() => void fetchOffer()}
                wakeNotice={unlockBusy ? "" : apiWakeNotice}
                offerError={offerError}
                parsedOffer={parsedOffer}
                offerValidated={offerValidated}
                xudtVaultReserveCkb={xudtVaultReserveCkb}
                depositInput={depositInput}
                onDepositChange={setDepositInput}
                payableCharges={payableCharges}
                deadlockWarning={deadlockWarning}
                createBlockedReason={createBlockedReason}
                syncStage={syncStage}
                syncError={syncError}
                lastTxHash={lastTxHash}
                onCreate={() => void handleCreateVault()}
              />
              <UnlockCard
                connected={connected}
                canUnlock={connected && ownerLock !== null}
                busy={unlockBusy}
                wakeNotice={unlockBusy ? apiWakeNotice : ""}
                error={premiumError}
                result={premiumResult}
                tipBlock={tipBlock}
                onUnlock={() => void handleUnlockPremium()}
                onRecheck={() => void handleRecheckSessionToken()}
              />
            </div>
            <VaultList
              connected={connected}
              vaults={subscriberVaults}
              tipBlock={tipBlock}
              graceBlocks={graceBlocks}
              lastPaymentBlock={premiumPaymentBlock}
              actionBusy={actionBusy}
              actionNote={vaultActionMsg}
              onConnect={open}
              onTopUp={(v, amount) => void handleTopUp(v, amount)}
              onWithdraw={(v, amount) => void handleWithdraw(v, amount)}
              onCancel={(v) => void handleCancel(v)}
            />
          </>
        ) : (
          <ProviderView
            connected={connected}
            vaults={providerVaults}
            tipBlock={tipBlock}
            filterAddr={providerFilterAddr}
            onFilterAddrChange={setProviderFilterAddr}
            scanning={scanning}
            onScan={() => void refreshProviderVaults()}
            scanNote={scanNote}
            onConnect={open}
          />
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
    <ccc.Provider name="CKB Autopay Vault" defaultClient={ckbClient}>
      <DashboardInner />
    </ccc.Provider>
  );
}
