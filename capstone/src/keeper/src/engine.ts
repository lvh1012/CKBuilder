import { ccc } from "@ckb-ccc/core";
import {
  AutopayValidationError,
  DEFAULT_FEE_RATE,
  DEFAULT_MAX_FEE_RATE,
  DEFAULT_WAIT_POLL_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  OwnerPreimageNotFoundError,
  SHANNONS_PER_CKB,
  VAULT_CKB_RESERVE_SHANNONS,
  close,
  collect,
  decodePeriodSince,
  decodeVaultConfig,
  encodePeriodSince,
  getCellsRaw,
  validateOffer,
  waitForCommitAndIndexer,
  type AutopayNetwork,
  type Hex,
  type VaultCellInfo,
  type VaultConfig,
  type VaultOffer,
} from "@autopay/sdk";
import {
  classifyKeeperError,
  computeBackoffMs,
  type ClassifiedKeeperError,
} from "./classifier.js";

const MAX_U128 = (1n << 128n) - 1n;
const ONE_HOUR_MS = 3_600_000;

export interface KeeperLogger {
  info: (event: string, data?: Record<string, unknown>) => void;
  warn: (event: string, data?: Record<string, unknown>) => void;
  error: (event: string, data?: Record<string, unknown>) => void;
}

const DEFAULT_LOGGER: KeeperLogger = {
  info: (event, data) => console.log(JSON.stringify({ level: "info", event, ...data })),
  warn: (event, data) => console.warn(JSON.stringify({ level: "warn", event, ...data })),
  error: (event, data) => console.error(JSON.stringify({ level: "error", event, ...data })),
};

export interface KeeperEngineConfig {
  client: ccc.Client;
  offer: VaultOffer;
  feeSigner: ccc.Signer;
  providerSigner?: ccc.Signer;
  network?: AutopayNetwork;
  /** Blocks ahead of maturity to submit (CKB ProposalWindow(2,10) accepts at base + N - 3). Default: 3n. */
  proposalLeadBlocks?: bigint;
  feeRate?: bigint;
  maxFeeRate?: bigint;
  pollIntervalMs?: number;
  waitTimeoutMs?: number;
  waitPollMs?: number;
  /** Per-cycle CKB capacity cap for xUDT Variant B fallback payouts (protects FEE_PRIVKEY). Default: 300 CKB. */
  maxFallbackCkbPerCycle?: bigint;
  /** Rolling 1-hour CKB capacity cap for xUDT Variant B fallback payouts. Default: 1,000 CKB. */
  maxFallbackCkbPerHour?: bigint;
  /** Per-cycle count cap for permissionless `close` attempts (protects FEE_PRIVKEY). Default: 5. */
  maxClosesPerCycle?: number;
  /** Rolling 1-hour count cap for permissionless `close` attempts. Default: 30. */
  maxClosesPerHour?: number;
  /** Negative-cache cooldown (ms) for preimageless / non-retryable vaults. Default: 600_000 (10 min). */
  negativeCacheTtlMs?: number;
  /** Maximum cached owner_lock preimages. Default: 2_000. */
  maxOwnerLockCacheEntries?: number;
  /** Injectable clock for deterministic testing. */
  now?: () => number;
  allowShortPeriodDevnet?: boolean;
  logger?: KeeperLogger;
}

export interface KeeperActionOutcome {
  vaultOutPoint: string;
  action: "collect" | "close" | "skipped" | "error";
  mode?: "ckb" | "xudt-merge" | "xudt-fallback";
  txHash?: Hex;
  blockNumber?: bigint;
  reason?: string;
  errorKind?: ClassifiedKeeperError["kind"];
}

export interface KeeperCycleSummary {
  tip: bigint;
  scanned: number;
  due: number;
  collected: number;
  closed: number;
  skipped: number;
  errors: number;
  outcomes: KeeperActionOutcome[];
}

function explorerUrl(network: AutopayNetwork | undefined, txHash: Hex): string | undefined {
  if (network === "testnet") {
    return `https://pudge.explorer.nervos.org/transaction/${txHash}`;
  }
  if (network === "mainnet") {
    return `https://explorer.nervos.org/transaction/${txHash}`;
  }
  return undefined;
}

function outPointKey(op: ccc.OutPointLike): string {
  const n = ccc.OutPoint.from(op);
  return `${n.txHash.toLowerCase()}:${n.index.toString()}`;
}

function idempotencyKey(cell: ccc.Cell, cfg: VaultConfig): string {
  return `${cell.outPoint.txHash.toLowerCase()}:${cell.outPoint.index.toString()}:${cfg.periodSince.toString()}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assertPositiveSafeInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive safe integer, got ${String(value)}`);
  }
  return value;
}

function assertNonNegativeSafeInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative safe integer, got ${String(value)}`);
  }
  return value;
}

/**
 * Serialized CKB Autopay Vault Keeper (System Design §5.2):
 * - Enforces `feeLock !== providerLock` in CKB mode at startup.
 * - Guards `runPollCycle()` with a synchronous mutex preventing concurrent overlap.
 * - Clears CCC `ClientCacheMemory` at the start of every idle poll cycle and on conflicts/rejections/timeouts.
 * - Scans via raw `get_cells` (preserving `block_number` and bypassing cache).
 * - Strictly filters by exact asset type, exact offer `amount` and `periodSince`.
 * - Executes at most 1 transaction in flight and waits for commit + indexer sync.
 * - Supports 2-signer xUDT merge (Variant A with exact `scriptLenRange` + cursor pagination + u128 overflow guard)
 *   and per-cycle + rolling-hourly budget-capped fallback (Variant B).
 * - Resolves `owner_lock` preimage (bounded cache + negative-cache cooldown) for depleted vault `close`.
 */
export class KeeperEngine {
  private readonly client: ccc.Client;
  private readonly offer: VaultOffer;
  private readonly feeSigner: ccc.Signer;
  private readonly providerSigner: ccc.Signer | undefined;
  private readonly network: AutopayNetwork | undefined;
  private readonly proposalLeadBlocks: bigint;
  private readonly feeRate: bigint;
  private readonly maxFeeRate: bigint;
  private readonly pollIntervalMs: number;
  private readonly waitTimeoutMs: number;
  private readonly waitPollMs: number;
  private readonly maxFallbackCkbPerCycle: bigint;
  private readonly maxFallbackCkbPerHour: bigint;
  private readonly maxClosesPerCycle: number;
  private readonly maxClosesPerHour: number;
  private readonly negativeCacheTtlMs: number;
  private readonly maxOwnerLockCacheEntries: number;
  private readonly now: () => number;
  private readonly allowShortPeriodDevnet: boolean;
  private readonly logger: KeeperLogger;

  private readonly ownerLockCache = new Map<Hex, ccc.Script>();
  private readonly processedKeys = new Set<string>();
  private readonly recentSelfOutPoints = new Set<string>();
  private readonly failedVaultCooldowns = new Map<string, number>();
  private readonly hourlyFallbackSpends: Array<{ ts: number; amount: bigint }> = [];
  private readonly hourlyCloseTimestamps: number[] = [];

  private initialized = false;
  private cycleRunning = false;
  private running = false;
  private consecutiveRpcErrors = 0;

  constructor(config: KeeperEngineConfig) {
    this.client = config.client;
    this.offer = config.offer;
    this.feeSigner = config.feeSigner;
    this.providerSigner = config.providerSigner;
    this.network = config.network;

    const proposalLead = config.proposalLeadBlocks ?? 3n;
    if (proposalLead < 0n) {
      throw new Error(`proposalLeadBlocks must be >= 0n, got ${proposalLead.toString()}`);
    }
    this.proposalLeadBlocks = proposalLead;

    const feeRate = config.feeRate ?? DEFAULT_FEE_RATE;
    const maxFeeRate = config.maxFeeRate ?? DEFAULT_MAX_FEE_RATE;
    if (feeRate <= 0n || maxFeeRate <= 0n) {
      throw new Error("feeRate and maxFeeRate must be > 0n");
    }
    this.feeRate = feeRate;
    this.maxFeeRate = maxFeeRate;

    this.pollIntervalMs = assertPositiveSafeInt(config.pollIntervalMs ?? 10_000, "pollIntervalMs");
    this.waitTimeoutMs = assertPositiveSafeInt(
      config.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS,
      "waitTimeoutMs",
    );
    this.waitPollMs = assertPositiveSafeInt(
      config.waitPollMs ?? DEFAULT_WAIT_POLL_MS,
      "waitPollMs",
    );

    const maxFallbackCycle = config.maxFallbackCkbPerCycle ?? 300n * SHANNONS_PER_CKB;
    const maxFallbackHour = config.maxFallbackCkbPerHour ?? 1_000n * SHANNONS_PER_CKB;
    if (maxFallbackCycle < 0n || maxFallbackHour < 0n) {
      throw new Error("maxFallbackCkbPerCycle and maxFallbackCkbPerHour must be >= 0n");
    }
    this.maxFallbackCkbPerCycle = maxFallbackCycle;
    this.maxFallbackCkbPerHour = maxFallbackHour;

    this.maxClosesPerCycle = assertNonNegativeSafeInt(
      config.maxClosesPerCycle ?? 5,
      "maxClosesPerCycle",
    );
    this.maxClosesPerHour = assertNonNegativeSafeInt(
      config.maxClosesPerHour ?? 30,
      "maxClosesPerHour",
    );
    this.negativeCacheTtlMs = assertNonNegativeSafeInt(
      config.negativeCacheTtlMs ?? 600_000,
      "negativeCacheTtlMs",
    );
    this.maxOwnerLockCacheEntries = assertPositiveSafeInt(
      config.maxOwnerLockCacheEntries ?? 2_000,
      "maxOwnerLockCacheEntries",
    );
    this.now = config.now ?? (() => Date.now());
    this.allowShortPeriodDevnet = config.allowShortPeriodDevnet ?? false;
    this.logger = config.logger ?? DEFAULT_LOGGER;
  }

  private pruneRollingWindows(currentMs: number): void {
    const cutoff = currentMs - ONE_HOUR_MS;
    while (this.hourlyFallbackSpends.length > 0 && this.hourlyFallbackSpends[0]!.ts < cutoff) {
      this.hourlyFallbackSpends.shift();
    }
    while (this.hourlyCloseTimestamps.length > 0 && this.hourlyCloseTimestamps[0]! < cutoff) {
      this.hourlyCloseTimestamps.shift();
    }
    for (const [k, expiresAt] of this.failedVaultCooldowns) {
      if (currentMs >= expiresAt) {
        this.failedVaultCooldowns.delete(k);
      }
    }
  }

  private getHourlyFallbackSpent(): bigint {
    return this.hourlyFallbackSpends.reduce((acc, item) => acc + item.amount, 0n);
  }

  private trimOwnerLockCache(): void {
    while (this.ownerLockCache.size > this.maxOwnerLockCacheEntries) {
      const oldest = this.ownerLockCache.keys().next().value;
      if (oldest === undefined) break;
      this.ownerLockCache.delete(oldest);
    }
  }

  /** Validate offer config and Decision 7 `feeLock !== providerLock` invariant once before polling. */
  async initialize(): Promise<void> {
    if (this.initialized) return;

    await validateOffer(
      this.client,
      this.offer,
      this.allowShortPeriodDevnet ? { allowShortPeriodDevnet: true } : undefined,
    );

    const providerLock = ccc.Script.from(this.offer.providerLock);
    const feeLock = (await this.feeSigner.getRecommendedAddressObj()).script;

    if (this.offer.tokenType == null && feeLock.eq(providerLock)) {
      throw new Error(
        "Keeper startup rejected (Decision 7): in CKB mode, FEE_PRIVKEY lock must differ from providerLock",
      );
    }

    if (this.providerSigner) {
      const signerProvLock = (await this.providerSigner.getRecommendedAddressObj()).script;
      if (!signerProvLock.eq(providerLock)) {
        throw new Error(
          `Keeper startup rejected: providerSigner lock (${signerProvLock.hash()}) does not match offer.providerLock (${providerLock.hash()})`,
        );
      }
    }

    this.initialized = true;
    this.logger.info("keeper_initialized", {
      offerId: this.offer.offerId,
      mode: this.offer.tokenType == null ? "ckb" : "xudt",
      providerLockHash: providerLock.hash(),
      feeLockHash: feeLock.hash(),
      amount: this.offer.amount.toString(),
      periodBlocks: this.offer.periodBlocks.toString(),
      proposalLeadBlocks: this.proposalLeadBlocks.toString(),
    });
  }

  /**
   * Find one clean 16-byte provider `T` cell on-chain for xUDT Variant A merge (K1 & K5):
   * - Filters with exact `scriptLenRange: [tokenType.occupiedSize, tokenType.occupiedSize + 1]`
   *   and `outputDataLenRange: [16, 17]` so prefix-extended junk tokens cannot poison page 1.
   * - Paginates across up to `maxPages = 10` pages with `cursor`.
   * - Verifies `pBal + chargeAmount <= MAX_U128` before selecting a cell.
   */
  private async findCleanProviderTokenCell(
    providerLock: ccc.Script,
    tokenType: ccc.Script,
    chargeAmount: bigint,
  ): Promise<ccc.Cell | undefined> {
    const pageSize = 50;
    const maxPages = 10;
    let cursor: string | undefined;

    for (let pageNum = 0; pageNum < maxPages; pageNum++) {
      const page = await getCellsRaw(
        this.client,
        {
          script: providerLock,
          scriptType: "lock",
          scriptSearchMode: "exact",
          filter: {
            script: tokenType,
            scriptLenRange: [tokenType.occupiedSize, tokenType.occupiedSize + 1],
            outputDataLenRange: [16, 17],
          },
          withData: true,
        },
        "asc",
        pageSize,
        cursor,
      );

      for (const rec of page.cells) {
        if (
          rec.cell.cellOutput.lock.eq(providerLock) &&
          rec.cell.cellOutput.type?.eq(tokenType)
        ) {
          const dataBytes = ccc.bytesFrom(rec.cell.outputData);
          if (dataBytes.length === 16) {
            const pBal = ccc.numFromBytes(dataBytes);
            if (pBal + chargeAmount <= MAX_U128) {
              return rec.cell;
            }
          }
        }
      }

      if (page.cells.length < pageSize || !page.lastCursor || page.lastCursor === "0x") {
        break;
      }
      cursor = page.lastCursor;
    }

    return undefined;
  }

  /** Scan all on-chain vaults for this offer via raw `get_cells`, applying strict client-side filters. */
  private async scanMatchingVaults(): Promise<VaultCellInfo[]> {
    const providerLock = ccc.Script.from(this.offer.providerLock);
    const providerLockHash = providerLock.hash() as Hex;
    const expectedToken =
      this.offer.tokenType != null ? ccc.Script.from(this.offer.tokenType) : null;
    const expectedPeriodSince = encodePeriodSince(this.offer.periodBlocks);
    const matches: VaultCellInfo[] = [];

    let cursor: string | undefined;
    const pageSize = 100;
    while (true) {
      const page = await getCellsRaw(
        this.client,
        {
          script: {
            codeHash: this.offer.vaultCodeHash,
            hashType: this.offer.vaultHashType,
            args: providerLockHash,
          },
          scriptType: "lock",
          scriptSearchMode: "prefix",
          ...(expectedToken ? { filter: { script: expectedToken } } : {}),
          withData: true,
        },
        "asc",
        pageSize,
        cursor,
      );

      for (const rec of page.cells) {
        // Strict asset mode filter (indexer filter.script is prefix-only!)
        if (expectedToken) {
          if (!rec.cell.cellOutput.type || !rec.cell.cellOutput.type.eq(expectedToken)) {
            continue;
          }
        } else if (rec.cell.cellOutput.type != null) {
          continue;
        }

        let config: VaultConfig;
        try {
          config = decodeVaultConfig(rec.cell.cellOutput.lock.args);
        } catch {
          continue;
        }

        // Exact offer terms check (Decision 12)
        if (
          config.providerLockHash.toLowerCase() !== providerLockHash.toLowerCase() ||
          config.amount !== this.offer.amount ||
          config.periodSince !== expectedPeriodSince
        ) {
          continue;
        }

        matches.push({
          cell: rec.cell,
          blockNumber: rec.blockNumber,
          txIndex: rec.txIndex,
          config,
        });
      }

      if (page.cells.length < pageSize || !page.lastCursor || page.lastCursor === "0x") {
        break;
      }
      cursor = page.lastCursor;
    }

    return matches;
  }

  /** Determine whether a live vault cell should be `collect`ed, `close`d, or skipped. */
  private evaluateVaultAction(
    info: VaultCellInfo,
  ): { action: "collect" | "close" | "skip"; reason?: string } {
    const dataBytes = ccc.bytesFrom(info.cell.outputData);

    if (info.cell.cellOutput.type == null) {
      const inCap = info.cell.cellOutput.capacity;
      const occupied =
        BigInt(info.cell.cellOutput.occupiedSize + dataBytes.length) * SHANNONS_PER_CKB;
      const freeBalance = inCap > occupied ? inCap - occupied : 0n;

      if (dataBytes.length === 0 && inCap >= VAULT_CKB_RESERVE_SHANNONS + info.config.amount) {
        return { action: "collect" };
      }
      if (freeBalance < info.config.amount) {
        return { action: "close" };
      }
      // Malformed non-empty data with freeBalance >= amount is owner-only (System Design §4.5.4).
      return { action: "skip", reason: "MALFORMED_DATA_OWNER_ONLY" };
    }

    // xUDT mode
    if (dataBytes.length < 16) {
      return { action: "skip", reason: "DATA_SHORT_OWNER_ONLY" };
    }
    const tokens = ccc.numFromBytes(dataBytes.slice(0, 16));
    if (tokens >= info.config.amount) {
      if (dataBytes.length === 16) {
        return { action: "collect" };
      }
      return { action: "skip", reason: "MALFORMED_UDT_TAIL_OWNER_ONLY" };
    }
    return { action: "close" };
  }

  /** Execute one full serialized poll cycle (guarded synchronously against re-entrant overlap). */
  async runPollCycle(): Promise<KeeperCycleSummary> {
    // K3: Synchronous re-entrancy mutex BEFORE the first `await`.
    if (this.cycleRunning) {
      return {
        tip: 0n,
        scanned: 0,
        due: 0,
        collected: 0,
        closed: 0,
        skipped: 0,
        errors: 0,
        outcomes: [],
      };
    }

    this.cycleRunning = true;
    try {
      await this.initialize();

      const nowMs = this.now();
      this.pruneRollingWindows(nowMs);

      // Step 1: Clear ClientCacheMemory at the start of every idle poll cycle (Decision 7).
      await this.client.cache.clear();

      const tip = await this.client.getTip();
      const vaults = await this.scanMatchingVaults();

      // Prune processed idempotency keys that are no longer live on chain.
      const liveKeys = new Set(vaults.map((v) => idempotencyKey(v.cell, v.config)));
      for (const k of this.processedKeys) {
        if (!liveKeys.has(k)) {
          this.processedKeys.delete(k);
        }
      }

      const providerLock = ccc.Script.from(this.offer.providerLock);
      const tokenType =
        this.offer.tokenType != null ? ccc.Script.from(this.offer.tokenType) : null;

      let dueCount = 0;
      let collected = 0;
      let closed = 0;
      let skipped = 0;
      let errors = 0;
      let fallbackCkbSpentThisCycle = 0n;
      let closesThisCycle = 0;
      let closeLookupFailuresThisCycle = 0;
      const maxCloseLookupFailuresPerCycle = Math.max(this.maxClosesPerCycle * 2, 10);
      const outcomes: KeeperActionOutcome[] = [];

      for (const info of vaults) {
        const opKey = outPointKey(info.cell.outPoint);
        const idemKey = idempotencyKey(info.cell, info.config);
        const periodBlocks = decodePeriodSince(info.config.periodSince);
        const dueBlock =
          info.blockNumber + periodBlocks > this.proposalLeadBlocks
            ? info.blockNumber + periodBlocks - this.proposalLeadBlocks
            : 0n;

        if (tip < dueBlock) {
          continue;
        }
        dueCount += 1;

        if (this.processedKeys.has(idemKey)) {
          skipped += 1;
          outcomes.push({
            vaultOutPoint: opKey,
            action: "skipped",
            reason: "ALREADY_PROCESSED",
          });
          continue;
        }

        const cooldownUntil = this.failedVaultCooldowns.get(opKey);
        if (cooldownUntil !== undefined && this.now() < cooldownUntil) {
          skipped += 1;
          outcomes.push({
            vaultOutPoint: opKey,
            action: "skipped",
            reason: "NEGATIVE_CACHE_COOLDOWN",
          });
          continue;
        }

        const decision = this.evaluateVaultAction(info);
        if (decision.action === "skip") {
          skipped += 1;
          this.logger.warn("vault_skipped", {
            vaultOutPoint: opKey,
            reason: decision.reason,
          });
          outcomes.push({
            vaultOutPoint: opKey,
            action: "skipped",
            ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
          });
          continue;
        }

        try {
          if (decision.action === "collect") {
            let providerTokenCell: ccc.Cell | undefined;
            if (tokenType && this.providerSigner) {
              providerTokenCell = await this.findCleanProviderTokenCell(
                providerLock,
                tokenType,
                info.config.amount,
              );
            }

            const willUseFallback =
              tokenType != null && (!this.providerSigner || !providerTokenCell);
            let fallbackCost = 0n;
            if (willUseFallback && tokenType) {
              fallbackCost =
                BigInt(
                  ccc.CellOutput.from({ capacity: 0n, lock: providerLock, type: tokenType })
                    .occupiedSize + 16,
                ) * SHANNONS_PER_CKB;
              const hourlySpent = this.getHourlyFallbackSpent();
              if (
                fallbackCkbSpentThisCycle + fallbackCost > this.maxFallbackCkbPerCycle ||
                hourlySpent + fallbackCost > this.maxFallbackCkbPerHour
              ) {
                skipped += 1;
                this.logger.warn("fallback_budget_exceeded", {
                  vaultOutPoint: opKey,
                  spentCycle: fallbackCkbSpentThisCycle.toString(),
                  spentHour: hourlySpent.toString(),
                  needed: fallbackCost.toString(),
                  capCycle: this.maxFallbackCkbPerCycle.toString(),
                  capHour: this.maxFallbackCkbPerHour.toString(),
                });
                outcomes.push({
                  vaultOutPoint: opKey,
                  action: "skipped",
                  reason: "FALLBACK_BUDGET_EXCEEDED",
                });
                continue;
              }
            }

            const res = await collect(this.feeSigner, {
              vaultCell: info.cell,
              providerLock,
              vaultCodeCellDep: this.offer.vaultCodeCellDep,
              ...(this.providerSigner && providerTokenCell
                ? {
                    providerSigner: this.providerSigner,
                    providerTokenCell,
                  }
                : {}),
              feeRate: this.feeRate,
              maxFeeRate: this.maxFeeRate,
            });

            for (const inp of res.tx.inputs) {
              const k = outPointKey(inp.previousOutput);
              if (k !== opKey) {
                this.recentSelfOutPoints.add(k);
              }
            }

            const { blockNumber } = await waitForCommitAndIndexer(this.client, res.txHash, {
              timeoutMs: this.waitTimeoutMs,
              pollMs: this.waitPollMs,
            });

            if (res.mode === "xudt-fallback" && fallbackCost > 0n) {
              fallbackCkbSpentThisCycle += fallbackCost;
              this.hourlyFallbackSpends.push({ ts: this.now(), amount: fallbackCost });
            }

            this.processedKeys.add(idemKey);
            collected += 1;
            const explorer = explorerUrl(this.network, res.txHash);
            this.logger.info("vault_collected", {
              vaultOutPoint: opKey,
              mode: res.mode,
              txHash: res.txHash,
              blockNumber: blockNumber.toString(),
              ...(explorer ? { explorer } : {}),
            });
            outcomes.push({
              vaultOutPoint: opKey,
              action: "collect",
              mode: res.mode,
              txHash: res.txHash,
              blockNumber,
            });
          } else {
            // decision.action === "close"
            if (
              closesThisCycle >= this.maxClosesPerCycle ||
              this.hourlyCloseTimestamps.length >= this.maxClosesPerHour
            ) {
              skipped += 1;
              this.logger.warn("close_budget_exceeded", {
                vaultOutPoint: opKey,
                closesThisCycle,
                closesThisHour: this.hourlyCloseTimestamps.length,
                capCycle: this.maxClosesPerCycle,
                capHour: this.maxClosesPerHour,
              });
              outcomes.push({
                vaultOutPoint: opKey,
                action: "skipped",
                reason: "CLOSE_BUDGET_EXCEEDED",
              });
              continue;
            }

            if (closeLookupFailuresThisCycle >= maxCloseLookupFailuresPerCycle) {
              skipped += 1;
              this.logger.warn("close_lookup_failure_cap_exceeded", {
                vaultOutPoint: opKey,
                closeLookupFailuresThisCycle,
                cap: maxCloseLookupFailuresPerCycle,
              });
              outcomes.push({
                vaultOutPoint: opKey,
                action: "skipped",
                reason: "CLOSE_LOOKUP_BUDGET_EXCEEDED",
              });
              continue;
            }

            const res = await close(this.feeSigner, {
              vaultCell: info.cell,
              vaultCodeCellDep: this.offer.vaultCodeCellDep,
              ownerLockCache: this.ownerLockCache,
              feeRate: this.feeRate,
              maxFeeRate: this.maxFeeRate,
            });
            this.trimOwnerLockCache();

            // Count actual CKB-spending close broadcast toward cycle & hourly caps (K2).
            closesThisCycle += 1;
            this.hourlyCloseTimestamps.push(this.now());

            for (const inp of res.tx.inputs) {
              const k = outPointKey(inp.previousOutput);
              if (k !== opKey) {
                this.recentSelfOutPoints.add(k);
              }
            }

            const { blockNumber } = await waitForCommitAndIndexer(this.client, res.txHash, {
              timeoutMs: this.waitTimeoutMs,
              pollMs: this.waitPollMs,
            });

            this.processedKeys.add(idemKey);
            closed += 1;
            const explorer = explorerUrl(this.network, res.txHash);
            this.logger.info("vault_closed", {
              vaultOutPoint: opKey,
              txHash: res.txHash,
              blockNumber: blockNumber.toString(),
              ownerLockHash: res.ownerLock.hash(),
              ...(explorer ? { explorer } : {}),
            });
            outcomes.push({
              vaultOutPoint: opKey,
              action: "close",
              txHash: res.txHash,
              blockNumber,
            });
          }
        } catch (err) {
          if (err instanceof OwnerPreimageNotFoundError) {
            skipped += 1;
            closeLookupFailuresThisCycle += 1;
            if (this.negativeCacheTtlMs > 0) {
              this.failedVaultCooldowns.set(opKey, this.now() + this.negativeCacheTtlMs);
            }
            this.logger.warn("NO_OWNER_PREIMAGE_ON_CHAIN", {
              vaultOutPoint: opKey,
              ownerLockHash: err.ownerLockHash,
              vaultLockHash: err.vaultLockHash,
            });
            outcomes.push({
              vaultOutPoint: opKey,
              action: "skipped",
              reason: "NO_OWNER_PREIMAGE_ON_CHAIN",
            });
            continue;
          }

          if (err instanceof AutopayValidationError) {
            skipped += 1;
            closeLookupFailuresThisCycle += 1;
            if (this.negativeCacheTtlMs > 0) {
              this.failedVaultCooldowns.set(opKey, this.now() + this.negativeCacheTtlMs);
            }
            this.logger.warn("vault_validation_skipped", {
              vaultOutPoint: opKey,
              code: err.code,
              message: err.message,
            });
            outcomes.push({
              vaultOutPoint: opKey,
              action: "skipped",
              reason: err.code,
            });
            continue;
          }

          const classified = classifyKeeperError(err, {
            vaultOutPoint: {
              txHash: info.cell.outPoint.txHash as Hex,
              index: info.cell.outPoint.index,
            },
            recentSelfOutPoints: this.recentSelfOutPoints,
          });

          if (classified.clearCache) {
            await this.client.cache.clear();
          }

          errors += 1;
          const logFn = classified.alertOperator ? this.logger.error : this.logger.warn;
          logFn("keeper_tx_error", {
            vaultOutPoint: opKey,
            kind: classified.kind,
            clearCache: classified.clearCache,
            alertOperator: classified.alertOperator,
            message: classified.message,
          });
          outcomes.push({
            vaultOutPoint: opKey,
            action: "error",
            errorKind: classified.kind,
            reason: classified.message,
          });

          if (classified.kind === "MAX_FEE_RATE_EXCEEDED") {
            // Stop sending immediately in this cycle on extreme fee rate guard.
            break;
          }
        }
      }

      // Keep recentSelfOutPoints bounded.
      if (this.recentSelfOutPoints.size > 500) {
        this.recentSelfOutPoints.clear();
      }

      return {
        tip,
        scanned: vaults.length,
        due: dueCount,
        collected,
        closed,
        skipped,
        errors,
        outcomes,
      };
    } finally {
      this.cycleRunning = false;
    }
  }

  /** Run the continuous polling loop with exponential backoff on transient RPC errors. */
  async start(): Promise<void> {
    await this.initialize();
    this.running = true;

    while (this.running) {
      try {
        const summary = await this.runPollCycle();
        this.consecutiveRpcErrors = 0;
        this.logger.info("keeper_cycle_complete", {
          tip: summary.tip.toString(),
          scanned: summary.scanned,
          due: summary.due,
          collected: summary.collected,
          closed: summary.closed,
          skipped: summary.skipped,
          errors: summary.errors,
        });
        await sleep(this.pollIntervalMs);
      } catch (err) {
        const classified = classifyKeeperError(err);
        if (classified.clearCache) {
          await this.client.cache.clear().catch(() => {});
        }
        this.consecutiveRpcErrors += 1;
        const delayMs = computeBackoffMs(this.consecutiveRpcErrors);
        this.logger.error("keeper_cycle_failed", {
          kind: classified.kind,
          consecutiveRpcErrors: this.consecutiveRpcErrors,
          backoffMs: delayMs,
          message: classified.message,
        });
        await sleep(delayMs);
      }
    }
  }

  stop(): void {
    this.running = false;
  }
}
