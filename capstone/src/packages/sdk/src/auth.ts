import type {
  AutopayAuthHeaderPayload,
  CanonicalAuthMessageParams,
} from "./types.js";

/**
 * Build the canonical HTTP 402 login challenge message verbatim (System Design §5.3.3):
 * ```
 * CKB Autopay Vault Login
 * Origin: <origin>
 * Offer: <offerId>
 * Nonce: <nonce>
 * Expires-At: <expiresAt>
 * ```
 */
const CONTROL_NEWLINE_RE = /[\r\n]/;

function assertSingleLine(value: string, field: string): string {
  if (typeof value !== "string" || value.length === 0 || CONTROL_NEWLINE_RE.test(value)) {
    throw new Error(`Invalid canonical auth field "${field}": must be a non-empty single-line string`);
  }
  return value;
}

export function buildCanonicalAuthMessage(params: CanonicalAuthMessageParams): string {
  const origin = assertSingleLine(params.origin, "origin");
  const offerId = assertSingleLine(params.offerId, "offerId");
  const nonce = assertSingleLine(params.nonce, "nonce");
  const expiresAt = assertSingleLine(params.expiresAt, "expiresAt");
  return [
    "CKB Autopay Vault Login",
    `Origin: ${origin}`,
    `Offer: ${offerId}`,
    `Nonce: ${nonce}`,
    `Expires-At: ${expiresAt}`,
  ].join("\n");
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(input: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) {
    throw new Error("Invalid base64url encoding");
  }
  const padded = input.replace(/-/g, "+").replace(/_/g, "/");
  const mod = padded.length % 4;
  if (mod === 1) {
    throw new Error("Invalid base64url length");
  }
  const b64 = mod === 0 ? padded : padded + "=".repeat(4 - mod);
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** Encode an `X-Autopay-Auth` payload object into a base64url JSON header value (Node & browser safe). */
export function encodeAutopayAuthHeader(payload: AutopayAuthHeaderPayload): string {
  const json = JSON.stringify({
    nonce: payload.nonce,
    signature: payload.signature,
    identity: payload.identity,
    signType: payload.signType,
  });
  return bytesToBase64Url(new TextEncoder().encode(json));
}

/** Decode and structurally validate a base64url JSON `X-Autopay-Auth` header value. */
export function decodeAutopayAuthHeader(header: string): AutopayAuthHeaderPayload {
  if (typeof header !== "string" || header.trim().length === 0) {
    throw new Error("Empty X-Autopay-Auth header");
  }
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(
    base64UrlToBytes(header.trim()),
  );
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("X-Autopay-Auth payload must be a JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  if (
    typeof obj["nonce"] !== "string" ||
    typeof obj["signature"] !== "string" ||
    typeof obj["identity"] !== "string" ||
    typeof obj["signType"] !== "string"
  ) {
    throw new Error("X-Autopay-Auth payload must contain string fields: nonce, signature, identity, signType");
  }
  return {
    nonce: obj["nonce"],
    signature: obj["signature"],
    identity: obj["identity"],
    signType: obj["signType"],
  };
}
