import { ccc } from "@ckb-ccc/core";
import {
  buildVaultLockForOffer,
  getIndexerTip,
  type Hex,
} from "@autopay/sdk";
import type { ValidatedDemoApiConfig } from "./config.js";

export interface ImmutableTxBody {
  outputs: ccc.CellOutput[];
  outputsData: Hex[];
}

export interface VerifiedPayment {
  txHash: Hex;
  blockNumber: bigint;
  /** Exclusive upper bound: access is valid iff `effectiveTip < expiresAtBlock`. */
  expiresAtBlock: bigint;
}

/**
 * Bounded LRU cache storing ONLY immutable transaction output bodies (`txHash -> { outputs, outputsData }`).
 * NEVER caches `status` or `blockNumber` (reorg-safe by blake2b-256 immutability).
 */
export class ImmutableTxBodyCache {
  private readonly map = new Map<Hex, ImmutableTxBody>();
  private readonly maxEntries: number;

  constructor(maxEntries = 2_000) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  get(txHash: Hex): ImmutableTxBody | undefined {
    const key = txHash.toLowerCase() as Hex;
    const value = this.map.get(key);
    if (value === undefined) return undefined;
    // Refresh LRU recency
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(txHash: Hex, body: ImmutableTxBody): void {
    const key = txHash.toLowerCase() as Hex;
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey);
      }
    }
    this.map.set(key, body);
  }

  get size(): number {
    return this.map.size;
  }
}

/**
 * On-chain payment window verifier (Decision 9, System Design §5.3.4):
 * - Computes `effectiveTip = min(nodeTip, indexerTip)` and clamped `minValidBlock`.
 * - Queries `findTransactions(offerVaultLock exact, groupByTransaction: true, "desc", 10)`
 *   WITHOUT `filter.blockRange` (RocksDB O(1) early stop).
 * - Uses `getTransactionNoCache` for `status === "committed"` and `blockNumber`.
 * - Short-circuits on `outputs` first (exact 1 vault output matching caller + `providerOut >= amount`).
 * - Enforces `maxTxsPerCheck`, `maxInputsPerTx`, and `maxRpcResolvesPerCheck`.
 * - Blocks Sybil `cancel vault_A + create vault_B` via strict vault-input check.
 */
export class PaymentVerifier {
  private readonly client: ccc.Client;
  private readonly config: ValidatedDemoApiConfig;
  private readonly txBodyCache: ImmutableTxBodyCache;
  private readonly vaultCodes: ReadonlySet<string>;
  private readonly providerLockHash: string;
  private readonly expectedToken: ccc.Script | null;

  constructor(
    client: ccc.Client,
    config: ValidatedDemoApiConfig,
    txBodyCache?: ImmutableTxBodyCache,
  ) {
    this.client = client;
    this.config = config;
    this.txBodyCache = txBodyCache ?? new ImmutableTxBodyCache(config.maxTxCacheEntries);
    this.vaultCodes = new Set<string>([
      config.offer.vaultCodeHash.toLowerCase(),
      ...config.previousDeployDataHashes.map((h) => h.toLowerCase()),
    ]);
    this.providerLockHash = ccc.Script.from(config.offer.providerLock).hash().toLowerCase();
    this.expectedToken =
      config.offer.tokenType != null ? ccc.Script.from(config.offer.tokenType) : null;
  }

  private matchesVaultModeOutput(output: ccc.CellOutput, dataHex: Hex): boolean {
    const bytes = ccc.bytesFrom(dataHex);
    if (this.expectedToken == null) {
      return output.type == null && bytes.length === 0;
    }
    return output.type != null && output.type.eq(this.expectedToken) && bytes.length === 16;
  }

  private matchesVaultModeInput(output: ccc.CellOutput): boolean {
    if (this.expectedToken == null) {
      return output.type == null;
    }
    return output.type != null && output.type.eq(this.expectedToken);
  }

  private computeProviderOut(tx: ccc.Transaction): bigint {
    let total = 0n;
    for (let i = 0; i < tx.outputs.length; i++) {
      const out = tx.outputs[i];
      if (!out) continue;
      if (out.lock.hash().toLowerCase() !== this.providerLockHash) continue;

      const dataBytes = ccc.bytesFrom(tx.outputsData[i] ?? "0x");
      if (this.expectedToken == null) {
        if (out.type == null && dataBytes.length === 0) {
          total += out.capacity;
        }
      } else {
        if (out.type != null && out.type.eq(this.expectedToken) && dataBytes.length === 16) {
          total += ccc.numFromBytes(dataBytes);
        }
      }
    }
    return total;
  }

  async verifyPayment(ownerLockHash: Hex): Promise<VerifiedPayment | null> {
    const offer = this.config.offer;
    const offerVaultLock = buildVaultLockForOffer(offer, ownerLockHash);

    const [nodeTip, indexerTipObj] = await Promise.all([
      this.client.getTip(),
      getIndexerTip(this.client),
    ]);
    const effectiveTip =
      nodeTip < indexerTipObj.blockNumber ? nodeTip : indexerTipObj.blockNumber;

    const windowSize = offer.periodBlocks + this.config.graceBlocks;
    const minValidBlock =
      effectiveTip + 1n > windowSize ? effectiveTip - windowSize + 1n : 0n;

    let scanned = 0;
    let rpcResolves = 0;

    for await (const txRec of this.client.findTransactions(
      {
        script: offerVaultLock,
        scriptType: "lock",
        scriptSearchMode: "exact",
        groupByTransaction: true,
      },
      "desc",
      10,
    )) {
      if (scanned >= this.config.maxTxsPerCheck || rpcResolves >= this.config.maxRpcResolvesPerCheck) {
        return null;
      }

      // Descending order: stop immediately once below the valid window.
      if (txRec.blockNumber < minValidBlock) {
        break;
      }

      // P1: Increment scanned BEFORE skipping unconfirmed/future-indexer txs so
      // spamming dust txs inside the latest `minConfirmations` blocks cannot bypass `maxTxsPerCheck`.
      scanned += 1;

      // P2: `minConfirmations` is the number of additional blocks required after inclusion
      // (`0n` = committed in `effectiveTip`; `k` = at least `k` blocks built on top of `blockNumber`).
      if (
        txRec.blockNumber > effectiveTip ||
        effectiveTip - txRec.blockNumber < this.config.minConfirmations
      ) {
        continue;
      }

      const txHash = txRec.txHash as Hex;
      const txRes = await this.client.getTransactionNoCache(txHash);
      if (
        !txRes ||
        txRes.status !== "committed" ||
        txRes.blockNumber === undefined ||
        !txRes.transaction
      ) {
        continue;
      }

      if (
        txRes.blockNumber < minValidBlock ||
        txRes.blockNumber > effectiveTip ||
        effectiveTip - txRes.blockNumber < this.config.minConfirmations
      ) {
        continue;
      }

      const tx = txRes.transaction;
      // Record immutable output body in LRU for potential future input resolution.
      this.txBodyCache.set(txHash, {
        outputs: tx.outputs,
        outputsData: tx.outputsData as Hex[],
      });

      // Step 4: Output-first short-circuit (zero extra RPCs if vault output or providerOut fails).
      const vaultOutIndices: number[] = [];
      for (let i = 0; i < tx.outputs.length; i++) {
        const out = tx.outputs[i];
        if (out && this.vaultCodes.has(out.lock.codeHash.toLowerCase())) {
          vaultOutIndices.push(i);
        }
      }
      if (vaultOutIndices.length !== 1) {
        continue;
      }
      const vaultOutIdx = vaultOutIndices[0]!;
      const vaultOut = tx.outputs[vaultOutIdx]!;
      const vaultOutData = (tx.outputsData[vaultOutIdx] ?? "0x") as Hex;
      if (!vaultOut.lock.eq(offerVaultLock) || !this.matchesVaultModeOutput(vaultOut, vaultOutData)) {
        continue;
      }

      const providerOut = this.computeProviderOut(tx);
      if (providerOut < offer.amount) {
        continue;
      }

      if (tx.inputs.length > this.config.maxInputsPerTx) {
        continue;
      }

      // Step 5: Resolve inputs through immutable body LRU cache & block Sybil cancel+create.
      let vaultInputCount = 0;
      let inputCheckFailed = false;
      let providerIn = 0n;

      for (const inp of tx.inputs) {
        const prevHash = inp.previousOutput.txHash as Hex;
        const prevIdx = Number(inp.previousOutput.index);

        let body = this.txBodyCache.get(prevHash);
        if (!body) {
          if (rpcResolves >= this.config.maxRpcResolvesPerCheck) {
            return null;
          }
          rpcResolves += 1;
          const prevRes = await this.client.getTransactionNoCache(prevHash);
          if (!prevRes?.transaction) {
            inputCheckFailed = true;
            break;
          }
          body = {
            outputs: prevRes.transaction.outputs,
            outputsData: prevRes.transaction.outputsData as Hex[],
          };
          this.txBodyCache.set(prevHash, body);
        }

        const prevOut = body.outputs[prevIdx];
        const prevData = (body.outputsData[prevIdx] ?? "0x") as Hex;
        if (!prevOut) {
          inputCheckFailed = true;
          break;
        }

        // Anti-Sybil vault input guard: at most 1 vault input across VAULT_CODES,
        // and if present it MUST match caller's exact offerVaultLock and asset mode.
        if (this.vaultCodes.has(prevOut.lock.codeHash.toLowerCase())) {
          vaultInputCount += 1;
          if (
            vaultInputCount > 1 ||
            !prevOut.lock.eq(offerVaultLock) ||
            !this.matchesVaultModeInput(prevOut)
          ) {
            inputCheckFailed = true;
            break;
          }
        }

        // Net provider inputs
        if (prevOut.lock.hash().toLowerCase() === this.providerLockHash) {
          if (this.expectedToken == null) {
            providerIn += prevOut.capacity;
          } else if (prevOut.type != null && prevOut.type.eq(this.expectedToken)) {
            const bytes = ccc.bytesFrom(prevData);
            if (bytes.length < 16) {
              inputCheckFailed = true;
              break;
            }
            providerIn += ccc.numFromBytes(bytes.slice(0, 16));
          }
        }
      }

      if (inputCheckFailed) {
        continue;
      }

      if (providerOut >= providerIn && providerOut - providerIn >= offer.amount) {
        return {
          txHash,
          blockNumber: txRes.blockNumber,
          expiresAtBlock: txRes.blockNumber + windowSize,
        };
      }
    }

    return null;
  }
}
