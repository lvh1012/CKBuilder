import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "node:test";
import { ccc } from "@ckb-ccc/core";
import {
  AutopayValidationError,
  TESTNET_VAULT_DEPLOYMENT,
  buildCanonicalAuthMessage,
  buildVaultLockForOffer,
  encodeAutopayAuthHeader,
  encodePeriodSince,
  encodeVaultConfig,
} from "@autopay/sdk";
import {
  NonceStore,
  PaymentVerifier,
  createDemoApiServer,
  issueSessionToken,
  validateDemoApiConfig,
  verifySessionToken,
} from "../dist/index.js";
import {
  MockCkbChain,
  MockCkbClient,
  SHANNONS,
  TEST_PRIVKEYS,
  makeOffer,
  makeTxHash,
  makeVaultLock,
  makeXudtType,
} from "../../packages/sdk/test/helpers/mock-ckb.mjs";

const VALID_HMAC_SECRET = "a".repeat(64);
const ORIGIN = "https://api.autopay.example";
const ALLOWED_CORS = "https://app.autopay.example";

function keccak256(bytes) {
  return new ccc.HasherKeecak256().update(bytes).digest();
}

function eip191Hash(message) {
  const msgBytes =
    typeof message === "string" ? ccc.bytesFrom(message, "utf8") : ccc.bytesFrom(message);
  const prefix = ccc.bytesFrom(`\x19Ethereum Signed Message:\n${msgBytes.length}`, "utf8");
  const full = new Uint8Array(prefix.length + msgBytes.length);
  full.set(prefix, 0);
  full.set(msgBytes, prefix.length);
  return keccak256(full);
}

/** Real cryptographic EIP-191 personal_sign signer backed by secp256k1 private key. */
class LocalEvmSigner extends ccc.SignerEvm {
  constructor(client, privKeyHex) {
    super(client);
    this.privKey = privKeyHex;
    const ecdh = crypto.createECDH("secp256k1");
    ecdh.setPrivateKey(Buffer.from(privKeyHex.slice(2), "hex"));
    const uncompressed = ecdh.getPublicKey();
    this.evmAddress = "0x" + keccak256(uncompressed.subarray(1)).slice(-40);
  }
  async getEvmAccount() {
    return this.evmAddress;
  }
  async connect() {}
  async isConnected() {
    return true;
  }
  async signMessageRaw(message) {
    const digest = eip191Hash(message);
    const sigBytes = new Uint8Array(ccc.bytesFrom(ccc.signMessageSecp256k1(digest, this.privKey)));
    sigBytes[64] += 27;
    return ccc.hexFrom(sigBytes);
  }
}

async function startServer(deps) {
  const server = createDemoApiServer(deps);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

/** Add a committed CKB or xUDT payment tx + its funding input tx to MockCkbChain. */
function seedPaymentTx(
  chain,
  {
    offer,
    ownerLock,
    blockNumber = 100n,
    vaultLock = undefined,
    providerOutAmount = undefined,
    providerOutData = undefined,
    providerOutType = undefined,
    extraOutputs = [],
    extraOutputsData = [],
    extraInputs = [],
    fundingLock = ownerLock,
    fundingType = undefined,
    fundingCapacity = 1_000n * SHANNONS,
    fundingData = "0x",
    txStatus = "committed",
  },
) {
  const resolvedVaultLock = vaultLock ?? buildVaultLockForOffer(offer, ownerLock.hash());
  const providerLock = ccc.Script.from(offer.providerLock);
  const isXudt = offer.tokenType != null;
  const tokenType = isXudt ? ccc.Script.from(offer.tokenType) : undefined;

  const funding = chain.addTransaction(
    {
      outputs: [
        {
          capacity: fundingCapacity,
          lock: fundingLock,
          ...(fundingType ? { type: fundingType } : {}),
        },
      ],
      outputsData: [fundingData],
    },
    { blockNumber: blockNumber > 1n ? blockNumber - 1n : 1n },
  );

  const outputs = [
    {
      capacity: isXudt ? 214n * SHANNONS : 329n * SHANNONS,
      lock: resolvedVaultLock,
      ...(isXudt ? { type: tokenType } : {}),
    },
  ];
  const outputsData = [
    isXudt ? ccc.hexFrom(ccc.numLeToBytes(offer.amount, 16)) : "0x",
  ];

  const payoutAmt = providerOutAmount !== undefined ? providerOutAmount : offer.amount;
  if (payoutAmt !== null) {
    outputs.push({
      capacity: isXudt ? 146n * SHANNONS : payoutAmt,
      lock: providerLock,
      ...(providerOutType !== undefined
        ? providerOutType
          ? { type: providerOutType }
          : {}
        : isXudt
          ? { type: tokenType }
          : {}),
    });
    outputsData.push(
      providerOutData !== undefined
        ? providerOutData
        : isXudt
          ? ccc.hexFrom(ccc.numLeToBytes(payoutAmt, 16))
          : "0x",
    );
  }

  outputs.push(...extraOutputs);
  outputsData.push(...extraOutputsData);

  return chain.addTransaction(
    {
      inputs: [{ previousOutput: { txHash: funding.txHash, index: 0 } }, ...extraInputs],
      outputs,
      outputsData,
    },
    { blockNumber, status: txStatus },
  );
}

// ============================================================================
// 1. Startup config validation
// ============================================================================
describe("demo-api 1: startup config validation (fail-fast)", () => {
  const client = new MockCkbClient();

  it("rejects missing/short (<32B) HMAC secret, invalid origin, wildcard CORS, and ACP providerLock", async () => {
    const providerLock = await ccc.Script.fromKnownScript(
      client,
      ccc.KnownScript.Secp256k1Blake160,
      "0x" + "22".repeat(20),
    );
    const acpLock = await ccc.Script.fromKnownScript(
      client,
      ccc.KnownScript.AnyoneCanPay,
      "0x" + "22".repeat(20),
    );
    const baseOffer = makeOffer({ providerLock, amount: 61n * SHANNONS, periodBlocks: 100n });
    const baseCfg = {
      origin: ORIGIN,
      corsOrigins: [ALLOWED_CORS],
      hmacSecret: VALID_HMAC_SECRET,
      offer: baseOffer,
      graceBlocks: 20n,
    };

    const ok = await validateDemoApiConfig(client, baseCfg);
    assert.equal(ok.origin, ORIGIN);
    assert.ok(ok.corsOrigins.has(ALLOWED_CORS));

    // Short / empty HMAC secret
    await assert.rejects(
      () => validateDemoApiConfig(client, { ...baseCfg, hmacSecret: "" }),
      (e) => e instanceof AutopayValidationError && e.code === "WEAK_HMAC_SECRET",
    );
    await assert.rejects(
      () => validateDemoApiConfig(client, { ...baseCfg, hmacSecret: "x".repeat(31) }),
      (e) => e instanceof AutopayValidationError && e.code === "WEAK_HMAC_SECRET",
    );

    // Invalid origin (wildcard, trailing slash, non-URL, ftp)
    for (const badOrigin of ["*", `${ORIGIN}/`, `${ORIGIN}/premium`, "not-a-url", "ftp://a.com"]) {
      await assert.rejects(
        () => validateDemoApiConfig(client, { ...baseCfg, origin: badOrigin }),
        AutopayValidationError,
      );
    }

    // Wildcard '*' in corsOrigins
    await assert.rejects(
      () => validateDemoApiConfig(client, { ...baseCfg, corsOrigins: ["*"] }),
      (e) => e instanceof AutopayValidationError && e.code === "WILDCARD_ORIGIN_FORBIDDEN",
    );

    // ACP providerLock rejected
    await assert.rejects(
      () =>
        validateDemoApiConfig(client, {
          ...baseCfg,
          offer: makeOffer({ providerLock: acpLock, amount: 61n * SHANNONS, periodBlocks: 100n }),
        }),
      (e) => e instanceof AutopayValidationError && e.code === "DISALLOWED_PROVIDER_LOCK_ACP",
    );
  });
});

// ============================================================================
// 2. Auth: CkbSecp256k1, EvmPersonal, signType, Nonce race/flood, CORS, Headers, HMAC
// ============================================================================
describe("demo-api 2: HTTP 402 auth, nonces, CORS, limits & HMAC session tokens (Decision 12)", () => {
  it("CkbSecp256k1 & EvmPersonal valid owner (200), non-owner (402), bad identity/sig/signType (401)", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const ownerCkb = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.owner);
    const nonOwnerCkb = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.otherOwner);
    const ownerEvm = new LocalEvmSigner(client, TEST_PRIVKEYS.owner);
    const nonOwnerEvm = new LocalEvmSigner(client, TEST_PRIVKEYS.otherOwner);
    const providerSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);

    const providerLock = (await providerSigner.getRecommendedAddressObj()).script;
    const ownerCkbLock = (await ownerCkb.getRecommendedAddressObj()).script;
    const ownerEvmLock = (await ownerEvm.getRecommendedAddressObj()).script;

    const offer = makeOffer({ providerLock, amount: 61n * SHANNONS, periodBlocks: 10n });
    chain.tipBlockNumber = 105n;
    chain.indexerTipBlockNumber = 105n;
    seedPaymentTx(chain, { offer, ownerLock: ownerCkbLock, blockNumber: 100n });
    seedPaymentTx(chain, { offer, ownerLock: ownerEvmLock, blockNumber: 100n });

    const config = await validateDemoApiConfig(client, {
      origin: ORIGIN,
      corsOrigins: [ALLOWED_CORS],
      hmacSecret: VALID_HMAC_SECRET,
      offer,
      graceBlocks: 5n,
      allowShortPeriodDevnet: true,
    });
    const srv = await startServer({ client, config });

    try {
      const getChallenge = async () => {
        const r = await fetch(`${srv.baseUrl}/premium`);
        assert.equal(r.status, 402);
        assert.equal(r.headers.get("cache-control"), "no-store");
        return r.json();
      };

      // 1. CkbSecp256k1 valid owner -> 200 + sessionToken
      const c1 = await getChallenge();
      const msg1 = buildCanonicalAuthMessage({
        origin: c1.origin,
        offerId: c1.offer.offerId,
        nonce: c1.challenge.nonce,
        expiresAt: c1.challenge.expiresAt,
      });
      const sig1 = await ownerCkb.signMessage(msg1);
      const r1 = await fetch(`${srv.baseUrl}/premium`, {
        headers: {
          "X-Autopay-Auth": encodeAutopayAuthHeader({
            nonce: c1.challenge.nonce,
            signature: sig1.signature,
            identity: sig1.identity,
            signType: sig1.signType,
          }),
        },
      });
      assert.equal(r1.status, 200);
      assert.equal(r1.headers.get("cache-control"), "no-store");
      const b1 = await r1.json();
      assert.equal(b1.access.ownerLockHash, ownerCkbLock.hash());
      assert.ok(typeof b1.sessionToken === "string" && b1.sessionToken.includes("."));

      // 2. CkbSecp256k1 valid sig from non-owner -> 402
      const c2 = await getChallenge();
      const sig2 = await nonOwnerCkb.signMessage(
        buildCanonicalAuthMessage({
          origin: c2.origin,
          offerId: c2.offer.offerId,
          nonce: c2.challenge.nonce,
          expiresAt: c2.challenge.expiresAt,
        }),
      );
      const r2 = await fetch(`${srv.baseUrl}/premium`, {
        headers: {
          "X-Autopay-Auth": encodeAutopayAuthHeader({
            nonce: c2.challenge.nonce,
            signature: sig2.signature,
            identity: sig2.identity,
            signType: sig2.signType,
          }),
        },
      });
      assert.equal(r2.status, 402);

      // 3. CkbSecp256k1 bad identity lengths (32B, 34B, uncompressed 65B 0x04) & bad sig -> 401
      for (const badId of ["0x" + "02".repeat(32), "0x02" + "aa".repeat(33), "0x04" + "aa".repeat(64)]) {
        const ch = await getChallenge();
        const r = await fetch(`${srv.baseUrl}/premium`, {
          headers: {
            "X-Autopay-Auth": encodeAutopayAuthHeader({
              nonce: ch.challenge.nonce,
              signature: "0x" + "11".repeat(65),
              identity: badId,
              signType: ccc.SignerSignType.CkbSecp256k1,
            }),
          },
        });
        assert.equal(r.status, 401);
        assert.equal(r.headers.get("cache-control"), "no-store");
      }

      // Malformed/short/random 65B signature -> 401 (never 500)
      for (const badSig of ["0x1234", "0x" + "zz".repeat(65), "0x" + "ff".repeat(65)]) {
        const ch = await getChallenge();
        const r = await fetch(`${srv.baseUrl}/premium`, {
          headers: {
            "X-Autopay-Auth": encodeAutopayAuthHeader({
              nonce: ch.challenge.nonce,
              signature: badSig,
              identity: sig1.identity,
              signType: ccc.SignerSignType.CkbSecp256k1,
            }),
          },
        });
        assert.equal(r.status, 401);
      }

      // 4. EvmPersonal valid owner -> 200
      const cEvm = await getChallenge();
      const sigEvm = await ownerEvm.signMessage(
        buildCanonicalAuthMessage({
          origin: cEvm.origin,
          offerId: cEvm.offer.offerId,
          nonce: cEvm.challenge.nonce,
          expiresAt: cEvm.challenge.expiresAt,
        }),
      );
      const rEvm = await fetch(`${srv.baseUrl}/premium`, {
        headers: {
          "X-Autopay-Auth": encodeAutopayAuthHeader({
            nonce: cEvm.challenge.nonce,
            signature: sigEvm.signature,
            identity: sigEvm.identity,
            signType: sigEvm.signType,
          }),
        },
      });
      assert.equal(rEvm.status, 200);
      const bEvm = await rEvm.json();
      assert.equal(bEvm.access.ownerLockHash, ownerEvmLock.hash());

      // 5. EvmPersonal non-owner -> 402
      const cEvmNon = await getChallenge();
      const sigEvmNon = await nonOwnerEvm.signMessage(
        buildCanonicalAuthMessage({
          origin: cEvmNon.origin,
          offerId: cEvmNon.offer.offerId,
          nonce: cEvmNon.challenge.nonce,
          expiresAt: cEvmNon.challenge.expiresAt,
        }),
      );
      const rEvmNon = await fetch(`${srv.baseUrl}/premium`, {
        headers: {
          "X-Autopay-Auth": encodeAutopayAuthHeader({
            nonce: cEvmNon.challenge.nonce,
            signature: sigEvmNon.signature,
            identity: sigEvmNon.identity,
            signType: sigEvmNon.signType,
          }),
        },
      });
      assert.equal(rEvmNon.status, 402);

      // 6. EvmPersonal bad identity / malformed signature -> 401
      for (const badEvmId of ["0x" + "aa".repeat(19), "0x" + "aa".repeat(21), "aa".repeat(20)]) {
        const ch = await getChallenge();
        const r = await fetch(`${srv.baseUrl}/premium`, {
          headers: {
            "X-Autopay-Auth": encodeAutopayAuthHeader({
              nonce: ch.challenge.nonce,
              signature: sigEvm.signature,
              identity: badEvmId,
              signType: ccc.SignerSignType.EvmPersonal,
            }),
          },
        });
        assert.equal(r.status, 401);
      }

      // 7. Unsupported signType (BtcEcdsa, JoyId, Unknown, "") -> 401
      for (const badType of ["BtcEcdsa", "JoyId", "Unknown", ""]) {
        const ch = await getChallenge();
        const r = await fetch(`${srv.baseUrl}/premium`, {
          headers: {
            "X-Autopay-Auth": encodeAutopayAuthHeader({
              nonce: ch.challenge.nonce,
              signature: "0x" + "11".repeat(65),
              identity: ownerEvm.evmAddress,
              signType: badType,
            }),
          },
        });
        assert.equal(r.status, 401);
      }
    } finally {
      await srv.close();
    }
  });

  it("nonce security: expired (401), reused (401), 2 concurrent requests (strictly 1x 200 & 1x 401), full store (429 without evicting live nonces)", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const ownerCkb = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.owner);
    const providerSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);
    const ownerLock = (await ownerCkb.getRecommendedAddressObj()).script;
    const providerLock = (await providerSigner.getRecommendedAddressObj()).script;
    const offer = makeOffer({ providerLock, amount: 61n * SHANNONS, periodBlocks: 10n });
    chain.tipBlockNumber = 105n;
    chain.indexerTipBlockNumber = 105n;
    seedPaymentTx(chain, { offer, ownerLock, blockNumber: 100n });

    let fakeNow = 1_700_000_000_000;
    const config = await validateDemoApiConfig(client, {
      origin: ORIGIN,
      corsOrigins: [ALLOWED_CORS],
      hmacSecret: VALID_HMAC_SECRET,
      offer,
      graceBlocks: 5n,
      nonceTtlMs: 5_000,
      maxActiveNonces: 3,
      allowShortPeriodDevnet: true,
    });
    const nonceStore = new NonceStore({
      maxActiveNonces: 3,
      ttlMs: 5_000,
      now: () => fakeNow,
    });
    const srv = await startServer({ client, config, nonceStore, now: () => fakeNow });

    try {
      // Fill nonce store to capacity (3 live nonces)
      const c1 = await (await fetch(`${srv.baseUrl}/premium`)).json();
      const c2 = await (await fetch(`${srv.baseUrl}/premium`)).json();
      const c3 = await (await fetch(`${srv.baseUrl}/premium`)).json();
      assert.equal(nonceStore.size, 3);

      // 4th request hits capacity -> 429 with Cache-Control: no-store
      const r429 = await fetch(`${srv.baseUrl}/premium`);
      assert.equal(r429.status, 429);
      assert.equal(r429.headers.get("cache-control"), "no-store");
      assert.equal(nonceStore.size, 3, "must NOT evict earlier live nonces");

      // Earlier live nonce c1 MUST STILL WORK in a 2-way concurrent race (1x 200, 1x 401)!
      const sig1 = await ownerCkb.signMessage(
        buildCanonicalAuthMessage({
          origin: c1.origin,
          offerId: c1.offer.offerId,
          nonce: c1.challenge.nonce,
          expiresAt: c1.challenge.expiresAt,
        }),
      );
      const auth1 = encodeAutopayAuthHeader({
        nonce: c1.challenge.nonce,
        signature: sig1.signature,
        identity: sig1.identity,
        signType: sig1.signType,
      });

      const [raceA, raceB] = await Promise.all([
        fetch(`${srv.baseUrl}/premium`, { headers: { "X-Autopay-Auth": auth1 } }),
        fetch(`${srv.baseUrl}/premium`, { headers: { "X-Autopay-Auth": auth1 } }),
      ]);
      const statuses = [raceA.status, raceB.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [200, 401], "exactly one concurrent request must succeed");

      // Reusing c1 a third time -> 401
      const rReuse = await fetch(`${srv.baseUrl}/premium`, {
        headers: { "X-Autopay-Auth": auth1 },
      });
      assert.equal(rReuse.status, 401);

      // Advance clock past TTL -> c2 & c3 expire -> 401
      fakeNow += 6_000;
      const sig2 = await ownerCkb.signMessage(
        buildCanonicalAuthMessage({
          origin: c2.origin,
          offerId: c2.offer.offerId,
          nonce: c2.challenge.nonce,
          expiresAt: c2.challenge.expiresAt,
        }),
      );
      const rExp = await fetch(`${srv.baseUrl}/premium`, {
        headers: {
          "X-Autopay-Auth": encodeAutopayAuthHeader({
            nonce: c2.challenge.nonce,
            signature: sig2.signature,
            identity: sig2.identity,
            signType: sig2.signType,
          }),
        },
      });
      assert.equal(rExp.status, 401);

      // Expired c3 is swept on next issue -> 402 succeeds again
      const rFresh = await fetch(`${srv.baseUrl}/premium`);
      assert.equal(rFresh.status, 402);
    } finally {
      await srv.close();
    }
  });

  it("canonical origin binding, spoofed Host/Origin headers, strict CORS preflight, >4KB 431, and HMAC session token checks", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const ownerCkb = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.owner);
    const providerSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);
    const ownerLock = (await ownerCkb.getRecommendedAddressObj()).script;
    const providerLock = (await providerSigner.getRecommendedAddressObj()).script;
    const offer = makeOffer({ providerLock, amount: 61n * SHANNONS, periodBlocks: 10n });
    chain.tipBlockNumber = 105n;
    chain.indexerTipBlockNumber = 105n;
    seedPaymentTx(chain, { offer, ownerLock, blockNumber: 100n });

    let fakeNow = 1_700_000_000_000;
    const config = await validateDemoApiConfig(client, {
      origin: ORIGIN,
      corsOrigins: [ALLOWED_CORS],
      hmacSecret: VALID_HMAC_SECRET,
      offer,
      graceBlocks: 5n,
      sessionTtlSec: 600,
      allowShortPeriodDevnet: true,
    });
    const srv = await startServer({ client, config, now: () => fakeNow });

    try {
      // Strict CORS OPTIONS preflight
      const preOk = await fetch(`${srv.baseUrl}/premium`, {
        method: "OPTIONS",
        headers: { Origin: ALLOWED_CORS },
      });
      assert.equal(preOk.status, 204);
      assert.equal(preOk.headers.get("access-control-allow-origin"), ALLOWED_CORS);
      assert.equal(preOk.headers.get("vary"), "Origin");
      assert.equal(preOk.headers.get("cache-control"), "no-store");

      const preEvil = await fetch(`${srv.baseUrl}/premium`, {
        method: "OPTIONS",
        headers: { Origin: `${ALLOWED_CORS}.evil.com` },
      });
      assert.equal(preEvil.status, 204);
      assert.equal(preEvil.headers.get("access-control-allow-origin"), null);
      assert.equal(preEvil.headers.get("vary"), "Origin");

      // Oversized auth header (> 4 KB) -> 431 with Cache-Control: no-store
      const r431a = await fetch(`${srv.baseUrl}/premium`, {
        headers: { "X-Autopay-Auth": "a".repeat(4_097) },
      });
      assert.equal(r431a.status, 431);
      assert.equal(r431a.headers.get("cache-control"), "no-store");

      const r431b = await fetch(`${srv.baseUrl}/premium`, {
        headers: { Authorization: `Bearer ${"b".repeat(4_097)}` },
      });
      assert.equal(r431b.status, 431);
      assert.equal(r431b.headers.get("cache-control"), "no-store");

      // Wrong origin signed (attempting spoofed Origin/Host headers) -> 401
      const cBad = await (await fetch(`${srv.baseUrl}/premium`)).json();
      const spoofedSig = await ownerCkb.signMessage(
        buildCanonicalAuthMessage({
          origin: "https://evil.spoofed.example",
          offerId: cBad.offer.offerId,
          nonce: cBad.challenge.nonce,
          expiresAt: cBad.challenge.expiresAt,
        }),
      );
      const rSpoof = await fetch(`${srv.baseUrl}/premium`, {
        headers: {
          Origin: "https://evil.spoofed.example",
          Host: "evil.spoofed.example",
          "X-Autopay-Auth": encodeAutopayAuthHeader({
            nonce: cBad.challenge.nonce,
            signature: spoofedSig.signature,
            identity: spoofedSig.identity,
            signType: spoofedSig.signType,
          }),
        },
      });
      assert.equal(rSpoof.status, 401);

      // Valid login -> obtain Bearer token
      const cGood = await (await fetch(`${srv.baseUrl}/premium`)).json();
      const goodSig = await ownerCkb.signMessage(
        buildCanonicalAuthMessage({
          origin: ORIGIN,
          offerId: offer.offerId,
          nonce: cGood.challenge.nonce,
          expiresAt: cGood.challenge.expiresAt,
        }),
      );
      const rGood = await fetch(`${srv.baseUrl}/premium`, {
        headers: {
          Origin: "https://evil.ignored.example",
          "X-Autopay-Auth": encodeAutopayAuthHeader({
            nonce: cGood.challenge.nonce,
            signature: goodSig.signature,
            identity: goodSig.identity,
            signType: goodSig.signType,
          }),
        },
      });
      assert.equal(rGood.status, 200);
      const { sessionToken } = await rGood.json();

      // Valid Bearer token -> 200
      const rBearerOk = await fetch(`${srv.baseUrl}/premium`, {
        headers: { Authorization: `Bearer ${sessionToken}` },
      });
      assert.equal(rBearerOk.status, 200);

      // Forged signature -> 401
      const [pB64, sB64] = sessionToken.split(".");
      const forgedSig = (sB64[0] === "A" ? "B" : "A") + sB64.slice(1);
      assert.equal(
        (await fetch(`${srv.baseUrl}/premium`, {
          headers: { Authorization: `Bearer ${pB64}.${forgedSig}` },
        })).status,
        401,
      );

      // Wrong-length signature (timingSafeEqual length guard!) -> 401 (never 500)
      for (const shortOrLong of ["abc", "a".repeat(100)]) {
        const resLen = await fetch(`${srv.baseUrl}/premium`, {
          headers: { Authorization: `Bearer ${pB64}.${shortOrLong}` },
        });
        assert.equal(resLen.status, 401);
      }

      // Wrong offerId -> 401
      const wrongOfferTok = issueSessionToken(VALID_HMAC_SECRET, {
        ownerLockHash: ownerLock.hash(),
        offerId: "other-offer-id",
        nowSec: Math.floor(fakeNow / 1000),
      });
      assert.equal(
        (await fetch(`${srv.baseUrl}/premium`, {
          headers: { Authorization: `Bearer ${wrongOfferTok}` },
        })).status,
        401,
      );

      // Expired session token -> 401
      const expCheck = verifySessionToken(
        VALID_HMAC_SECRET,
        offer.offerId,
        sessionToken,
        Math.floor(fakeNow / 1000) + 601,
      );
      assert.equal(expCheck.ok, false);
      assert.equal(expCheck.reason, "TOKEN_EXPIRED");

      // Valid Bearer token STILL re-runs on-chain check: expire chain window -> 402!
      chain.tipBlockNumber = 115n; // Bp(100) + N(10) + G(5) = 115 => expired!
      chain.indexerTipBlockNumber = 115n;
      const rBearerExpiredChain = await fetch(`${srv.baseUrl}/premium`, {
        headers: { Authorization: `Bearer ${sessionToken}` },
      });
      assert.equal(rBearerExpiredChain.status, 402);
    } finally {
      await srv.close();
    }
  });
});

// ============================================================================
// 3. On-chain PaymentVerifier (Decision 9)
// ============================================================================
describe("demo-api 3: PaymentVerifier invariants (Decision 9)", () => {
  it("rejects lower amount, missing payment, non-empty CKB data, hostile payout type, and recycled provider input", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const owner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.owner);
    const provider = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);
    const ownerLock = (await owner.getRecommendedAddressObj()).script;
    const providerLock = (await provider.getRecommendedAddressObj()).script;
    const offer = makeOffer({ providerLock, amount: 100n * SHANNONS, periodBlocks: 10n });

    chain.tipBlockNumber = 105n;
    chain.indexerTipBlockNumber = 105n;

    const config = await validateDemoApiConfig(client, {
      origin: ORIGIN,
      corsOrigins: [ALLOWED_CORS],
      hmacSecret: VALID_HMAC_SECRET,
      offer,
      graceBlocks: 5n,
      allowShortPeriodDevnet: true,
    });
    const verifier = new PaymentVerifier(client, config);
    const dummyType = await makeXudtType(client, 0xcc);

    // 1. Vault with lower amount (61 CKB instead of 100 CKB)
    seedPaymentTx(chain, {
      offer,
      ownerLock,
      vaultLock: makeVaultLock({ providerLock, ownerLock, amount: 61n * SHANNONS, periodBlocks: 10n }),
      blockNumber: 100n,
    });
    assert.equal(await verifier.verifyPayment(ownerLock.hash()), null);

    // 2. Create tx WITHOUT first-period payment
    seedPaymentTx(chain, { offer, ownerLock, providerOutAmount: null, blockNumber: 101n });
    assert.equal(await verifier.verifyPayment(ownerLock.hash()), null);

    // 3. Create tx with non-empty CKB payout data (0x01)
    seedPaymentTx(chain, { offer, ownerLock, providerOutData: "0x01", blockNumber: 102n });
    assert.equal(await verifier.verifyPayment(ownerLock.hash()), null);

    // 4. Create tx with hostile payout type script in CKB mode
    seedPaymentTx(chain, { offer, ownerLock, providerOutType: dummyType, blockNumber: 103n });
    assert.equal(await verifier.verifyPayment(ownerLock.hash()), null);

    // 5. Create tx recycling provider's own input (providerIn = 100 CKB, providerOut = 100 CKB -> net 0 < 100 CKB)
    const recycledProvTx = chain.addTransaction(
      { outputs: [{ capacity: 100n * SHANNONS, lock: providerLock }], outputsData: ["0x"] },
      { blockNumber: 90n },
    );
    seedPaymentTx(chain, {
      offer,
      ownerLock,
      extraInputs: [{ previousOutput: { txHash: recycledProvTx.txHash, index: 0 } }],
      blockNumber: 104n,
    });
    assert.equal(await verifier.verifyPayment(ownerLock.hash()), null);
  });

  it("blocks Sybil cancel(vault_A) + create(vault_B) single-payment tx for BOTH owner A and owner B", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const ownerA = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.owner);
    const ownerB = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.otherOwner);
    const provider = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);
    const lockA = (await ownerA.getRecommendedAddressObj()).script;
    const lockB = (await ownerB.getRecommendedAddressObj()).script;
    const providerLock = (await provider.getRecommendedAddressObj()).script;
    const offer = makeOffer({ providerLock, amount: 100n * SHANNONS, periodBlocks: 10n });

    const vaultLockA = buildVaultLockForOffer(offer, lockA.hash());
    const vaultLockB = buildVaultLockForOffer(offer, lockB.hash());

    // Earlier tx holding vault_A (no provider payout)
    const prevA = chain.addTransaction(
      { outputs: [{ capacity: 329n * SHANNONS, lock: vaultLockA }], outputsData: ["0x"] },
      { blockNumber: 95n },
    );
    // Sybil tx: spends vault_A (cancel) and creates vault_B + pays provider once!
    chain.addTransaction(
      {
        inputs: [{ previousOutput: { txHash: prevA.txHash, index: 0 } }],
        outputs: [
          { capacity: 229n * SHANNONS, lock: vaultLockB },
          { capacity: 100n * SHANNONS, lock: providerLock },
        ],
        outputsData: ["0x", "0x"],
      },
      { blockNumber: 100n },
    );

    chain.tipBlockNumber = 105n;
    chain.indexerTipBlockNumber = 105n;

    const config = await validateDemoApiConfig(client, {
      origin: ORIGIN,
      corsOrigins: [ALLOWED_CORS],
      hmacSecret: VALID_HMAC_SECRET,
      offer,
      graceBlocks: 5n,
      allowShortPeriodDevnet: true,
    });
    const verifier = new PaymentVerifier(client, config);

    // Rejected for BOTH A (0 vault_A outputs) AND B (vault input belongs to A, not B)!
    assert.equal(await verifier.verifyPayment(lockA.hash()), null);
    assert.equal(await verifier.verifyPayment(lockB.hash()), null);
  });

  it("xUDT mode: accepts clean 16B T payout, rejects 17B/15B/wrong token, and nets 17B provider T input", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const owner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.owner);
    const provider = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);
    const ownerLock = (await owner.getRecommendedAddressObj()).script;
    const providerLock = (await provider.getRecommendedAddressObj()).script;

    const tokenT = await makeXudtType(client, 0x11);
    const tokenT36 = ccc.Script.from({
      codeHash: tokenT.codeHash,
      hashType: tokenT.hashType,
      args: `${tokenT.args}dead`,
    });
    const amount = 20_000_000_000_000_000_000n;
    const offer = makeOffer({ providerLock, tokenType: tokenT, amount, periodBlocks: 10n });
    chain.tipBlockNumber = 105n;
    chain.indexerTipBlockNumber = 105n;

    const config = await validateDemoApiConfig(client, {
      origin: ORIGIN,
      corsOrigins: [ALLOWED_CORS],
      hmacSecret: VALID_HMAC_SECRET,
      offer,
      graceBlocks: 5n,
      allowShortPeriodDevnet: true,
    });
    const verifier = new PaymentVerifier(client, config);

    // 1. 17B payout -> rejected
    seedPaymentTx(chain, {
      offer,
      ownerLock,
      providerOutData: ccc.hexFrom(ccc.numLeToBytes(amount, 16)) + "01",
      blockNumber: 100n,
    });
    // 2. 15B payout -> rejected
    seedPaymentTx(chain, {
      offer,
      ownerLock,
      providerOutData: ccc.hexFrom(ccc.numLeToBytes(amount, 16)).slice(0, 32),
      blockNumber: 101n,
    });
    // 3. Wrong token T36 payout -> rejected
    seedPaymentTx(chain, {
      offer,
      ownerLock,
      providerOutType: tokenT36,
      blockNumber: 102n,
    });
    // 4. Recycled 17B provider T input (providerIn = amount, providerOut = amount -> net 0 < amount) -> rejected
    const prov17b = chain.addTransaction(
      {
        outputs: [{ capacity: 150n * SHANNONS, lock: providerLock, type: tokenT }],
        outputsData: [ccc.hexFrom(ccc.numLeToBytes(amount, 16)) + "ff"],
      },
      { blockNumber: 90n },
    );
    seedPaymentTx(chain, {
      offer,
      ownerLock,
      extraInputs: [{ previousOutput: { txHash: prov17b.txHash, index: 0 } }],
      blockNumber: 103n,
    });
    assert.equal(await verifier.verifyPayment(ownerLock.hash()), null);

    // 5. Genuine clean 16B net +amount merge on top of 17B provider input -> accepted!
    const valid = seedPaymentTx(chain, {
      offer,
      ownerLock,
      providerOutAmount: 2n * amount,
      extraInputs: [{ previousOutput: { txHash: prov17b.txHash, index: 0 } }],
      blockNumber: 104n,
    });
    const res = await verifier.verifyPayment(ownerLock.hash());
    assert.ok(res);
    assert.equal(res.txHash, valid.txHash);
    assert.equal(res.blockNumber, 104n);
  });

  it("handles topUp (does not extend), cancel, fresh-devnet tip < N+G, exact N+G boundary, indexer lag, shallow reorg, early-stop & caps", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const owner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.owner);
    const provider = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);
    const ownerLock = (await owner.getRecommendedAddressObj()).script;
    const providerLock = (await provider.getRecommendedAddressObj()).script;
    const offer = makeOffer({ providerLock, amount: 100n * SHANNONS, periodBlocks: 10n });
    const vaultLock = buildVaultLockForOffer(offer, ownerLock.hash());

    const config = await validateDemoApiConfig(client, {
      origin: ORIGIN,
      corsOrigins: [ALLOWED_CORS],
      hmacSecret: VALID_HMAC_SECRET,
      offer,
      graceBlocks: 5n, // N + G = 15
      allowShortPeriodDevnet: true,
    });
    const verifier = new PaymentVerifier(client, config);

    // Fresh devnet: tip = 4 < N + G (15), payment at block 2 -> clamped minValidBlock = 0n (no underflow!)
    const payTx = seedPaymentTx(chain, { offer, ownerLock, blockNumber: 2n });
    chain.tipBlockNumber = 4n;
    chain.indexerTipBlockNumber = 4n;
    let res = await verifier.verifyPayment(ownerLock.hash());
    assert.ok(res);
    assert.equal(res.blockNumber, 2n);
    assert.equal(res.expiresAtBlock, 17n); // 2 + 10 + 5

    // topUp at block 8 (has vault input & output, NO provider payout) -> does NOT extend expiresAtBlock!
    chain.addTransaction(
      {
        inputs: [{ previousOutput: { txHash: payTx.txHash, index: 0 } }],
        outputs: [{ capacity: 529n * SHANNONS, lock: vaultLock }],
        outputsData: ["0x"],
      },
      { blockNumber: 8n },
    );
    // cancel at block 10 (no vault output) -> access STILL valid until Bp + N + G - 1 = 16!
    chain.tipBlockNumber = 16n;
    chain.indexerTipBlockNumber = 16n;
    res = await verifier.verifyPayment(ownerLock.hash());
    assert.ok(res);
    assert.equal(res.txHash, payTx.txHash);
    assert.equal(res.expiresAtBlock, 17n);

    // Exact N + G boundary: tip === 17 (Bp + N + G) -> expired (null)!
    chain.tipBlockNumber = 17n;
    chain.indexerTipBlockNumber = 17n;
    assert.equal(await verifier.verifyPayment(ownerLock.hash()), null);

    // Indexer lag: payment at block 105, nodeTip = 110, indexerTip = 100 -> effectiveTip = 100 < 105 -> null
    const pay2 = seedPaymentTx(chain, { offer, ownerLock, blockNumber: 105n });
    chain.tipBlockNumber = 110n;
    chain.indexerTipBlockNumber = 100n;
    assert.equal(await verifier.verifyPayment(ownerLock.hash()), null);

    // Indexer catches up to 105 -> valid!
    chain.indexerTipBlockNumber = 105n;
    assert.equal((await verifier.verifyPayment(ownerLock.hash()))?.txHash, pay2.txHash);

    // Shallow reorg: getTransactionNoCache returns pending (non-committed) -> null!
    chain.transactions.get(pay2.txHash).status = "pending";
    assert.equal(await verifier.verifyPayment(ownerLock.hash()), null);

    // Early-stop & output-first short-circuit verification:
    // Old payment at block 50 (below minValidBlock = 105 - 15 + 1 = 91) + bad-output tx at block 104
    const oldPay = seedPaymentTx(chain, { offer, ownerLock, blockNumber: 50n });
    const badOutFunding = chain.addTransaction(
      { outputs: [{ capacity: 500n * SHANNONS, lock: ownerLock }], outputsData: ["0x"] },
      { blockNumber: 103n },
    );
    chain.addTransaction(
      {
        inputs: [{ previousOutput: { txHash: badOutFunding.txHash, index: 0 } }],
        outputs: [{ capacity: 329n * SHANNONS, lock: vaultLock }], // 0 providerOut -> short-circuits before inputs!
        outputsData: ["0x"],
      },
      { blockNumber: 104n },
    );
    chain.rpcCalls.length = 0;
    assert.equal(await verifier.verifyPayment(ownerLock.hash()), null);
    const getTxHashes = chain.rpcCalls
      .filter((c) => c.method === "get_transaction")
      .map((c) => c.params[0].toLowerCase());
    assert.ok(!getTxHashes.includes(oldPay.txHash), "desc early-stop must NOT fetch old tx below minValidBlock");
    assert.ok(!getTxHashes.includes(badOutFunding.txHash), "output-first short-circuit must NOT resolve inputs");

    // Caps: maxInputsPerTx, maxTxsPerCheck, maxRpcResolvesPerCheck
    const strictCfg = await validateDemoApiConfig(client, {
      origin: ORIGIN,
      corsOrigins: [ALLOWED_CORS],
      hmacSecret: VALID_HMAC_SECRET,
      offer,
      graceBlocks: 5n,
      maxInputsPerTx: 2,
      maxTxsPerCheck: 2,
      maxRpcResolvesPerCheck: 1,
      allowShortPeriodDevnet: true,
    });
    const strictVerifier = new PaymentVerifier(client, strictCfg);
    // Tx with 3 inputs (> maxInputsPerTx=2) -> skipped
    const extraInA = chain.addTransaction({ outputs: [{ capacity: 100n * SHANNONS, lock: ownerLock }], outputsData: ["0x"] }, { blockNumber: 100n });
    const extraInB = chain.addTransaction({ outputs: [{ capacity: 100n * SHANNONS, lock: ownerLock }], outputsData: ["0x"] }, { blockNumber: 100n });
    seedPaymentTx(chain, {
      offer,
      ownerLock,
      blockNumber: 105n,
      extraInputs: [
        { previousOutput: { txHash: extraInA.txHash, index: 0 } },
        { previousOutput: { txHash: extraInB.txHash, index: 0 } },
      ],
    });
    assert.equal(await strictVerifier.verifyPayment(ownerLock.hash()), null);
  });

  it("enforces maxTxsPerCheck and maxRpcResolvesPerCheck hard caps", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const owner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.owner);
    const provider = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);
    const ownerLock = (await owner.getRecommendedAddressObj()).script;
    const providerLock = (await provider.getRecommendedAddressObj()).script;
    const offer = makeOffer({ providerLock, amount: 100n * SHANNONS, periodBlocks: 10n });
    chain.tipBlockNumber = 110n;
    chain.indexerTipBlockNumber = 110n;

    // Seed valid payment at block 101, buried under 3 distinct non-paying topUp txs at blocks 105, 106, 107
    seedPaymentTx(chain, { offer, ownerLock, blockNumber: 101n });
    for (const blk of [105n, 106n, 107n]) {
      seedPaymentTx(chain, {
        offer,
        ownerLock,
        providerOutAmount: null,
        fundingCapacity: (1_000n + blk) * SHANNONS,
        blockNumber: blk,
      });
    }

    // maxTxsPerCheck = 2 stops before reaching block 101 -> null
    const capTxsCfg = await validateDemoApiConfig(client, {
      origin: ORIGIN,
      corsOrigins: [ALLOWED_CORS],
      hmacSecret: VALID_HMAC_SECRET,
      offer,
      graceBlocks: 10n,
      maxTxsPerCheck: 2,
      allowShortPeriodDevnet: true,
    });
    assert.equal(await new PaymentVerifier(client, capTxsCfg).verifyPayment(ownerLock.hash()), null);

    // maxTxsPerCheck = 10 reaches block 101 -> finds valid payment!
    const okTxsCfg = await validateDemoApiConfig(client, {
      origin: ORIGIN,
      corsOrigins: [ALLOWED_CORS],
      hmacSecret: VALID_HMAC_SECRET,
      offer,
      graceBlocks: 10n,
      maxTxsPerCheck: 10,
      allowShortPeriodDevnet: true,
    });
    assert.ok(await new PaymentVerifier(client, okTxsCfg).verifyPayment(ownerLock.hash()));

    // maxRpcResolvesPerCheck = 1 on a 2-input tx with uncached inputs -> returns null on 2nd input
    const chain2 = new MockCkbChain();
    const client2 = new MockCkbClient(chain2);
    chain2.tipBlockNumber = 110n;
    chain2.indexerTipBlockNumber = 110n;
    const extraFunding = chain2.addTransaction(
      { outputs: [{ capacity: 100n * SHANNONS, lock: ownerLock }], outputsData: ["0x"] },
      { blockNumber: 99n },
    );
    seedPaymentTx(chain2, {
      offer,
      ownerLock,
      blockNumber: 105n,
      extraInputs: [{ previousOutput: { txHash: extraFunding.txHash, index: 0 } }],
    });
    const capRpcCfg = await validateDemoApiConfig(client2, {
      origin: ORIGIN,
      corsOrigins: [ALLOWED_CORS],
      hmacSecret: VALID_HMAC_SECRET,
      offer,
      graceBlocks: 10n,
      maxRpcResolvesPerCheck: 1,
      allowShortPeriodDevnet: true,
    });
    assert.equal(await new PaymentVerifier(client2, capRpcCfg).verifyPayment(ownerLock.hash()), null);
  });
});

// ============================================================================
// 4. Security hardening regressions (D1, D2, D5, P1)
// ============================================================================
describe("demo-api 4: security hardening regressions (D1, D2, D5, P1)", () => {
  it("D1, D2, D5: malformed URL -> 400, non-GET/OPTIONS on /premium -> 405 with Allow, oversized body -> 413 with Cache-Control: no-store", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const provider = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);
    const providerLock = (await provider.getRecommendedAddressObj()).script;
    const offer = makeOffer({ providerLock, amount: 61n * SHANNONS, periodBlocks: 10n });
    const config = await validateDemoApiConfig(client, {
      origin: ORIGIN,
      corsOrigins: [ALLOWED_CORS],
      hmacSecret: VALID_HMAC_SECRET,
      offer,
      graceBlocks: 5n,
      maxBodyBytes: 128,
      allowShortPeriodDevnet: true,
    });
    const srv = await startServer({ client, config });

    try {
      // D1: malformed request target (e.g. //[::1) -> 400 (NOT 500) with Cache-Control: no-store
      const net = await import("node:net");
      const port = Number(new URL(srv.baseUrl).port);
      const raw400 = await new Promise((resolve, reject) => {
        const sock = net.connect(port, "127.0.0.1", () => {
          sock.write("GET //[::1 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
        });
        let data = "";
        sock.on("data", (c) => (data += c.toString("utf8")));
        sock.on("end", () => resolve(data));
        sock.on("error", reject);
      });
      assert.match(raw400, /^HTTP\/1\.1 400 /);
      assert.match(raw400, /Cache-Control: no-store/i);
      assert.match(raw400, /"bad_request"/);

      // D5: non-GET/OPTIONS method on /premium -> 405 Method Not Allowed with Allow: GET, OPTIONS
      const r405 = await fetch(`${srv.baseUrl}/premium`, { method: "POST", body: "hi" });
      assert.equal(r405.status, 405);
      assert.equal(r405.headers.get("allow"), "GET, OPTIONS");
      assert.equal(r405.headers.get("cache-control"), "no-store");

      // D2: oversized body (> maxBodyBytes=128) -> 413 Payload Too Large with Cache-Control: no-store
      const r413 = await fetch(`${srv.baseUrl}/premium`, {
        method: "POST",
        body: "x".repeat(512),
      });
      assert.equal(r413.status, 413);
      assert.equal(r413.headers.get("cache-control"), "no-store");
    } finally {
      await srv.close();
    }
  });

  it("P1: maxTxsPerCheck bounds scanning even when minConfirmations > 0 and unconfirmed txs sit at tip", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const owner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.owner);
    const provider = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);
    const ownerLock = (await owner.getRecommendedAddressObj()).script;
    const providerLock = (await provider.getRecommendedAddressObj()).script;
    const offer = makeOffer({ providerLock, amount: 100n * SHANNONS, periodBlocks: 10n });

    // Valid confirmed payment at block 100 (confirmations = 110 - 100 = 10 >= 5)
    seedPaymentTx(chain, { offer, ownerLock, blockNumber: 100n });
    // 4 unconfirmed txs sitting at blocks 107..110 (< minConfirmations=5)
    for (const blk of [107n, 108n, 109n, 110n]) {
      seedPaymentTx(chain, {
        offer,
        ownerLock,
        providerOutAmount: null,
        fundingCapacity: (2_000n + blk) * SHANNONS,
        blockNumber: blk,
      });
    }
    chain.tipBlockNumber = 110n;
    chain.indexerTipBlockNumber = 110n;

    // maxTxsPerCheck = 3 MUST count the unconfirmed tip txs and stop before block 100!
    const capCfg = await validateDemoApiConfig(client, {
      origin: ORIGIN,
      corsOrigins: [ALLOWED_CORS],
      hmacSecret: VALID_HMAC_SECRET,
      offer,
      graceBlocks: 10n,
      minConfirmations: 5n,
      maxTxsPerCheck: 3,
      allowShortPeriodDevnet: true,
    });
    assert.equal(await new PaymentVerifier(client, capCfg).verifyPayment(ownerLock.hash()), null);

    // maxTxsPerCheck = 10 scans past the 4 unconfirmed txs and finds block 100!
    const okCfg = await validateDemoApiConfig(client, {
      origin: ORIGIN,
      corsOrigins: [ALLOWED_CORS],
      hmacSecret: VALID_HMAC_SECRET,
      offer,
      graceBlocks: 10n,
      minConfirmations: 5n,
      maxTxsPerCheck: 10,
      allowShortPeriodDevnet: true,
    });
    assert.ok(await new PaymentVerifier(client, okCfg).verifyPayment(ownerLock.hash()));
  });
});
