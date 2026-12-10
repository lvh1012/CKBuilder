import crypto from "node:crypto";

export interface NonceRecord {
  expiresAtMs: number;
  expiresAtIso: string;
}

export interface IssuedNonce {
  nonce: string;
  expiresAt: string;
  expiresAtMs: number;
}

export interface NonceStoreOptions {
  maxActiveNonces?: number;
  ttlMs?: number;
  now?: () => number;
}

/**
 * Bounded, race-free one-time nonce store (System Design §5.3.3, Decision 12):
 * - 256-bit cryptographically random hex nonces (`crypto.randomBytes(32)`).
 * - Sweeps expired entries before checking capacity; returns `null` (HTTP 429) if still full,
 *   NEVER evicting unexpired live nonces.
 * - `consume()` performs synchronous atomic `get + delete` before any `await`.
 */
export class NonceStore {
  private readonly store = new Map<string, NonceRecord>();
  private readonly maxActiveNonces: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(opts?: NonceStoreOptions) {
    this.maxActiveNonces = opts?.maxActiveNonces ?? 10_000;
    this.ttlMs = opts?.ttlMs ?? 300_000;
    this.now = opts?.now ?? (() => Date.now());
  }

  /** Sweep expired entries from the head of the insertion-ordered Map (O(expired), O(1) when full of live nonces). */
  sweepExpired(): number {
    const current = this.now();
    let removed = 0;
    for (const [key, rec] of this.store) {
      if (current > rec.expiresAtMs) {
        this.store.delete(key);
        removed += 1;
      } else {
        // All entries share a fixed ttlMs and monotonic insertion timestamps,
        // so once an unexpired entry is reached all remaining entries are also live.
        break;
      }
    }
    return removed;
  }

  /**
   * Issue a fresh 256-bit hex nonce, or return `null` when the store is at capacity
   * with unexpired nonces (caller MUST return HTTP 429).
   */
  issue(): IssuedNonce | null {
    this.sweepExpired();
    if (this.store.size >= this.maxActiveNonces) {
      return null;
    }
    const nonce = crypto.randomBytes(32).toString("hex");
    const expiresAtMs = this.now() + this.ttlMs;
    const expiresAtIso = new Date(expiresAtMs).toISOString();
    this.store.set(nonce, { expiresAtMs, expiresAtIso });
    return {
      nonce,
      expiresAt: expiresAtIso,
      expiresAtMs,
    };
  }

  /**
   * Atomically consume a nonce synchronously (before any `await`).
   * Returns the record only if it existed AND has not expired; otherwise `null`.
   */
  consume(nonce: string): NonceRecord | null {
    if (typeof nonce !== "string" || nonce.length === 0) {
      return null;
    }
    const rec = this.store.get(nonce);
    if (rec === undefined) {
      return null;
    }
    this.store.delete(nonce);
    if (this.now() > rec.expiresAtMs) {
      return null;
    }
    return rec;
  }

  get size(): number {
    return this.store.size;
  }
}
