import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ccc } from "@ckb-ccc/connector-react";
import { VAULT_CKB_RESERVE_SHANNONS, encodePeriodSince, type VaultCellInfo } from "@autopay/sdk";
import { tryDecodePeriod, vaultStatus } from "./format";
import {
  parseOfferChallengeResponse,
  parsePremiumAccessResponse,
  type OfferChallengeResponse,
} from "./offer";

const BASE = 1000n;
const PERIOD = 100n;
const AMOUNT = 61n * 100_000_000n;

// Only the fields vaultStatus reads.
function vault(opts: { capacity?: bigint; udt?: bigint; periodSince?: bigint }): VaultCellInfo {
  const isXudt = opts.udt !== undefined;
  return {
    blockNumber: BASE,
    cell: {
      cellOutput: { capacity: opts.capacity ?? 0n, type: isXudt ? {} : null },
      outputData: isXudt ? ccc.hexFrom(ccc.numLeToBytes(opts.udt!, 16)) : "0x",
    },
    config: { periodSince: opts.periodSince ?? encodePeriodSince(PERIOD), amount: AMOUNT },
  } as unknown as VaultCellInfo;
}

describe("vaultStatus", () => {
  it("is due 3 blocks before the period ends, not earlier", () => {
    const v = vault({ capacity: VAULT_CKB_RESERVE_SHANNONS + AMOUNT });
    assert.equal(vaultStatus(v, BASE + PERIOD - 4n).isDue, false);
    assert.equal(vaultStatus(v, BASE + PERIOD - 3n).isDue, true);
  });

  it("treats an undecodable periodSince as never due", () => {
    const v = vault({ capacity: VAULT_CKB_RESERVE_SHANNONS + AMOUNT, periodSince: 0n });
    assert.equal(tryDecodePeriod(0n), null);
    assert.equal(vaultStatus(v, BASE + 10_000n).isDue, false);
  });

  it("keeps the CKB reserve out of the chargeable balance", () => {
    assert.equal(vaultStatus(vault({ capacity: VAULT_CKB_RESERVE_SHANNONS + AMOUNT - 1n }), BASE).isDepleted, true);
    assert.equal(vaultStatus(vault({ capacity: VAULT_CKB_RESERVE_SHANNONS + AMOUNT }), BASE).isDepleted, false);
  });

  it("reads the xUDT balance as a little-endian u128 from cell data", () => {
    const short = vaultStatus(vault({ udt: AMOUNT - 1n }), BASE);
    assert.equal(short.isCkb, false);
    assert.equal(short.balance, AMOUNT - 1n);
    assert.equal(short.isDepleted, true);
    assert.equal(vaultStatus(vault({ udt: AMOUNT }), BASE).isDepleted, false);
  });
});

const API = "http://localhost:4020";
const HASH = `0x${"11".repeat(32)}`;

function challenge(): OfferChallengeResponse {
  return {
    origin: API,
    offer: {
      offerId: "offer-1",
      providerLock: { codeHash: HASH, hashType: "type", args: `0x${"22".repeat(20)}` },
      tokenType: null,
      amount: AMOUNT.toString(),
      periodBlocks: PERIOD.toString(),
      graceBlocks: "15",
      vaultCodeHash: HASH,
      vaultHashType: "type",
    },
    challenge: { nonce: "abc", expiresAt: "1700000000" },
  };
}

describe("parseOfferChallengeResponse", () => {
  it("accepts a well-formed challenge bound to the requested origin", () => {
    const parsed = parseOfferChallengeResponse(challenge(), API);
    assert.equal(parsed.origin, API);
    assert.equal(parsed.sdkOffer.periodBlocks, PERIOD);
    assert.equal(parsed.graceBlocks, 15n);
  });

  it("rejects a challenge bound to a different origin (cross-origin relay)", () => {
    const c = { ...challenge(), origin: "https://evil.example" };
    assert.throws(() => parseOfferChallengeResponse(c, API), /Origin mismatch/);
  });

  it("rejects CR/LF smuggled into origin or nonce, which URL parsing would silently strip", () => {
    const origin = { ...challenge(), origin: `${API}\r\nX-Injected: 1` };
    assert.throws(() => parseOfferChallengeResponse(origin, API), /Invalid origin/);
    const nonce = { ...challenge(), challenge: { nonce: "a\nb", expiresAt: "1" } };
    assert.throws(() => parseOfferChallengeResponse(nonce, API), /Malformed challenge/);
  });

  it("rejects negative graceBlocks", () => {
    const c = challenge();
    c.offer.graceBlocks = "-1";
    assert.throws(() => parseOfferChallengeResponse(c, API), /negative graceBlocks/);
  });
});

describe("parsePremiumAccessResponse", () => {
  const ok = {
    status: "ok",
    resource: { hello: "world" },
    access: {
      ownerLockHash: HASH,
      lastPaymentTxHash: HASH,
      lastPaymentBlock: "10",
      expiresAtBlock: "120",
    },
    sessionToken: "token",
  };

  it("accepts a well-formed body", () => {
    assert.equal(parsePremiumAccessResponse(ok).access.expiresAtBlock, "120");
  });

  it("rejects bodies that would crash render code", () => {
    for (const bad of [
      null,
      "text",
      { ...ok, access: undefined },
      { ...ok, access: { ...ok.access, expiresAtBlock: 120 } },
      { ...ok, sessionToken: undefined },
      { ...ok, resource: null },
    ]) {
      assert.throws(() => parsePremiumAccessResponse(bad), /Malformed premium access response/);
    }
  });
});
