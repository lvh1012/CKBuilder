import crypto from "node:crypto";
import { ccc } from "@ckb-ccc/core";
import {
  buildCanonicalAuthMessage,
  decodeAutopayAuthHeader,
  type Hex,
} from "@autopay/sdk";
import type { ValidatedDemoApiConfig } from "./config.js";
import type { NonceStore } from "./nonce-store.js";

const SIGNATURE_65B_RE = /^0x[0-9a-fA-F]{130}$/;
const COMPRESSED_PUBKEY_33B_RE = /^0x(02|03)[0-9a-fA-F]{64}$/;
const EVM_ADDR_20B_RE = /^0x[0-9a-fA-F]{40}$/;
const HEX_32B_RE = /^0x[0-9a-fA-F]{64}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

export type AuthVerifyResult =
  | { ok: true; ownerLock: ccc.Script; ownerLockHash: Hex }
  | { ok: false; reason: string };

export interface SessionTokenPayload {
  ownerLockHash: Hex;
  offerId: string;
  exp: number;
}

export type SessionVerifyResult =
  | { ok: true; payload: SessionTokenPayload }
  | { ok: false; reason: string };

/**
 * Verify `X-Autopay-Auth` header (System Design §5.3.3):
 * 1. Decode base64url JSON payload.
 * 2. Synchronously atomically consume the nonce BEFORE any `await`.
 * 3. Strictly validate `signature` (65B hex) and `identity` (`CkbSecp256k1` 33B compressed pubkey
 *    or `EvmPersonal` 20B EVM address). Reject all other `signType` values.
 * 4. Reconstruct the canonical login message purely server-side from `(config.origin, offerId, nonce, stored.expiresAtIso)`.
 * 5. Wrap `ccc.Signer.verifyMessage` in `try/catch` so malformed curves/inputs return `401`, never `500`.
 */
export async function verifyAutopayAuthHeader(
  deps: {
    client: ccc.Client;
    config: ValidatedDemoApiConfig;
    nonceStore: NonceStore;
  },
  headerValue: string,
): Promise<AuthVerifyResult> {
  let payload;
  try {
    payload = decodeAutopayAuthHeader(headerValue);
  } catch {
    return { ok: false, reason: "MALFORMED_AUTH_HEADER" };
  }

  // CRITICAL: synchronous atomic consume BEFORE any `await`!
  const nonceRecord = deps.nonceStore.consume(payload.nonce);
  if (!nonceRecord) {
    return { ok: false, reason: "INVALID_OR_EXPIRED_NONCE" };
  }

  if (!SIGNATURE_65B_RE.test(payload.signature)) {
    return { ok: false, reason: "MALFORMED_SIGNATURE" };
  }

  let signType: ccc.SignerSignType;
  let ownerLock: ccc.Script;

  try {
    if (payload.signType === ccc.SignerSignType.CkbSecp256k1) {
      if (!COMPRESSED_PUBKEY_33B_RE.test(payload.identity)) {
        return { ok: false, reason: "INVALID_SECP256K1_PUBKEY" };
      }
      signType = ccc.SignerSignType.CkbSecp256k1;
      ownerLock = await ccc.Script.fromKnownScript(
        deps.client,
        ccc.KnownScript.Secp256k1Blake160,
        ccc.hashCkbShort(payload.identity),
      );
    } else if (payload.signType === ccc.SignerSignType.EvmPersonal) {
      if (!EVM_ADDR_20B_RE.test(payload.identity)) {
        return { ok: false, reason: "INVALID_EVM_ADDRESS" };
      }
      signType = ccc.SignerSignType.EvmPersonal;
      const omniArgs = ccc.hexFrom([0x12, ...ccc.bytesFrom(payload.identity), 0x00]);
      ownerLock = await ccc.Script.fromKnownScript(
        deps.client,
        ccc.KnownScript.OmniLock,
        omniArgs,
      );
    } else {
      return { ok: false, reason: "UNSUPPORTED_SIGN_TYPE" };
    }
  } catch {
    return { ok: false, reason: "OWNER_LOCK_DERIVATION_FAILED" };
  }

  const expectedMessage = buildCanonicalAuthMessage({
    origin: deps.config.origin,
    offerId: deps.config.offer.offerId,
    nonce: payload.nonce,
    expiresAt: nonceRecord.expiresAtIso,
  });

  try {
    const valid = await ccc.Signer.verifyMessage(
      expectedMessage,
      new ccc.Signature(payload.signature, payload.identity, signType),
    );
    if (!valid) {
      return { ok: false, reason: "SIGNATURE_VERIFICATION_FAILED" };
    }
  } catch {
    return { ok: false, reason: "SIGNATURE_VERIFICATION_ERROR" };
  }

  return {
    ok: true,
    ownerLock,
    ownerLockHash: ownerLock.hash() as Hex,
  };
}

/** Issue an HMAC-SHA256 session token (`<base64url(payload)>.<base64url(sig)>`, TTL <= 1h). */
export function issueSessionToken(
  hmacSecret: string,
  params: {
    ownerLockHash: Hex;
    offerId: string;
    ttlSec?: number;
    nowSec?: number;
  },
): string {
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const ttlSec = Math.min(Math.max(1, params.ttlSec ?? 3_600), 3_600);
  const payload: SessionTokenPayload = {
    ownerLockHash: params.ownerLockHash.toLowerCase() as Hex,
    offerId: params.offerId,
    exp: nowSec + ttlSec,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sigB64 = crypto
    .createHmac("sha256", hmacSecret)
    .update(payloadB64)
    .digest("base64url");
  return `${payloadB64}.${sigB64}`;
}

/**
 * Verify an HMAC-SHA256 session token.
 * Checks `actualBuf.length === expectedBuf.length` BEFORE `crypto.timingSafeEqual`
 * to prevent `ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH` crashes.
 */
export function verifySessionToken(
  hmacSecret: string,
  expectedOfferId: string,
  token: string,
  nowSec = Math.floor(Date.now() / 1000),
): SessionVerifyResult {
  if (typeof token !== "string") {
    return { ok: false, reason: "MALFORMED_TOKEN" };
  }
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { ok: false, reason: "MALFORMED_TOKEN" };
  }
  const [payloadB64, sigB64] = parts;
  if (!BASE64URL_RE.test(payloadB64) || !BASE64URL_RE.test(sigB64)) {
    return { ok: false, reason: "MALFORMED_TOKEN" };
  }

  const expectedSigBuf = crypto.createHmac("sha256", hmacSecret).update(payloadB64).digest();
  const actualSigBuf = Buffer.from(sigB64, "base64url");

  // Guard length BEFORE timingSafeEqual!
  if (actualSigBuf.length !== expectedSigBuf.length) {
    return { ok: false, reason: "INVALID_TOKEN_SIGNATURE" };
  }
  if (!crypto.timingSafeEqual(actualSigBuf, expectedSigBuf)) {
    return { ok: false, reason: "INVALID_TOKEN_SIGNATURE" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "MALFORMED_TOKEN_PAYLOAD" };
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "MALFORMED_TOKEN_PAYLOAD" };
  }
  const obj = parsed as Record<string, unknown>;
  if (
    typeof obj["ownerLockHash"] !== "string" ||
    !HEX_32B_RE.test(obj["ownerLockHash"]) ||
    typeof obj["offerId"] !== "string" ||
    typeof obj["exp"] !== "number" ||
    !Number.isFinite(obj["exp"])
  ) {
    return { ok: false, reason: "MALFORMED_TOKEN_PAYLOAD" };
  }

  if (obj["offerId"] !== expectedOfferId) {
    return { ok: false, reason: "OFFER_ID_MISMATCH" };
  }
  if (obj["exp"] <= nowSec) {
    return { ok: false, reason: "TOKEN_EXPIRED" };
  }

  return {
    ok: true,
    payload: {
      ownerLockHash: obj["ownerLockHash"].toLowerCase() as Hex,
      offerId: obj["offerId"],
      exp: obj["exp"],
    },
  };
}
