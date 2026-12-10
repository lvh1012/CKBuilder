import { ccc } from "@ckb-ccc/connector-react";
import { TESTNET_VAULT_DEPLOYMENT, type Hex, type VaultOffer } from "@autopay/sdk";

const CONTROL_NEWLINE_RE = /[\r\n]/;

export interface OfferChallengeResponse {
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

export interface ParsedOfferState {
  origin: string;
  sdkOffer: VaultOffer;
  graceBlocks: bigint;
  challenge: { nonce: string; expiresAt: string };
}

export interface PremiumAccessResponse {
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

export function parseHttpUrl(raw: string, label: string): URL {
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

export function parseOfferChallengeResponse(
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

const PREMIUM_ACCESS_FIELDS = [
  "ownerLockHash",
  "lastPaymentTxHash",
  "lastPaymentBlock",
  "expiresAtBlock",
] as const;

/** The API URL is user-supplied, so a 200 body is checked before render code reads `access.*` from it. */
export function parsePremiumAccessResponse(body: unknown): PremiumAccessResponse {
  const b = body as Partial<PremiumAccessResponse> | null;
  const access = b?.access as Record<string, unknown> | null | undefined;
  if (
    typeof b?.status !== "string" ||
    typeof b.sessionToken !== "string" ||
    typeof b.resource !== "object" ||
    b.resource === null ||
    typeof access !== "object" ||
    access === null ||
    PREMIUM_ACCESS_FIELDS.some((k) => typeof access[k] !== "string")
  ) {
    throw new Error("Malformed premium access response from Demo API");
  }
  return b as PremiumAccessResponse;
}

/**
 * Cold-start resilient fetch for Render Free Web Services (~30–50s wake-up after 15m idle).
 * Surfaces a friendly wake notice if the request takes > 3.5s and retries once on transient 502/503/504 or network error.
 */
export async function fetchApiWithColdStart(
  url: string,
  init: RequestInit,
  onWakeNotice: (msg: string) => void,
): Promise<Response> {
  const MAX_ATTEMPTS = 2;
  const ATTEMPT_TIMEOUT_MS = 65_000;
  let lastError: unknown;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const wakeTimer = setTimeout(() => {
      onWakeNotice(
        attempt === 1
          ? "Waking up Demo API on Render Free (~30–50s on cold start)..."
          : "Still waking up Demo API (retry 2/2)...",
      );
    }, 3_500);

    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS) });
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
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error("Demo API request failed after cold-start retry");
}
