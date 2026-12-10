import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { ccc } from "@ckb-ccc/core";
import type { Hex } from "@autopay/sdk";
import {
  issueSessionToken,
  verifyAutopayAuthHeader,
  verifySessionToken,
} from "./auth.js";
import type { ValidatedDemoApiConfig } from "./config.js";
import { NonceStore } from "./nonce-store.js";
import { PaymentVerifier, type VerifiedPayment } from "./payment-verifier.js";

export interface DemoApiServerDeps {
  client: ccc.Client;
  config: ValidatedDemoApiConfig;
  nonceStore?: NonceStore;
  paymentVerifier?: PaymentVerifier;
  now?: () => number;
  premiumResource?: Record<string, unknown>;
}

function serializeOffer(config: ValidatedDemoApiConfig): Record<string, unknown> {
  const providerLock = ccc.Script.from(config.offer.providerLock);
  const tokenType =
    config.offer.tokenType != null ? ccc.Script.from(config.offer.tokenType) : null;
  const dep = ccc.CellDep.from(config.offer.vaultCodeCellDep);

  return {
    offerId: config.offer.offerId,
    providerLock: {
      codeHash: providerLock.codeHash,
      hashType: providerLock.hashType,
      args: providerLock.args,
    },
    tokenType: tokenType
      ? {
          codeHash: tokenType.codeHash,
          hashType: tokenType.hashType,
          args: tokenType.args,
        }
      : null,
    amount: config.offer.amount.toString(),
    periodBlocks: config.offer.periodBlocks.toString(),
    graceBlocks: config.graceBlocks.toString(),
    vaultCodeHash: config.offer.vaultCodeHash,
    vaultHashType: config.offer.vaultHashType,
    vaultCodeCellDep: {
      outPoint: {
        txHash: dep.outPoint.txHash,
        index: Number(dep.outPoint.index),
      },
      depType: dep.depType,
    },
  };
}

function applySecurityAndCorsHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  config: ValidatedDemoApiConfig,
): void {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Vary", "Origin");

  const reqOrigin = req.headers["origin"];
  if (typeof reqOrigin === "string" && config.corsOrigins.has(reqOrigin)) {
    res.setHeader("Access-Control-Allow-Origin", reqOrigin);
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "X-Autopay-Auth, Authorization, Content-Type",
    );
  }
}

function sendJson(
  req: IncomingMessage,
  res: ServerResponse,
  config: ValidatedDemoApiConfig,
  statusCode: number,
  body: Record<string, unknown>,
): void {
  applySecurityAndCorsHeaders(req, res, config);
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(body));
}

function enforceBodyLimit(
  req: IncomingMessage,
  maxBodyBytes: number,
  bodyTimeoutMs = 10_000,
): Promise<"ok" | "too_large" | "timeout"> {
  const contentLengthHeader = req.headers["content-length"];
  if (typeof contentLengthHeader === "string") {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBodyBytes) {
      return Promise.resolve("too_large");
    }
  }

  return new Promise((resolve) => {
    let total = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onError);
    };

    const finish = (outcome: "ok" | "too_large" | "timeout") => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };

    const onData = (chunk: Buffer | string) => {
      total += typeof chunk === "string" ? Buffer.byteLength(chunk, "utf8") : chunk.length;
      if (total > maxBodyBytes) {
        finish("too_large");
      }
    };
    const onEnd = () => finish("ok");
    const onError = () => finish("too_large");

    const timer = setTimeout(() => finish("timeout"), bodyTimeoutMs);
    timer.unref?.();

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });
}

function singleHeaderValue(raw: string | string[] | undefined): string | undefined {
  if (raw === undefined) return undefined;
  return Array.isArray(raw) ? raw.join(",") : raw;
}

/**
 * Create an HTTP server implementing the CKB Autopay Vault HTTP 402 Access Gateway
 * (System Design §5.3). Exported as a factory so callers & tests can bind ephemeral ports.
 */
export function createDemoApiServer(deps: DemoApiServerDeps): http.Server {
  const now = deps.now ?? (() => Date.now());
  const nonceStore =
    deps.nonceStore ??
    new NonceStore({
      maxActiveNonces: deps.config.maxActiveNonces,
      ttlMs: deps.config.nonceTtlMs,
      now,
    });
  const paymentVerifier =
    deps.paymentVerifier ?? new PaymentVerifier(deps.client, deps.config);
  const serializedOffer = serializeOffer(deps.config);
  const premiumResource = deps.premiumResource ?? {
    message: "Premium payload unlocked by CKB Autopay Vault",
  };

  function respond402Or429(req: IncomingMessage, res: ServerResponse): void {
    const challenge = nonceStore.issue();
    if (!challenge) {
      sendJson(req, res, deps.config, 429, {
        error: "too_many_requests",
        message: "Nonce store capacity reached; retry shortly",
      });
      return;
    }
    sendJson(req, res, deps.config, 402, {
      error: "payment_required",
      origin: deps.config.origin,
      offer: serializedOffer,
      challenge: {
        nonce: challenge.nonce,
        expiresAt: challenge.expiresAt,
      },
    });
  }

  function respond200(
    req: IncomingMessage,
    res: ServerResponse,
    ownerLockHash: Hex,
    payment: VerifiedPayment,
    sessionToken: string,
  ): void {
    sendJson(req, res, deps.config, 200, {
      status: "ok",
      resource: premiumResource,
      access: {
        ownerLockHash,
        lastPaymentTxHash: payment.txHash,
        lastPaymentBlock: payment.blockNumber.toString(),
        expiresAtBlock: payment.expiresAtBlock.toString(),
      },
      sessionToken,
    });
  }

  const server = http.createServer({ maxHeaderSize: 8_192 }, (req, res) => {
    void (async () => {
      try {
        const method = (req.method ?? "GET").toUpperCase();

        // D1: Safely parse malformed request targets -> 400 (never 500)
        let pathname: string;
        try {
          pathname = new URL(req.url ?? "/", "http://localhost").pathname;
        } catch {
          sendJson(req, res, deps.config, 400, {
            error: "bad_request",
            message: "Malformed request URL",
          });
          return;
        }

        // Enforce auth header size limit (<= 4 KB)
        const authHeader = singleHeaderValue(req.headers["authorization"]);
        const autopayAuthHeader = singleHeaderValue(req.headers["x-autopay-auth"]);
        if (
          (authHeader !== undefined &&
            Buffer.byteLength(authHeader, "utf8") > deps.config.maxHeaderBytes) ||
          (autopayAuthHeader !== undefined &&
            Buffer.byteLength(autopayAuthHeader, "utf8") > deps.config.maxHeaderBytes)
        ) {
          sendJson(req, res, deps.config, 431, {
            error: "header_too_large",
            message: `Authentication header exceeds ${deps.config.maxHeaderBytes} bytes`,
          });
          return;
        }

        // D2: Enforce request body size limit (<= 4 KB) & close/destroy oversized or stalled streams
        const bodyStatus = await enforceBodyLimit(req, deps.config.maxBodyBytes);
        if (bodyStatus !== "ok") {
          applySecurityAndCorsHeaders(req, res, deps.config);
          res.statusCode = bodyStatus === "timeout" ? 408 : 413;
          res.setHeader("Content-Type", "application/json");
          res.setHeader("Connection", "close");
          res.end(
            JSON.stringify(
              bodyStatus === "timeout"
                ? { error: "request_timeout", message: "Request body timed out" }
                : {
                    error: "payload_too_large",
                    message: `Request body exceeds ${deps.config.maxBodyBytes} bytes`,
                  },
            ),
            () => {
              req.destroy();
            },
          );
          return;
        }

        if (pathname !== "/premium" && pathname !== "/health") {
          sendJson(req, res, deps.config, 404, {
            error: "not_found",
            message: `Route ${method} ${pathname} not found`,
          });
          return;
        }

        if (method === "OPTIONS") {
          applySecurityAndCorsHeaders(req, res, deps.config);
          res.statusCode = 204;
          res.end();
          return;
        }

        // D5: 405 Method Not Allowed for non-GET/OPTIONS on known endpoints
        if (method !== "GET") {
          res.setHeader("Allow", "GET, OPTIONS");
          sendJson(req, res, deps.config, 405, {
            error: "method_not_allowed",
            message: `Method ${method} not allowed on ${pathname}`,
          });
          return;
        }

        if (pathname === "/health") {
          sendJson(req, res, deps.config, 200, {
            status: "ok",
            offerId: deps.config.offer.offerId,
          });
          return;
        }

        // Path A: Bearer HMAC session token (still ALWAYS re-checks on-chain payment window!)
        if (authHeader !== undefined) {
          const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
          if (!match || !match[1]) {
            sendJson(req, res, deps.config, 401, {
              error: "unauthorized",
              reason: "MALFORMED_BEARER_HEADER",
            });
            return;
          }
          const token = match[1].trim();
          const verified = verifySessionToken(
            deps.config.hmacSecret,
            deps.config.offer.offerId,
            token,
            Math.floor(now() / 1000),
          );
          if (!verified.ok) {
            sendJson(req, res, deps.config, 401, {
              error: "unauthorized",
              reason: verified.reason,
            });
            return;
          }

          const payment = await paymentVerifier.verifyPayment(verified.payload.ownerLockHash);
          if (!payment) {
            respond402Or429(req, res);
            return;
          }

          respond200(req, res, verified.payload.ownerLockHash, payment, token);
          return;
        }

        // Path B: One-time signature authentication via X-Autopay-Auth
        if (autopayAuthHeader !== undefined) {
          const authRes = await verifyAutopayAuthHeader(
            {
              client: deps.client,
              config: deps.config,
              nonceStore,
            },
            autopayAuthHeader,
          );
          if (!authRes.ok) {
            sendJson(req, res, deps.config, 401, {
              error: "unauthorized",
              reason: authRes.reason,
            });
            return;
          }

          const payment = await paymentVerifier.verifyPayment(authRes.ownerLockHash);
          if (!payment) {
            respond402Or429(req, res);
            return;
          }

          const sessionToken = issueSessionToken(deps.config.hmacSecret, {
            ownerLockHash: authRes.ownerLockHash,
            offerId: deps.config.offer.offerId,
            ttlSec: deps.config.sessionTtlSec,
            nowSec: Math.floor(now() / 1000),
          });
          respond200(req, res, authRes.ownerLockHash, payment, sessionToken);
          return;
        }

        // Path C: Unauthenticated request -> 402 challenge (or 429 if nonce store full)
        respond402Or429(req, res);
      } catch {
        // D4: Do not leak internal error details or write after headersSent
        if (res.headersSent) return;
        sendJson(req, res, deps.config, 500, {
          error: "internal_error",
          message: "Internal server error",
        });
      }
    })();
  });

  // D2: Tight HTTP timeouts to mitigate slowloris / stalled chunked requests
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;

  return server;
}
