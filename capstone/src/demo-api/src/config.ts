import { ccc } from "@ckb-ccc/core";
import {
  AutopayValidationError,
  validateOffer,
  type Hex,
  type VaultOffer,
} from "@autopay/sdk";

export interface DemoApiConfigInput {
  /** Fixed canonical identity origin (e.g. "https://autopay-demo.example.com" or "http://localhost:4020"). */
  origin: string;
  /** Explicit allowlist of browser origins for CORS (wildcard "*" is forbidden). */
  corsOrigins: string[];
  /** HMAC-SHA256 secret for session tokens (must be >= 32 UTF-8 bytes). */
  hmacSecret: string;
  /** Subscription offer terms. */
  offer: VaultOffer;
  /** Grace blocks G added to N for payment validity window (effectiveTip < Bp + N + G). */
  graceBlocks: bigint;
  /** Minimum confirmations required on payment tx. Default: 0n. */
  minConfirmations?: bigint;
  /** Optional older deployed vault data hashes guarded against cross-deploy reuse. */
  previousDeployDataHashes?: Hex[];
  /** Nonce TTL in ms. Default: 300_000 (5 minutes). */
  nonceTtlMs?: number;
  /** Session token TTL in seconds (capped at 3600). Default: 3600. */
  sessionTtlSec?: number;
  /** Max live nonces before returning 429 (never evicts live nonces). Default: 10_000. */
  maxActiveNonces?: number;
  /** Max transactions scanned per payment check. Default: 50. */
  maxTxsPerCheck?: number;
  /** Max inputs allowed in a candidate payment tx. Default: 32. */
  maxInputsPerTx?: number;
  /** Max RPC input-resolution fetches per payment check. Default: 100. */
  maxRpcResolvesPerCheck?: number;
  /** Max immutable tx body cache entries. Default: 2_000. */
  maxTxCacheEntries?: number;
  /** Max allowed auth header byte length. Default: 4_096. */
  maxHeaderBytes?: number;
  /** Max allowed request body byte length. Default: 4_096. */
  maxBodyBytes?: number;
  /** Allow short periods (< 100 blocks) on devnet. */
  allowShortPeriodDevnet?: boolean;
}

export interface ValidatedDemoApiConfig {
  origin: string;
  corsOrigins: ReadonlySet<string>;
  hmacSecret: string;
  offer: VaultOffer;
  graceBlocks: bigint;
  minConfirmations: bigint;
  previousDeployDataHashes: Hex[];
  nonceTtlMs: number;
  sessionTtlSec: number;
  maxActiveNonces: number;
  maxTxsPerCheck: number;
  maxInputsPerTx: number;
  maxRpcResolvesPerCheck: number;
  maxTxCacheEntries: number;
  maxHeaderBytes: number;
  maxBodyBytes: number;
}

const HEX_32B_RE = /^0x[0-9a-fA-F]{64}$/;

function validateUrlOrigin(raw: string, label: string): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new AutopayValidationError("INVALID_ORIGIN", `${label} must be a non-empty URL origin`);
  }
  const trimmed = raw.trim();
  if (trimmed === "*") {
    throw new AutopayValidationError("WILDCARD_ORIGIN_FORBIDDEN", `${label} must not contain "*"`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AutopayValidationError("INVALID_ORIGIN", `${label} "${trimmed}" is not a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new AutopayValidationError(
      "INVALID_ORIGIN_PROTOCOL",
      `${label} must use http: or https: protocol, got ${parsed.protocol}`,
    );
  }
  if (parsed.origin !== trimmed) {
    throw new AutopayValidationError(
      "INVALID_ORIGIN_FORMAT",
      `${label} must be a bare origin without trailing slash, path, or query (expected "${parsed.origin}", got "${trimmed}")`,
    );
  }
  return parsed.origin;
}

/**
 * Fail-fast startup validator for Demo API configuration (System Design §5.3.2).
 */
export async function validateDemoApiConfig(
  client: ccc.Client,
  input: DemoApiConfigInput,
): Promise<ValidatedDemoApiConfig> {
  const origin = validateUrlOrigin(input.origin, "DEMO_API_ORIGIN");

  if (!Array.isArray(input.corsOrigins)) {
    throw new AutopayValidationError(
      "INVALID_CORS_ORIGINS",
      "DEMO_API_CORS_ORIGINS must be an array of origins",
    );
  }
  const corsSet = new Set<string>();
  for (const entry of input.corsOrigins) {
    corsSet.add(validateUrlOrigin(entry, "DEMO_API_CORS_ORIGINS entry"));
  }

  if (typeof input.hmacSecret !== "string" || Buffer.byteLength(input.hmacSecret, "utf8") < 32) {
    throw new AutopayValidationError(
      "WEAK_HMAC_SECRET",
      "DEMO_API_HMAC_SECRET must be at least 32 bytes long",
    );
  }

  await validateOffer(
    client,
    input.offer,
    input.allowShortPeriodDevnet ? { allowShortPeriodDevnet: true } : undefined,
  );

  if (typeof input.graceBlocks !== "bigint" || input.graceBlocks < 0n) {
    throw new AutopayValidationError("INVALID_GRACE_BLOCKS", "graceBlocks must be a bigint >= 0n");
  }

  const minConfirmations = input.minConfirmations ?? 0n;
  if (typeof minConfirmations !== "bigint" || minConfirmations < 0n) {
    throw new AutopayValidationError(
      "INVALID_MIN_CONFIRMATIONS",
      "minConfirmations must be a bigint >= 0n",
    );
  }

  const prevHashes: Hex[] = [];
  for (const h of input.previousDeployDataHashes ?? []) {
    if (!HEX_32B_RE.test(h)) {
      throw new AutopayValidationError(
        "INVALID_PREV_DEPLOY_HASH",
        `previousDeployDataHashes entry must be 32-byte 0x hex, got ${h}`,
      );
    }
    prevHashes.push(h.toLowerCase() as Hex);
  }

  const assertPositiveInt = (value: number, label: string): number => {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new AutopayValidationError(
        "INVALID_LIMITS",
        `${label} must be a positive safe integer, got ${String(value)}`,
      );
    }
    return value;
  };

  const nonceTtlMs = assertPositiveInt(input.nonceTtlMs ?? 300_000, "nonceTtlMs");
  const rawSessionTtl = assertPositiveInt(input.sessionTtlSec ?? 3_600, "sessionTtlSec");
  const sessionTtlSec = Math.min(rawSessionTtl, 3_600);
  const maxActiveNonces = assertPositiveInt(input.maxActiveNonces ?? 10_000, "maxActiveNonces");
  const maxTxsPerCheck = assertPositiveInt(input.maxTxsPerCheck ?? 50, "maxTxsPerCheck");
  const maxInputsPerTx = assertPositiveInt(input.maxInputsPerTx ?? 32, "maxInputsPerTx");
  const maxRpcResolvesPerCheck = assertPositiveInt(
    input.maxRpcResolvesPerCheck ?? 100,
    "maxRpcResolvesPerCheck",
  );
  const maxTxCacheEntries = assertPositiveInt(
    input.maxTxCacheEntries ?? 2_000,
    "maxTxCacheEntries",
  );
  const maxHeaderBytes = assertPositiveInt(input.maxHeaderBytes ?? 4_096, "maxHeaderBytes");
  const maxBodyBytes = assertPositiveInt(input.maxBodyBytes ?? 4_096, "maxBodyBytes");

  return {
    origin,
    corsOrigins: corsSet,
    hmacSecret: input.hmacSecret,
    offer: input.offer,
    graceBlocks: input.graceBlocks,
    minConfirmations,
    previousDeployDataHashes: prevHashes,
    nonceTtlMs,
    sessionTtlSec,
    maxActiveNonces,
    maxTxsPerCheck,
    maxInputsPerTx,
    maxRpcResolvesPerCheck,
    maxTxCacheEntries,
    maxHeaderBytes,
    maxBodyBytes,
  };
}
