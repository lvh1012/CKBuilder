import { TransactionRejectedError, type Hex } from "@autopay/sdk";

export type KeeperErrorKind =
  | "IMMATURE"
  | "VAULT_SPENT"
  | "FEE_CELL_SPENT"
  | "OWNER_OR_PEER_CONFLICT"
  | "SELF_CONFLICT"
  | "MAX_FEE_RATE_EXCEEDED"
  | "TX_REJECTED"
  | "RPC_TRANSIENT"
  | "UNKNOWN";

export interface ClassifiedKeeperError {
  kind: KeeperErrorKind;
  clearCache: boolean;
  retryable: boolean;
  backoff: boolean;
  alertOperator: boolean;
  message: string;
}

export interface ErrorClassificationContext {
  vaultOutPoint?: { txHash: Hex; index: bigint };
  /** OutPoints of fee/provider cells recently spent by this keeper instance. */
  recentSelfOutPoints?: ReadonlySet<string>;
}

const BACKOFF_SCHEDULE_MS = [2_000, 4_000, 8_000, 16_000, 30_000] as const;

/** Compute exponential backoff delay (2s -> 4s -> 8s -> 16s -> capped at 30s). */
export function computeBackoffMs(consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) return 0;
  const idx = Math.min(consecutiveFailures - 1, BACKOFF_SCHEDULE_MS.length - 1);
  return BACKOFF_SCHEDULE_MS[idx] ?? 30_000;
}

function extractMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * Classify CKB RPC and transaction execution errors according to System Design §5.2.4.
 */
export function classifyKeeperError(
  err: unknown,
  ctx?: ErrorClassificationContext,
): ClassifiedKeeperError {
  const message = extractMessage(err);

  if (err instanceof TransactionRejectedError || /status\s*===?\s*["']?rejected/i.test(message)) {
    return {
      kind: "TX_REJECTED",
      clearCache: true,
      retryable: true,
      backoff: false,
      alertOperator: false,
      message,
    };
  }

  if (/Max fee rate exceeded/i.test(message)) {
    return {
      kind: "MAX_FEE_RATE_EXCEEDED",
      clearCache: false,
      retryable: false,
      backoff: false,
      alertOperator: true,
      message,
    };
  }

  if (/Immature\s*\(/i.test(message) || /\bImmature\b/.test(message)) {
    return {
      kind: "IMMATURE",
      clearCache: false,
      retryable: true,
      backoff: false,
      alertOperator: false,
      message,
    };
  }

  if (
    /TransactionFailedToResolve/i.test(message) ||
    /Unknown\s*\(\s*OutPoint/i.test(message) ||
    /Dead\s*\(\s*OutPoint/i.test(message)
  ) {
    const vaultTxHash = ctx?.vaultOutPoint?.txHash.toLowerCase();
    const isVaultSpent =
      vaultTxHash !== undefined && message.toLowerCase().includes(vaultTxHash.slice(2));
    return {
      kind: isVaultSpent ? "VAULT_SPENT" : "FEE_CELL_SPENT",
      clearCache: true,
      retryable: true,
      backoff: false,
      alertOperator: false,
      message,
    };
  }

  if (/PoolRejectedRBF/i.test(message) || /PoolRejectedDuplicatedTransaction/i.test(message)) {
    let isSelfConflict = false;
    if (ctx?.recentSelfOutPoints) {
      const lower = message.toLowerCase();
      for (const opKey of ctx.recentSelfOutPoints) {
        const txPart = opKey.split(":")[0]?.replace(/^0x/, "");
        if (txPart && txPart.length === 64 && lower.includes(txPart)) {
          isSelfConflict = true;
          break;
        }
      }
    }
    return {
      kind: isSelfConflict ? "SELF_CONFLICT" : "OWNER_OR_PEER_CONFLICT",
      clearCache: true,
      retryable: true,
      backoff: false,
      alertOperator: false,
      message,
    };
  }

  if (/Timed out\b.*waiting for (transaction|indexer tip)/i.test(message)) {
    return {
      kind: "RPC_TRANSIENT",
      clearCache: true,
      retryable: true,
      backoff: true,
      alertOperator: false,
      message,
    };
  }

  if (
    /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|fetch failed|network error|HTTP 5\d\d|502|503|504|socket hang up|timed out/i.test(
      message,
    )
  ) {
    return {
      kind: "RPC_TRANSIENT",
      clearCache: false,
      retryable: true,
      backoff: true,
      alertOperator: false,
      message,
    };
  }

  return {
    kind: "UNKNOWN",
    clearCache: true,
    retryable: true,
    backoff: true,
    alertOperator: false,
    message,
  };
}
