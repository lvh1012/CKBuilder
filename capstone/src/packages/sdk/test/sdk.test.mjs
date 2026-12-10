import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ccc } from "@ckb-ccc/core";
import {
  AutopayValidationError,
  MAX_SINCE_VALUE,
  MIN_OFFER_PERIOD_BLOCKS,
  OwnerPreimageNotFoundError,
  RELATIVE_BLOCK_SINCE_FLAG,
  SHANNONS_PER_CKB,
  TESTNET_VAULT_DEPLOYMENT,
  TransactionRejectedError,
  VAULT_CKB_RESERVE_SHANNONS,
  buildCanonicalAuthMessage,
  buildVaultLockForOffer,
  cancel,
  close,
  collect,
  computePayableCharges,
  createDevnetClient,
  createVault,
  decodeAutopayAuthHeader,
  decodePeriodSince,
  decodeVaultConfig,
  encodeAutopayAuthHeader,
  encodePeriodSince,
  findPlainCkbCellsAtLock,
  getCellsRaw,
  getIndexerTip,
  listVaultsByOwner,
  listVaultsByProvider,
  loadDeploymentScript,
  minCkbAmountForProvider,
  parseDeploymentScript,
  partialWithdraw,
  resolveOwnerLockForSigner,
  resolveOwnerLockPreimage,
  topUp,
  validateOffer,
  validateOwnerLock,
  validateProviderLock,
  waitForCommitAndIndexer,
} from "../dist/index.js";
import {
  MockCkbChain,
  MockCkbClient,
  MockEvmSigner,
  SHANNONS,
  TEST_PRIVKEYS,
  makeOffer,
  makeTxHash,
  makeVaultLock,
  makeXudtType,
} from "./helpers/mock-ckb.mjs";

const MAX_U64 = (1n << 64n) - 1n;
const MAX_U128 = (1n << 128n) - 1n;
const TWENTY_TOKENS_18D = 20_000_000_000_000_000_000n; // 20 * 10^18 > u64::MAX

function udtAmountFromData(dataHex) {
  const bytes = ccc.bytesFrom(dataHex);
  assert.equal(bytes.length, 16, `expected exact 16-byte xUDT output data, got ${bytes.length}`);
  return ccc.numFromBytes(bytes);
}

// ============================================================================
// 1. Period `since` codec
// ============================================================================
describe("1. Period since codec (encodePeriodSince / decodePeriodSince)", () => {
  it("encodes and decodes valid positive relative block periods", () => {
    const samples = [1n, 5n, 100n, 43_200n, (1n << 40n) + 7n, MAX_SINCE_VALUE];
    for (const blocks of samples) {
      const encoded = encodePeriodSince(blocks);
      assert.equal(encoded, RELATIVE_BLOCK_SINCE_FLAG | blocks);
      assert.equal(encoded >> 56n, 0x80n);
      assert.equal(decodePeriodSince(encoded), blocks);
    }
  });

  it("encodePeriodSince rejects 0, negative, >= 2^56, and non-bigint inputs", () => {
    assert.throws(() => encodePeriodSince(0n), RangeError);
    assert.throws(() => encodePeriodSince(-1n), RangeError);
    assert.throws(() => encodePeriodSince(-100n), RangeError);
    assert.throws(() => encodePeriodSince(1n << 56n), RangeError);
    assert.throws(() => encodePeriodSince(MAX_SINCE_VALUE + 1n), RangeError);
    assert.throws(() => encodePeriodSince(MAX_U64), RangeError);

    assert.throws(() => encodePeriodSince(100), TypeError);
    assert.throws(() => encodePeriodSince("100"), TypeError);
    assert.throws(() => encodePeriodSince(null), TypeError);
    assert.throws(() => encodePeriodSince(undefined), TypeError);
  });

  it("decodePeriodSince rejects 0, relative-0, absolute, epoch, timestamp, reserved bits, and out-of-range", () => {
    // 0 and relative block 0
    assert.throws(() => decodePeriodSince(0n), /Invalid periodSince flags/);
    assert.throws(
      () => decodePeriodSince(RELATIVE_BLOCK_SINCE_FLAG),
      /block value must be > 0/,
    );

    // Absolute block (bit 63 = 0)
    assert.throws(() => decodePeriodSince(100n), /Invalid periodSince flags/);
    assert.throws(() => decodePeriodSince(0x0000_0000_0000_0001n), /Invalid periodSince flags/);

    // Epoch metric (bits 62..61 = 01 -> 0x20 absolute, 0xa0 relative)
    assert.throws(() => decodePeriodSince(0x2000_0000_0000_0064n), /Invalid periodSince flags/);
    assert.throws(() => decodePeriodSince(0xa000_0000_0000_0064n), /Invalid periodSince flags/);

    // Timestamp metric (bits 62..61 = 10 -> 0x40 absolute, 0xc0 relative)
    assert.throws(() => decodePeriodSince(0x4000_0000_0000_0064n), /Invalid periodSince flags/);
    assert.throws(() => decodePeriodSince(0xc000_0000_0000_0064n), /Invalid periodSince flags/);

    // Invalid metric bits (bits 62..61 = 11 -> 0xe0 relative)
    assert.throws(() => decodePeriodSince(0xe000_0000_0000_0064n), /Invalid periodSince flags/);

    // Reserved bits 60..56 non-zero (0x81..0x9f)
    for (const badFlag of [0x81n, 0x82n, 0x84n, 0x88n, 0x90n, 0x9fn]) {
      const badSince = (badFlag << 56n) | 100n;
      assert.throws(() => decodePeriodSince(badSince), /Invalid periodSince flags/);
    }

    // Negative / > u64 / non-bigint
    assert.throws(() => decodePeriodSince(-1n), RangeError);
    assert.throws(() => decodePeriodSince(MAX_U64 + 1n), RangeError);
    assert.throws(() => decodePeriodSince(100), TypeError);
    assert.throws(() => decodePeriodSince("0x8000000000000064"), TypeError);
  });
});

// ============================================================================
// 2. owner_lock & provider_lock allowlist (Decision 5)
// ============================================================================
describe("2. owner_lock & provider_lock allowlist (Decision 5)", () => {
  const client = new MockCkbClient();

  it("validateOwnerLock accepts Secp256k1Blake160 (20B) and OmniLock 0x12 flag 0x00 (22B)", async () => {
    const secp = await ccc.Script.fromKnownScript(
      client,
      ccc.KnownScript.Secp256k1Blake160,
      "0x" + "aa".repeat(20),
    );
    const validatedSecp = await validateOwnerLock(client, secp);
    assert.ok(validatedSecp.eq(secp));

    const omni = await ccc.Script.fromKnownScript(
      client,
      ccc.KnownScript.OmniLock,
      "0x12" + "bb".repeat(20) + "00",
    );
    const validatedOmni = await validateOwnerLock(client, omni);
    assert.ok(validatedOmni.eq(omni));
  });

  it("validateOwnerLock rejects Secp256k1Blake160 with 19B, 21B, 0B args or wrong hashType", async () => {
    for (const len of [0, 19, 21, 32]) {
      const badSecp = await ccc.Script.fromKnownScript(
        client,
        ccc.KnownScript.Secp256k1Blake160,
        "0x" + "aa".repeat(len),
      );
      await assert.rejects(
        () => validateOwnerLock(client, badSecp),
        (err) => err instanceof AutopayValidationError && err.code === "INVALID_OWNER_LOCK_ARGS",
      );
    }

    const secpInfo = await client.getKnownScript(ccc.KnownScript.Secp256k1Blake160);
    const wrongHashType = ccc.Script.from({
      codeHash: secpInfo.codeHash,
      hashType: "data2",
      args: "0x" + "aa".repeat(20),
    });
    await assert.rejects(
      () => validateOwnerLock(client, wrongHashType),
      (err) => err instanceof AutopayValidationError && err.code === "DISALLOWED_OWNER_LOCK",
    );
  });

  it("validateOwnerLock rejects AnyoneCanPay (RFC 0026)", async () => {
    for (const args of ["0x" + "11".repeat(20), "0x" + "11".repeat(21), "0x" + "11".repeat(22)]) {
      const acp = await ccc.Script.fromKnownScript(client, ccc.KnownScript.AnyoneCanPay, args);
      await assert.rejects(
        () => validateOwnerLock(client, acp),
        (err) => err instanceof AutopayValidationError && err.code === "DISALLOWED_OWNER_LOCK",
      );
    }
  });

  it("validateOwnerLock rejects OmniLock with any non-zero flags (0x01 Admin, 0x02 ACP, 0x04 TimeLock, 0x08 Supply, combos)", async () => {
    for (const flags of [0x01, 0x02, 0x04, 0x08, 0x03, 0x05, 0x0a, 0x0f, 0x10, 0xff]) {
      const flagHex = flags.toString(16).padStart(2, "0");
      const omni = await ccc.Script.fromKnownScript(
        client,
        ccc.KnownScript.OmniLock,
        `0x12${"cc".repeat(20)}${flagHex}`,
      );
      await assert.rejects(
        () => validateOwnerLock(client, omni),
        (err) => err instanceof AutopayValidationError && err.code === "DISALLOWED_OMNILOCK_FLAGS",
        `expected OmniLock flags=0x${flagHex} to be rejected`,
      );
    }
  });

  it("validateOwnerLock rejects OmniLock with disallowed auth flags (0xFC, 0x01, 0x00, 0x06) and wrong args lengths (21B, 23B)", async () => {
    for (const auth of [0xfc, 0x01, 0x00, 0x06, 0x11, 0xff]) {
      const authHex = auth.toString(16).padStart(2, "0");
      const omni = await ccc.Script.fromKnownScript(
        client,
        ccc.KnownScript.OmniLock,
        `0x${authHex}${"dd".repeat(20)}00`,
      );
      await assert.rejects(
        () => validateOwnerLock(client, omni),
        (err) => err instanceof AutopayValidationError && err.code === "UNSUPPORTED_OMNILOCK_AUTH",
        `expected OmniLock auth=0x${authHex} to be rejected`,
      );
    }

    for (const args of [
      "0x12" + "dd".repeat(19) + "00", // 21B
      "0x12" + "dd".repeat(20) + "0000", // 23B
      "0x12" + "dd".repeat(19), // 20B
    ]) {
      const omni = await ccc.Script.fromKnownScript(client, ccc.KnownScript.OmniLock, args);
      await assert.rejects(
        () => validateOwnerLock(client, omni),
        (err) => err instanceof AutopayValidationError && err.code === "INVALID_OWNER_LOCK_ARGS",
      );
    }
  });

  it("validateOwnerLock rejects PWLock and arbitrary unknown codeHash", async () => {
    const pw = await ccc.Script.fromKnownScript(
      client,
      ccc.KnownScript.PWLock,
      "0x" + "ee".repeat(20),
    );
    await assert.rejects(
      () => validateOwnerLock(client, pw),
      (err) => err instanceof AutopayValidationError && err.code === "DISALLOWED_OWNER_LOCK",
    );

    const unknown = ccc.Script.from({
      codeHash: "0x" + "99".repeat(32),
      hashType: "type",
      args: "0x" + "11".repeat(20),
    });
    await assert.rejects(
      () => validateOwnerLock(client, unknown),
      (err) => err instanceof AutopayValidationError && err.code === "DISALLOWED_OWNER_LOCK",
    );
  });

  it("validateProviderLock accepts Secp256k1 / OmniLock 0x12 flag 0x00 and rejects ACP & OmniLock ACP/Admin/0xFC", async () => {
    const secp = await ccc.Script.fromKnownScript(
      client,
      ccc.KnownScript.Secp256k1Blake160,
      "0x" + "12".repeat(20),
    );
    assert.ok((await validateProviderLock(client, secp)).eq(secp));

    const omniClean = await ccc.Script.fromKnownScript(
      client,
      ccc.KnownScript.OmniLock,
      "0x12" + "34".repeat(20) + "00",
    );
    assert.ok((await validateProviderLock(client, omniClean)).eq(omniClean));

    const acp = await ccc.Script.fromKnownScript(
      client,
      ccc.KnownScript.AnyoneCanPay,
      "0x" + "12".repeat(20),
    );
    await assert.rejects(
      () => validateProviderLock(client, acp),
      (err) => err instanceof AutopayValidationError && err.code === "DISALLOWED_PROVIDER_LOCK_ACP",
    );

    // OmniLock Admin (0x01), ACP (0x02), Admin+ACP (0x03)
    for (const flags of [0x01, 0x02, 0x03, 0x05, 0x06]) {
      const flagHex = flags.toString(16).padStart(2, "0");
      const omniBadFlags = await ccc.Script.fromKnownScript(
        client,
        ccc.KnownScript.OmniLock,
        `0x12${"34".repeat(20)}${flagHex}`,
      );
      await assert.rejects(
        () => validateProviderLock(client, omniBadFlags),
        (err) =>
          err instanceof AutopayValidationError &&
          err.code === "DISALLOWED_PROVIDER_LOCK_OMNI_FLAGS",
      );
    }

    // OmniLock 0xFC delegation
    const omniDeleg = await ccc.Script.fromKnownScript(
      client,
      ccc.KnownScript.OmniLock,
      "0xfc" + "34".repeat(20) + "00",
    );
    await assert.rejects(
      () => validateProviderLock(client, omniDeleg),
      (err) =>
        err instanceof AutopayValidationError &&
        err.code === "DISALLOWED_PROVIDER_LOCK_OMNI_DELEGATION",
    );

    // OmniLock < 22B args
    const omniShort = await ccc.Script.fromKnownScript(
      client,
      ccc.KnownScript.OmniLock,
      "0x12" + "34".repeat(19) + "00",
    );
    await assert.rejects(
      () => validateProviderLock(client, omniShort),
      (err) => err instanceof AutopayValidationError && err.code === "INVALID_PROVIDER_LOCK_ARGS",
    );
  });
});

// ============================================================================
// 3. Offer validation, economics & deployment helpers (Decisions 7, 12)
// ============================================================================
describe("3. Offer validation, economics & deployment helpers (Decisions 7, 12)", () => {
  const client = new MockCkbClient();

  it("minCkbAmountForProvider returns 61 CKB for Secp256k1 and 63 CKB for OmniLock 0x12", async () => {
    const secp = await ccc.Script.fromKnownScript(
      client,
      ccc.KnownScript.Secp256k1Blake160,
      "0x" + "11".repeat(20),
    );
    assert.equal(minCkbAmountForProvider(secp), 61n * SHANNONS_PER_CKB);

    const omni = await ccc.Script.fromKnownScript(
      client,
      ccc.KnownScript.OmniLock,
      "0x12" + "22".repeat(20) + "00",
    );
    assert.equal(minCkbAmountForProvider(omni), 63n * SHANNONS_PER_CKB);
  });

  it("validateOffer enforces dynamic CKB minimum (61 CKB Secp256k1, 63 CKB OmniLock)", async () => {
    const secpProvider = await ccc.Script.fromKnownScript(
      client,
      ccc.KnownScript.Secp256k1Blake160,
      "0x" + "11".repeat(20),
    );
    const omniProvider = await ccc.Script.fromKnownScript(
      client,
      ccc.KnownScript.OmniLock,
      "0x12" + "22".repeat(20) + "00",
    );

    // Exact 61 CKB accepted for Secp256k1
    await validateOffer(client, makeOffer({ providerLock: secpProvider, amount: 61n * SHANNONS }));
    // 60.99999999 CKB rejected
    await assert.rejects(
      () =>
        validateOffer(
          client,
          makeOffer({ providerLock: secpProvider, amount: 61n * SHANNONS - 1n }),
        ),
      (err) => err instanceof AutopayValidationError && err.code === "INVALID_OFFER_AMOUNT",
    );

    // Exact 63 CKB accepted for OmniLock 0x12
    await validateOffer(client, makeOffer({ providerLock: omniProvider, amount: 63n * SHANNONS }));
    // 62.99999999 CKB and 61 CKB rejected for OmniLock 0x12
    for (const tooLow of [63n * SHANNONS - 1n, 61n * SHANNONS]) {
      await assert.rejects(
        () => validateOffer(client, makeOffer({ providerLock: omniProvider, amount: tooLow })),
        (err) => err instanceof AutopayValidationError && err.code === "INVALID_OFFER_AMOUNT",
      );
    }
  });

  it("validateOffer xUDT mode accepts 1n and 20 * 10^18 (> u64::MAX), rejects 0n and > u128::MAX", async () => {
    const providerLock = await ccc.Script.fromKnownScript(
      client,
      ccc.KnownScript.Secp256k1Blake160,
      "0x" + "33".repeat(20),
    );
    const tokenType = await makeXudtType(client, 0xaa);

    await validateOffer(client, makeOffer({ providerLock, tokenType, amount: 1n }));
    await validateOffer(client, makeOffer({ providerLock, tokenType, amount: TWENTY_TOKENS_18D }));
    await validateOffer(client, makeOffer({ providerLock, tokenType, amount: MAX_U128 }));

    for (const badAmt of [0n, -1n, MAX_U128 + 1n]) {
      await assert.rejects(
        () => validateOffer(client, makeOffer({ providerLock, tokenType, amount: badAmt })),
        (err) => err instanceof AutopayValidationError && err.code === "INVALID_OFFER_AMOUNT",
      );
    }
  });

  it("validateOffer enforces periodBlocks >= 100 by default and allows < 100 ONLY with allowShortPeriodDevnet", async () => {
    const providerLock = await ccc.Script.fromKnownScript(
      client,
      ccc.KnownScript.Secp256k1Blake160,
      "0x" + "44".repeat(20),
    );
    assert.equal(MIN_OFFER_PERIOD_BLOCKS, 100n);

    // Default rejects 99n, 5n, 0n; accepts 100n
    await validateOffer(
      client,
      makeOffer({ providerLock, amount: 61n * SHANNONS, periodBlocks: 100n }),
    );
    for (const badPeriod of [99n, 5n, 1n, 0n, -1n]) {
      await assert.rejects(
        () =>
          validateOffer(
            client,
            makeOffer({ providerLock, amount: 61n * SHANNONS, periodBlocks: badPeriod }),
          ),
        (err) => err instanceof AutopayValidationError && err.code === "INVALID_OFFER_PERIOD",
      );
    }

    // With allowShortPeriodDevnet: true -> accepts 1n, 5n, 99n, still rejects 0n and > MAX_SINCE_VALUE
    for (const okShort of [1n, 5n, 99n]) {
      await validateOffer(
        client,
        makeOffer({ providerLock, amount: 61n * SHANNONS, periodBlocks: okShort }),
        { allowShortPeriodDevnet: true },
      );
    }
    for (const badEvenOnDevnet of [0n, -5n, MAX_SINCE_VALUE + 1n]) {
      await assert.rejects(
        () =>
          validateOffer(
            client,
            makeOffer({ providerLock, amount: 61n * SHANNONS, periodBlocks: badEvenOnDevnet }),
            { allowShortPeriodDevnet: true },
          ),
        (err) => err instanceof AutopayValidationError && err.code === "INVALID_OFFER_PERIOD",
      );
    }
  });

  it("computePayableCharges matches CKB floor((C - 129 CKB) / amount) and xUDT floor(tokens / amount)", () => {
    assert.equal(VAULT_CKB_RESERVE_SHANNONS, 129n * SHANNONS);
    const amt = 100n * SHANNONS;

    assert.equal(
      computePayableCharges({ mode: "ckb", depositAmount: 128n * SHANNONS, amount: amt }),
      0n,
    );
    assert.equal(
      computePayableCharges({ mode: "ckb", depositAmount: 129n * SHANNONS + amt - 1n, amount: amt }),
      0n,
    );
    assert.equal(
      computePayableCharges({ mode: "ckb", depositAmount: 129n * SHANNONS + amt, amount: amt }),
      1n,
    );
    assert.equal(
      computePayableCharges({
        mode: "ckb",
        depositAmount: 129n * SHANNONS + 3n * amt + 99n * SHANNONS,
        amount: amt,
      }),
      3n,
    );
    assert.equal(
      computePayableCharges({ mode: "ckb", depositAmount: 500n * SHANNONS, amount: 0n }),
      0n,
    );

    // xUDT mode with > u64::MAX
    assert.equal(
      computePayableCharges({
        mode: "xudt",
        depositAmount: 0n,
        amount: TWENTY_TOKENS_18D,
      }),
      0n,
    );
    assert.equal(
      computePayableCharges({
        mode: "xudt",
        depositAmount: TWENTY_TOKENS_18D - 1n,
        amount: TWENTY_TOKENS_18D,
      }),
      0n,
    );
    assert.equal(
      computePayableCharges({
        mode: "xudt",
        depositAmount: 4n * TWENTY_TOKENS_18D + 12345n,
        amount: TWENTY_TOKENS_18D,
      }),
      4n,
    );
  });

  it("buildVaultLockForOffer and deployment registry helpers parse cleanly", async () => {
    const providerLock = await ccc.Script.fromKnownScript(
      client,
      ccc.KnownScript.Secp256k1Blake160,
      "0x" + "55".repeat(20),
    );
    const ownerHash = "0x" + "66".repeat(32);
    const offer = makeOffer({ providerLock, amount: 100n * SHANNONS, periodBlocks: 120n });
    const vaultLock = buildVaultLockForOffer(offer, ownerHash);
    const decoded = decodeVaultConfig(vaultLock.args);
    assert.equal(decoded.providerLockHash, providerLock.hash());
    assert.equal(decoded.ownerLockHash, ownerHash);
    assert.equal(decoded.amount, 100n * SHANNONS);
    assert.equal(decoded.periodSince, encodePeriodSince(120n));

    const loaded = loadDeploymentScript("testnet");
    assert.equal(loaded.codeHash, TESTNET_VAULT_DEPLOYMENT.codeHash);
    assert.equal(loaded.hashType, "data2");
    assert.throws(() => parseDeploymentScript({}, "devnet"), /not found/);

    const dummySys = {
      script: {
        codeHash: "0x" + "11".repeat(32),
        hashType: "type",
        cellDeps: [
          {
            cellDep: {
              outPoint: { txHash: makeTxHash(1), index: 0 },
              depType: "code",
            },
          },
        ],
      },
    };
    const devClient = createDevnetClient("http://127.0.0.1:28114", {
      devnet: {
        secp256k1_blake160_sighash_all: dummySys,
        anyone_can_pay: dummySys,
        omnilock: dummySys,
        secp256k1_keccak256_sighash_all: dummySys,
        xudt: dummySys,
      },
    });
    assert.equal((await devClient.getKnownScript(ccc.KnownScript.OmniLock)).codeHash, dummySys.script.codeHash);
  });
});

// ============================================================================
// 4. Transaction builders (BP-1..BP-6) + listVaults + resolveOwnerLockPreimage
// ============================================================================
describe("4. Transaction builders (createVault, topUp, partialWithdraw, cancel, collect, close)", () => {
  it("createVault (CKB): rejects underfunded deposit (< 129 CKB + amount) and builds Output[0] vault + Output[1] period-1 payment", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const ownerSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.owner);
    const providerSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);
    const ownerLock = (await ownerSigner.getRecommendedAddressObj()).script;
    const providerLock = (await providerSigner.getRecommendedAddressObj()).script;

    chain.addCell({ capacity: 1_000n * SHANNONS, lock: ownerLock });
    const offer = makeOffer({ providerLock, amount: 100n * SHANNONS, periodBlocks: 100n });

    // Underfunded deposit: 129 CKB + 100 CKB - 1 shannon -> rejected
    await assert.rejects(
      () =>
        createVault(ownerSigner, {
          offer,
          depositAmount: 229n * SHANNONS - 1n,
        }),
      (err) => err instanceof AutopayValidationError && err.code === "INSUFFICIENT_VAULT_DEPOSIT",
    );

    // Valid deposit: 129 CKB + 300 CKB = 429 CKB (3 charges)
    const res = await createVault(ownerSigner, {
      offer,
      depositAmount: 429n * SHANNONS,
    });

    assert.equal(chain.sentTransactions.length, 1);
    assert.equal(res.warnings.length, 0);
    assert.equal(res.tx.outputs[0].capacity, 429n * SHANNONS);
    assert.ok(res.tx.outputs[0].lock.eq(res.vaultLock));
    assert.equal(res.tx.outputs[0].type, undefined);
    assert.equal(res.tx.outputsData[0], "0x");

    // Output[1]: period-1 payment to providerLock
    assert.equal(res.tx.outputs[1].capacity, 100n * SHANNONS);
    assert.ok(res.tx.outputs[1].lock.eq(providerLock));
    assert.equal(res.tx.outputs[1].type, undefined);
    assert.equal(res.tx.outputsData[1], "0x");

    // Change routed to ownerLock
    const changeOut = res.tx.outputs[2];
    assert.ok(changeOut, "expected CKB change output");
    assert.ok(changeOut.lock.eq(ownerLock));
    assert.equal(changeOut.type, undefined);
    assert.equal(res.tx.outputsData[2], "0x");
  });

  it("createVault with multi-lock SignerEvm: uses scriptLenRange/outputDataLenRange [0,1] filter, skips typed/data/other-lock cells, pulls plain-CKB OmniLock 0x12 cell", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const evmSigner = new MockEvmSigner(client, "0x1234567890abcdef1234567890abcdef12345678");
    const providerSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);
    const providerLock = (await providerSigner.getRecommendedAddressObj()).script;

    const allAddrObjs = await evmSigner.getAddressObjs();
    const omni12Lock = allAddrObjs[0].script; // 0x12 ... 0x00 (recommended ownerLock)
    const omni01Lock = allAddrObjs[1].script; // 0x01 ... 0x00 (legacy EVM)
    const pwLock = allAddrObjs[2].script; // PWLock
    const acpLock = await ccc.Script.fromKnownScript(
      client,
      ccc.KnownScript.AnyoneCanPay,
      "0x" + "12".repeat(20),
    );
    const tokenType = await makeXudtType(client, 0x77);

    assert.ok((await resolveOwnerLockForSigner(evmSigner)).eq(omni12Lock));

    // Add decoy cells: other locks (0x01, PWLock, ACP) + typed cell & non-empty-data cell at omni12Lock
    chain.addCell({ capacity: 5_000n * SHANNONS, lock: omni01Lock });
    chain.addCell({ capacity: 5_000n * SHANNONS, lock: pwLock });
    chain.addCell({ capacity: 5_000n * SHANNONS, lock: acpLock });
    chain.addCell({
      capacity: 500n * SHANNONS,
      lock: omni12Lock,
      type: tokenType,
      outputData: ccc.hexFrom(ccc.numLeToBytes(999n, 16)),
    });
    chain.addCell({
      capacity: 500n * SHANNONS,
      lock: omni12Lock,
      outputData: "0xdeadbeef",
    });

    const offer = makeOffer({ providerLock, amount: 100n * SHANNONS, periodBlocks: 100n });

    // With NO plain-CKB cell at omni12Lock, createVault MUST fail with INSUFFICIENT_OWNER_AUTH_CELL
    await assert.rejects(
      () => createVault(evmSigner, { offer, depositAmount: 229n * SHANNONS, buildOnly: true }),
      (err) => err instanceof AutopayValidationError && err.code === "INSUFFICIENT_OWNER_AUTH_CELL",
    );

    // Verify findPlainCkbCellsAtLock queried with script_len_range: [0, 1] & output_data_len_range: [0, 1]
    const plainQueries = chain.rpcCalls.filter(
      (c) =>
        c.method === "get_cells" &&
        c.params[0]?.filter?.script_len_range?.[0] === "0x0" &&
        c.params[0]?.filter?.script_len_range?.[1] === "0x1" &&
        c.params[0]?.filter?.output_data_len_range?.[0] === "0x0" &&
        c.params[0]?.filter?.output_data_len_range?.[1] === "0x1",
    );
    assert.ok(plainQueries.length >= 1, "expected get_cells call with plain-CKB len ranges [0, 1]");
    assert.equal((await findPlainCkbCellsAtLock(client, omni12Lock)).length, 0);

    // Now add ONE plain-CKB cell at omni12Lock (63 CKB min; give 600 CKB)
    const plainCell = chain.addCell({ capacity: 600n * SHANNONS, lock: omni12Lock });
    const res = await createVault(evmSigner, {
      offer,
      depositAmount: 229n * SHANNONS,
      buildOnly: true,
    });

    // Must have pulled the plain-CKB omni12Lock cell (and NOT the typed or data cells!)
    assert.ok(
      res.tx.inputs.some(
        (i) =>
          i.previousOutput.txHash === plainCell.outPoint.txHash &&
          i.previousOutput.index === plainCell.outPoint.index,
      ),
      "expected plain-CKB cell at omni12Lock to be included as input",
    );
    // Change must go to omni12Lock (NOT omni01Lock or pwLock)
    const changeOut = res.tx.outputs[2];
    assert.ok(changeOut && changeOut.lock.eq(omni12Lock));
    assert.equal(res.warnings.length, 0);
  });

  it("createVault emits 0-cell deadlock warning when spending the last plain-CKB cell with no CKB change output", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const ownerSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.owner);
    const providerSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);
    const ownerLock = (await ownerSigner.getRecommendedAddressObj()).script;
    const providerLock = (await providerSigner.getRecommendedAddressObj()).script;

    const offer = makeOffer({ providerLock, amount: 100n * SHANNONS, periodBlocks: 100n });
    // Deposit 229 CKB + Period-1 100 CKB = 329 CKB; owner has ONLY ONE cell covering exact outputs + fee (~1064 shannons).
    // With 0 leftover change, completeFeeChangeToLock creates NO plain-CKB change output -> 0 live plain-CKB cells remain!
    chain.addCell({ capacity: 329n * SHANNONS + 1_064n, lock: ownerLock });

    const res = await createVault(ownerSigner, {
      offer,
      depositAmount: 229n * SHANNONS,
      buildOnly: true,
    });

    // No plain-CKB change output to ownerLock
    const ownerPlainOuts = res.tx.outputs.filter(
      (o, idx) => o.lock.eq(ownerLock) && !o.type && ccc.bytesFrom(res.tx.outputsData[idx]).length === 0,
    );
    assert.equal(ownerPlainOuts.length, 0);
    assert.equal(res.warnings.length, 1);
    assert.match(res.warnings[0], /Zero-cell deadlock warning/i);
    assert.match(res.warnings[0], /61 CKB/);
  });

  it("createVault (xUDT): rejects underfunded tokens, preserves 100% UDT change (zero burn), routes CKB change to ownerLock, pulls plain-CKB auth cell", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const evmSigner = new MockEvmSigner(client, "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd");
    const providerSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);
    const allLocks = (await evmSigner.getAddressObjs()).map((o) => o.script);
    const ownerLock = allLocks[0]; // OmniLock 0x12
    const pwLock = allLocks[2]; // PWLock
    const providerLock = (await providerSigner.getRecommendedAddressObj()).script;
    const tokenType = await makeXudtType(client, 0x42);

    const offer = makeOffer({
      providerLock,
      tokenType,
      amount: TWENTY_TOKENS_18D,
      periodBlocks: 100n,
    });

    // Underfunded token deposit (< amount) -> rejected
    await assert.rejects(
      () =>
        createVault(evmSigner, {
          offer,
          depositAmount: TWENTY_TOKENS_18D - 1n,
          buildOnly: true,
        }),
      (err) => err instanceof AutopayValidationError && err.code === "INSUFFICIENT_VAULT_DEPOSIT",
    );

    // Put 100 * 10^18 xUDT tokens at PWLock (NOT ownerLock!) + plain-CKB cell at ownerLock (OmniLock 0x12)
    const totalTokens = 5n * TWENTY_TOKENS_18D; // 100 * 10^18
    const depositTokens = 3n * TWENTY_TOKENS_18D; // 60 * 10^18
    const expectedUdtChange = totalTokens - depositTokens - TWENTY_TOKENS_18D; // 20 * 10^18

    chain.addCell({
      capacity: 150n * SHANNONS,
      lock: pwLock,
      type: tokenType,
      outputData: ccc.hexFrom(ccc.numLeToBytes(totalTokens, 16)),
    });
    const plainAuthCell = chain.addCell({ capacity: 1_000n * SHANNONS, lock: ownerLock });

    const res = await createVault(evmSigner, {
      offer,
      depositAmount: depositTokens,
      buildOnly: true,
    });

    // Output[0]: vault with depositTokens
    assert.ok(res.tx.outputs[0].lock.eq(res.vaultLock));
    assert.ok(res.tx.outputs[0].type?.eq(tokenType));
    assert.equal(udtAmountFromData(res.tx.outputsData[0]), depositTokens);

    // Output[1]: period-1 payment with amount tokens
    assert.ok(res.tx.outputs[1].lock.eq(providerLock));
    assert.ok(res.tx.outputs[1].type?.eq(tokenType));
    assert.equal(udtAmountFromData(res.tx.outputsData[1]), TWENTY_TOKENS_18D);

    // Explicit UDT change output back to ownerLock (ZERO BURN!)
    const udtChangeIdx = res.tx.outputs.findIndex(
      (o) => o.lock.eq(ownerLock) && o.type?.eq(tokenType),
    );
    assert.ok(udtChangeIdx >= 2, "expected explicit xUDT change output to ownerLock");
    assert.equal(udtAmountFromData(res.tx.outputsData[udtChangeIdx]), expectedUdtChange);

    // Total UDT conservation: sum(outputs) === totalTokens
    const sumOutUdt = res.tx.outputs.reduce(
      (acc, o, idx) => (o.type?.eq(tokenType) ? acc + udtAmountFromData(res.tx.outputsData[idx]) : acc),
      0n,
    );
    assert.equal(sumOutUdt, totalTokens);

    // Plain-CKB auth cell at ownerLock was pulled (so owner_lock preimage is on-chain!)
    assert.ok(
      res.tx.inputs.some((i) => i.previousOutput.txHash === plainAuthCell.outPoint.txHash),
      "expected plain-CKB ownerLock input for preimage + auth",
    );

    // Plain-CKB change routed to ownerLock
    const ckbChangeOut = res.tx.outputs.find(
      (o, idx) => o.lock.eq(ownerLock) && !o.type && ccc.bytesFrom(res.tx.outputsData[idx]).length === 0,
    );
    assert.ok(ckbChangeOut, "expected plain-CKB change output routed to ownerLock");
  });

  it("topUp & partialWithdraw (CKB & xUDT): include plain-CKB ownerLock input, preserve UDT change, emit exact access-gap and low-balance warnings", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const ownerSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.owner);
    const providerSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);
    const ownerLock = (await ownerSigner.getRecommendedAddressObj()).script;
    const providerLock = (await providerSigner.getRecommendedAddressObj()).script;
    const tokenType = await makeXudtType(client, 0x88);

    const vaultLockXudt = makeVaultLock({
      providerLock,
      ownerLock,
      amount: TWENTY_TOKENS_18D,
      periodBlocks: 100n,
    });
    const xudtVaultCell = chain.addCell({
      capacity: 214n * SHANNONS,
      lock: vaultLockXudt,
      type: tokenType,
      outputData: ccc.hexFrom(ccc.numLeToBytes(2n * TWENTY_TOKENS_18D, 16)),
    });
    // Owner holds 50 * 10^18 tokens in a single UDT cell + plain CKB cell
    chain.addCell({
      capacity: 150n * SHANNONS,
      lock: ownerLock,
      type: tokenType,
      outputData: ccc.hexFrom(ccc.numLeToBytes(50_000_000_000_000_000_000n, 16)),
    });
    chain.addCell({ capacity: 1_000n * SHANNONS, lock: ownerLock });

    // topUp xUDT by 20 * 10^18 with Bt - Bp > G (250 - 100 = 150 > 40 => gap = 110 blocks!)
    const topRes = await topUp(ownerSigner, {
      vaultCell: xudtVaultCell,
      vaultCodeCellDep: TESTNET_VAULT_DEPLOYMENT.cellDep,
      addAmount: TWENTY_TOKENS_18D,
      lastPaymentBlock: 100n,
      graceBlocks: 40n,
      currentTip: 250n,
      buildOnly: true,
    });

    assert.equal(udtAmountFromData(topRes.tx.outputsData[0]), 3n * TWENTY_TOKENS_18D);
    // UDT change of 30 * 10^18 returned to ownerLock
    const udtChangeIdx = topRes.tx.outputs.findIndex(
      (o) => o.lock.eq(ownerLock) && o.type?.eq(tokenType),
    );
    assert.ok(udtChangeIdx >= 1);
    assert.equal(udtAmountFromData(topRes.tx.outputsData[udtChangeIdx]), 30_000_000_000_000_000_000n);
    // Access-gap warning with exact gap block count = 110
    assert.ok(topRes.warning, "expected access-gap warning");
    assert.match(topRes.warning, /Access gap warning/i);
    assert.match(topRes.warning, /110 blocks/);

    // No gap warning when Bt - Bp <= G (140 - 100 = 40 <= 40)
    const topNoGap = await topUp(ownerSigner, {
      vaultCell: xudtVaultCell,
      vaultCodeCellDep: TESTNET_VAULT_DEPLOYMENT.cellDep,
      addAmount: TWENTY_TOKENS_18D,
      lastPaymentBlock: 100n,
      graceBlocks: 40n,
      currentTip: 140n,
      buildOnly: true,
    });
    assert.equal(topNoGap.warnings.length, 0);
    assert.equal(topNoGap.warning, undefined);

    // partialWithdraw xUDT dropping remaining tokens below 1 charge (from 40 -> 10 < 20) + gap warning
    const wdXudtRes = await partialWithdraw(ownerSigner, {
      vaultCell: xudtVaultCell,
      vaultCodeCellDep: TESTNET_VAULT_DEPLOYMENT.cellDep,
      withdrawAmount: 30_000_000_000_000_000_000n,
      lastPaymentBlock: 100n,
      graceBlocks: 30n,
      currentTip: 185n, // elapsed = 85 > 30 => gap = 55 blocks
      buildOnly: true,
    });

    // Output[0]: remaining 10 * 10^18; Output[1]: explicit 16B withdrawal of 30 * 10^18 to ownerLock
    assert.equal(udtAmountFromData(wdXudtRes.tx.outputsData[0]), 10_000_000_000_000_000_000n);
    assert.ok(wdXudtRes.tx.outputs[1].lock.eq(ownerLock));
    assert.ok(wdXudtRes.tx.outputs[1].type?.eq(tokenType));
    assert.equal(udtAmountFromData(wdXudtRes.tx.outputsData[1]), 30_000_000_000_000_000_000n);
    // Plain-CKB ownerLock input included for Owner Mode
    assert.ok(wdXudtRes.tx.inputs.length >= 2);
    // Both access-gap (exact 55 blocks) AND low-balance warnings emitted
    assert.ok(wdXudtRes.warnings.some((w) => /Access gap warning/i.test(w) && /55 blocks/.test(w)));
    assert.ok(wdXudtRes.warnings.some((w) => /Low remaining balance warning/i.test(w)));

    // partialWithdraw CKB: rejects below 129 CKB reserve, emits low-balance warning when free < amount
    const vaultLockCkb = makeVaultLock({
      providerLock,
      ownerLock,
      amount: 100n * SHANNONS,
      periodBlocks: 100n,
    });
    const ckbVaultCell = chain.addCell({
      capacity: 329n * SHANNONS, // 129 reserve + 200 free (2 charges)
      lock: vaultLockCkb,
    });

    await assert.rejects(
      () =>
        partialWithdraw(ownerSigner, {
          vaultCell: ckbVaultCell,
          vaultCodeCellDep: TESTNET_VAULT_DEPLOYMENT.cellDep,
          withdrawAmount: 201n * SHANNONS, // would leave 128 CKB < 129 CKB reserve
          buildOnly: true,
        }),
      (err) => err instanceof AutopayValidationError && err.code === "WITHDRAW_BELOW_RESERVE",
    );

    const wdCkbRes = await partialWithdraw(ownerSigner, {
      vaultCell: ckbVaultCell,
      vaultCodeCellDep: TESTNET_VAULT_DEPLOYMENT.cellDep,
      withdrawAmount: 150n * SHANNONS, // leaves 179 CKB -> 50 CKB free < 100 CKB charge
      buildOnly: true,
    });
    assert.equal(wdCkbRes.tx.outputs[0].capacity, 179n * SHANNONS);
    assert.ok(wdCkbRes.warnings.some((w) => /Low remaining balance warning/i.test(w)));
  });

  it("cancel: rejects foreign-owner vault; batch-cancels CKB + multi-token xUDT (T1, T2) + 0-token xUDT with 100% preservation", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const ownerSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.owner);
    const otherSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.otherOwner);
    const providerSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);

    const ownerLock = (await ownerSigner.getRecommendedAddressObj()).script;
    const otherOwnerLock = (await otherSigner.getRecommendedAddressObj()).script;
    const providerLock = (await providerSigner.getRecommendedAddressObj()).script;

    const tokenT1 = await makeXudtType(client, 0x11);
    const tokenT2 = await makeXudtType(client, 0x22);
    const tokenT3 = await makeXudtType(client, 0x33);

    const ckbVault = chain.addCell({
      capacity: 329n * SHANNONS,
      lock: makeVaultLock({ providerLock, ownerLock, amount: 100n * SHANNONS }),
    });
    const t1VaultA = chain.addCell({
      capacity: 214n * SHANNONS,
      lock: makeVaultLock({ providerLock, ownerLock, amount: 500n }),
      type: tokenT1,
      outputData: ccc.hexFrom(ccc.numLeToBytes(1_250n, 16)),
    });
    const t1VaultB = chain.addCell({
      capacity: 214n * SHANNONS,
      lock: makeVaultLock({ providerLock, ownerLock, amount: 300n }),
      type: tokenT1,
      outputData: ccc.hexFrom(ccc.numLeToBytes(750n, 16)),
    });
    const t2Vault = chain.addCell({
      capacity: 214n * SHANNONS,
      lock: makeVaultLock({ providerLock, ownerLock, amount: TWENTY_TOKENS_18D }),
      type: tokenT2,
      outputData: ccc.hexFrom(ccc.numLeToBytes(3n * TWENTY_TOKENS_18D, 16)),
    });
    const zeroTokenVault = chain.addCell({
      capacity: 214n * SHANNONS,
      lock: makeVaultLock({ providerLock, ownerLock, amount: 1_000n }),
      type: tokenT3,
      outputData: ccc.hexFrom(ccc.numLeToBytes(0n, 16)),
    });
    const foreignVault = chain.addCell({
      capacity: 329n * SHANNONS,
      lock: makeVaultLock({ providerLock, ownerLock: otherOwnerLock, amount: 100n * SHANNONS }),
    });

    const plainAuth = chain.addCell({ capacity: 100n * SHANNONS, lock: ownerLock });

    // Rejects empty list
    await assert.rejects(
      () => cancel(ownerSigner, [], { vaultCodeCellDep: TESTNET_VAULT_DEPLOYMENT.cellDep }),
      (err) => err instanceof AutopayValidationError && err.code === "EMPTY_VAULT_LIST",
    );

    // Rejects batch containing a vault belonging to another ownerLockHash
    await assert.rejects(
      () =>
        cancel(ownerSigner, [ckbVault, foreignVault], {
          vaultCodeCellDep: TESTNET_VAULT_DEPLOYMENT.cellDep,
        }),
      (err) => err instanceof AutopayValidationError && err.code === "OWNER_MISMATCH",
    );

    // Batch cancel all 5 vaults (1 CKB + 2x T1 + 1x T2 + 1x 0-token T3) in a single transaction!
    const res = await cancel(
      ownerSigner,
      [ckbVault, t1VaultA, t1VaultB, t2Vault, zeroTokenVault],
      { vaultCodeCellDep: TESTNET_VAULT_DEPLOYMENT.cellDep },
    );

    assert.equal(chain.sentTransactions.length, 1);

    // Plain-CKB auth cell included as input
    assert.ok(res.tx.inputs.some((i) => i.previousOutput.txHash === plainAuth.outPoint.txHash));
    // All 5 vaults included with since === 0n
    assert.equal(res.tx.inputs.length, 6);
    for (let i = 0; i < 5; i++) {
      assert.equal(res.tx.inputs[i].since, 0n);
    }

    // Exactly 1 clean 16B T1 output with 1250 + 750 = 2000n to ownerLock
    const t1Outs = res.tx.outputs
      .map((o, idx) => ({ o, data: res.tx.outputsData[idx] }))
      .filter(({ o }) => o.type?.eq(tokenT1));
    assert.equal(t1Outs.length, 1);
    assert.ok(t1Outs[0].o.lock.eq(ownerLock));
    assert.equal(udtAmountFromData(t1Outs[0].data), 2_000n);

    // Exactly 1 clean 16B T2 output with 3 * 20 * 10^18 to ownerLock
    const t2Outs = res.tx.outputs
      .map((o, idx) => ({ o, data: res.tx.outputsData[idx] }))
      .filter(({ o }) => o.type?.eq(tokenT2));
    assert.equal(t2Outs.length, 1);
    assert.ok(t2Outs[0].o.lock.eq(ownerLock));
    assert.equal(udtAmountFromData(t2Outs[0].data), 3n * TWENTY_TOKENS_18D);

    // ZERO outputs of T3 (0-token vault returns plain CKB only!)
    const t3Outs = res.tx.outputs.filter((o) => o.type?.eq(tokenT3));
    assert.equal(t3Outs.length, 0);

    // Plain-CKB change returned to ownerLock (all remaining CKB from 5 vaults + auth cell - 2 UDT output caps - fee)
    const plainCkbOuts = res.tx.outputs
      .map((o, idx) => ({ o, data: res.tx.outputsData[idx] }))
      .filter(({ o, data }) => o.lock.eq(ownerLock) && !o.type && ccc.bytesFrom(data).length === 0);
    assert.equal(plainCkbOuts.length, 1);
    assert.ok(plainCkbOuts[0].o.capacity > 900n * SHANNONS);
  });

  it("collect (CKB BP-2): rejects feeLock == providerLock and builds exact BP-2 tx", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const ownerSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.owner);
    const providerSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);
    const feeSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.fee);

    const ownerLock = (await ownerSigner.getRecommendedAddressObj()).script;
    const providerLock = (await providerSigner.getRecommendedAddressObj()).script;
    const feeLock = (await feeSigner.getRecommendedAddressObj()).script;

    const periodSince = encodePeriodSince(100n);
    const vaultLock = makeVaultLock({
      providerLock,
      ownerLock,
      amount: 100n * SHANNONS,
      periodBlocks: 100n,
    });
    const vaultCell = chain.addCell({ capacity: 329n * SHANNONS, lock: vaultLock });
    chain.addCell({ capacity: 500n * SHANNONS, lock: providerLock });
    chain.addCell({ capacity: 500n * SHANNONS, lock: feeLock });

    // Rejects feeLock == providerLock in CKB mode (Decision 7)
    await assert.rejects(
      () =>
        collect(providerSigner, {
          vaultCell,
          providerLock,
          vaultCodeCellDep: TESTNET_VAULT_DEPLOYMENT.cellDep,
        }),
      (err) => err instanceof AutopayValidationError && err.code === "FEE_LOCK_EQUALS_PROVIDER_LOCK",
    );

    // Valid BP-2 with separate feeSigner
    const res = await collect(feeSigner, {
      vaultCell,
      providerLock,
      vaultCodeCellDep: TESTNET_VAULT_DEPLOYMENT.cellDep,
    });

    assert.equal(res.mode, "ckb");
    assert.equal(chain.sentTransactions.length, 1);
    assert.equal(res.tx.inputs[0].since, periodSince);
    assert.equal(res.tx.inputs[0].previousOutput.txHash, vaultCell.outPoint.txHash);

    // Output[0]: successor vault with capacity = 329 - 100 = 229 CKB
    assert.ok(res.tx.outputs[0].lock.eq(vaultLock));
    assert.equal(res.tx.outputs[0].capacity, 229n * SHANNONS);
    assert.equal(res.tx.outputsData[0], "0x");

    // Output[1]: clean payout to providerLock with capacity = 100 CKB
    assert.ok(res.tx.outputs[1].lock.eq(providerLock));
    assert.equal(res.tx.outputs[1].capacity, 100n * SHANNONS);
    assert.equal(res.tx.outputs[1].type, undefined);
    assert.equal(res.tx.outputsData[1], "0x");

    // Fee change returned to feeLock (never providerLock)
    assert.ok(res.tx.outputs[2].lock.eq(feeLock));
  });

  it("collect (xUDT Variant A 2-signer merge): verifies strict call order & merges into clean 16B provider T cell", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const ownerSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.owner);
    const providerSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);
    const feeSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.fee);

    const ownerLock = (await ownerSigner.getRecommendedAddressObj()).script;
    const providerLock = (await providerSigner.getRecommendedAddressObj()).script;
    const feeLock = (await feeSigner.getRecommendedAddressObj()).script;
    const tokenType = await makeXudtType(client, 0x99);

    const periodSince = encodePeriodSince(100n);
    const vaultLock = makeVaultLock({
      providerLock,
      ownerLock,
      amount: TWENTY_TOKENS_18D,
      periodBlocks: 100n,
    });
    const vaultCell = chain.addCell({
      capacity: 214n * SHANNONS,
      lock: vaultLock,
      type: tokenType,
      outputData: ccc.hexFrom(ccc.numLeToBytes(3n * TWENTY_TOKENS_18D, 16)),
    });
    const providerTokenCell = chain.addCell({
      capacity: 146n * SHANNONS,
      lock: providerLock,
      type: tokenType,
      outputData: ccc.hexFrom(ccc.numLeToBytes(5n * TWENTY_TOKENS_18D, 16)),
    });
    chain.addCell({ capacity: 500n * SHANNONS, lock: feeLock });

    // Instrument call order to prove exact BP-3 Variant A sequence!
    const callOrder = [];
    const origProviderPrepare = providerSigner.prepareTransaction.bind(providerSigner);
    const origProviderSignOnly = providerSigner.signOnlyTransaction.bind(providerSigner);
    const origFeePrepare = feeSigner.prepareTransaction.bind(feeSigner);
    const origFeeSignOnly = feeSigner.signOnlyTransaction.bind(feeSigner);
    const origSend = client.sendTransaction.bind(client);

    providerSigner.prepareTransaction = async (txLike) => {
      const t = ccc.Transaction.from(txLike);
      // Assert cellDeps (vault + xUDT) were ALREADY added before providerSigner.prepareTransaction!
      assert.ok(
        t.cellDeps.some((d) => d.outPoint.txHash === TESTNET_VAULT_DEPLOYMENT.cellDep.outPoint.txHash),
        "vaultCodeCellDep must be added BEFORE providerSigner.prepareTransaction",
      );
      assert.ok(t.cellDeps.length >= 2, "xUDT cellDep must be added BEFORE providerSigner.prepareTransaction");
      callOrder.push("addCellDeps_verified_before_providerPrepare");
      callOrder.push("providerSigner.prepareTransaction");
      return origProviderPrepare(txLike);
    };
    feeSigner.prepareTransaction = async (txLike) => {
      // Called inside tx.completeFeeBy(feeSigner) (may iterate while converging fee size)
      if (callOrder[callOrder.length - 1] !== "completeFeeBy(feeSigner)") {
        callOrder.push("completeFeeBy(feeSigner)");
      }
      return origFeePrepare(txLike);
    };
    providerSigner.signOnlyTransaction = async (txLike) => {
      callOrder.push("providerSigner.signOnlyTransaction");
      return origProviderSignOnly(txLike);
    };
    feeSigner.signOnlyTransaction = async (txLike) => {
      callOrder.push("feeSigner.signOnlyTransaction");
      return origFeeSignOnly(txLike);
    };
    client.sendTransaction = async (...args) => {
      callOrder.push("client.sendTransaction");
      return origSend(...args);
    };

    const res = await collect(feeSigner, {
      vaultCell,
      providerLock,
      vaultCodeCellDep: TESTNET_VAULT_DEPLOYMENT.cellDep,
      providerSigner,
      providerTokenCell,
    });

    assert.equal(res.mode, "xudt-merge");
    assert.deepEqual(callOrder, [
      "addCellDeps_verified_before_providerPrepare",
      "providerSigner.prepareTransaction",
      "completeFeeBy(feeSigner)",
      "providerSigner.signOnlyTransaction",
      "feeSigner.signOnlyTransaction",
      "client.sendTransaction",
    ]);

    assert.equal(res.tx.inputs[0].since, periodSince);
    assert.equal(res.tx.inputs[1].previousOutput.txHash, providerTokenCell.outPoint.txHash);
    assert.equal(res.tx.inputs[1].since, 0n);

    // Output[0]: successor vault (3 - 1 = 2 charges left)
    assert.ok(res.tx.outputs[0].lock.eq(vaultLock));
    assert.equal(res.tx.outputs[0].capacity, 214n * SHANNONS);
    assert.equal(udtAmountFromData(res.tx.outputsData[0]), 2n * TWENTY_TOKENS_18D);

    // Output[1]: merged clean 16B provider cell (5 + 1 = 6 charges, same 146 CKB capacity)
    assert.ok(res.tx.outputs[1].lock.eq(providerLock));
    assert.equal(res.tx.outputs[1].capacity, 146n * SHANNONS);
    assert.equal(udtAmountFromData(res.tx.outputsData[1]), 6n * TWENTY_TOKENS_18D);

    // Rejects dirty providerTokenCell (> 16B data)
    const dirtyProviderCell = chain.addCell({
      capacity: 160n * SHANNONS,
      lock: providerLock,
      type: tokenType,
      outputData: ccc.hexFrom(ccc.numLeToBytes(5n * TWENTY_TOKENS_18D, 16)) + "deadbeef",
    });
    await assert.rejects(
      () =>
        collect(feeSigner, {
          vaultCell,
          providerLock,
          vaultCodeCellDep: TESTNET_VAULT_DEPLOYMENT.cellDep,
          providerSigner,
          providerTokenCell: dirtyProviderCell,
        }),
      (err) => err instanceof AutopayValidationError && err.code === "INVALID_PROVIDER_TOKEN_CELL",
    );
  });

  it("collect (xUDT Variant B fallback): creates new clean 16B T cell funded by feeSigner", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const ownerSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.owner);
    const providerSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);
    const feeSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.fee);

    const ownerLock = (await ownerSigner.getRecommendedAddressObj()).script;
    const providerLock = (await providerSigner.getRecommendedAddressObj()).script;
    const feeLock = (await feeSigner.getRecommendedAddressObj()).script;
    const tokenType = await makeXudtType(client, 0xaa);

    const periodSince = encodePeriodSince(100n);
    const vaultLock = makeVaultLock({
      providerLock,
      ownerLock,
      amount: TWENTY_TOKENS_18D,
      periodBlocks: 100n,
    });
    const vaultCell = chain.addCell({
      capacity: 214n * SHANNONS,
      lock: vaultLock,
      type: tokenType,
      outputData: ccc.hexFrom(ccc.numLeToBytes(2n * TWENTY_TOKENS_18D, 16)),
    });
    chain.addCell({ capacity: 500n * SHANNONS, lock: feeLock });

    const res = await collect(feeSigner, {
      vaultCell,
      providerLock,
      vaultCodeCellDep: TESTNET_VAULT_DEPLOYMENT.cellDep,
    });

    assert.equal(res.mode, "xudt-fallback");
    assert.equal(res.tx.inputs[0].since, periodSince);
    assert.equal(udtAmountFromData(res.tx.outputsData[0]), TWENTY_TOKENS_18D);
    assert.ok(res.tx.outputs[1].lock.eq(providerLock));
    assert.ok(res.tx.outputs[1].type?.eq(tokenType));
    assert.equal(udtAmountFromData(res.tx.outputsData[1]), TWENTY_TOKENS_18D);
    // Provider payout cell capacity funded by feeSigner (>= 146 CKB for 36B xUDT + Secp256k1 + 16B data)
    assert.equal(res.tx.outputs[1].capacity, 146n * SHANNONS);
    assert.ok(res.tx.outputs[2].lock.eq(feeLock));
  });

  it("close (BP-6): resolves owner_lock preimage via findTransactions+getTransactionNoCache, throws OwnerPreimageNotFoundError, rejects closer==owner, handles 0-token & >0-token xUDT refunds", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const ownerSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.owner);
    const providerSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);
    const closerSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.closer);

    const ownerLock = (await ownerSigner.getRecommendedAddressObj()).script;
    const providerLock = (await providerSigner.getRecommendedAddressObj()).script;
    const closerLock = (await closerSigner.getRecommendedAddressObj()).script;
    const tokenType = await makeXudtType(client, 0xbb);

    chain.addCell({ capacity: 500n * SHANNONS, lock: closerLock });
    chain.addCell({ capacity: 500n * SHANNONS, lock: ownerLock });

    const periodSince = encodePeriodSince(100n);
    const vaultLock = makeVaultLock({
      providerLock,
      ownerLock,
      amount: TWENTY_TOKENS_18D,
      periodBlocks: 100n,
    });

    // Vault 1: 0-token xUDT vault (depleted) — no on-chain preimage yet -> OwnerPreimageNotFoundError!
    const zeroTokenVault = chain.addCell({
      capacity: 214n * SHANNONS,
      lock: vaultLock,
      type: tokenType,
      outputData: ccc.hexFrom(ccc.numLeToBytes(0n, 16)),
    });

    await assert.rejects(
      () =>
        close(closerSigner, {
          vaultCell: zeroTokenVault,
          vaultCodeCellDep: TESTNET_VAULT_DEPLOYMENT.cellDep,
        }),
      (err) =>
        err instanceof OwnerPreimageNotFoundError &&
        err.ownerLockHash === ownerLock.hash() &&
        err.vaultLockHash === vaultLock.hash(),
    );

    // Now add an earliest create tx WITHOUT ownerLock in outputs (exact-change create),
    // so preimage MUST be resolved from inputs[].previousOutput via getTransactionNoCache!
    const fundingTx = chain.addTransaction(
      {
        outputs: [{ capacity: 500n * SHANNONS, lock: ownerLock }],
        outputsData: ["0x"],
      },
      { blockNumber: 400n },
    );
    chain.addTransaction(
      {
        inputs: [{ previousOutput: { txHash: fundingTx.txHash, index: 0 } }],
        outputs: [
          { capacity: 214n * SHANNONS, lock: vaultLock, type: tokenType },
          { capacity: 146n * SHANNONS, lock: providerLock, type: tokenType },
        ],
        outputsData: [
          ccc.hexFrom(ccc.numLeToBytes(TWENTY_TOKENS_18D, 16)),
          ccc.hexFrom(ccc.numLeToBytes(TWENTY_TOKENS_18D, 16)),
        ],
      },
      { blockNumber: 450n },
    );

    // Rejects closerLock == ownerLock
    await assert.rejects(
      () =>
        close(ownerSigner, {
          vaultCell: zeroTokenVault,
          vaultCodeCellDep: TESTNET_VAULT_DEPLOYMENT.cellDep,
        }),
      (err) => err instanceof AutopayValidationError && err.code === "CLOSER_EQUALS_OWNER",
    );

    // Close 0-token xUDT vault -> refunds PLAIN EMPTY-DATA CKB (no junk 0-token xUDT cell!)
    const ownerLockCache = new Map();
    const zeroCloseRes = await close(closerSigner, {
      vaultCell: zeroTokenVault,
      vaultCodeCellDep: TESTNET_VAULT_DEPLOYMENT.cellDep,
      ownerLockCache,
    });

    assert.ok(zeroCloseRes.ownerLock.eq(ownerLock));
    assert.ok(ownerLockCache.get(ownerLock.hash().toLowerCase())?.eq(ownerLock));
    assert.equal(zeroCloseRes.tx.inputs[0].since, periodSince);
    assert.ok(zeroCloseRes.tx.outputs[0].lock.eq(ownerLock));
    assert.equal(zeroCloseRes.tx.outputs[0].capacity, 214n * SHANNONS);
    assert.equal(zeroCloseRes.tx.outputs[0].type, undefined);
    assert.equal(zeroCloseRes.tx.outputsData[0], "0x");
    // Must still include XUdt cellDep because input has xUDT type script!
    const xudtDepTxHash = (await client.getKnownScript(ccc.KnownScript.XUdt)).cellDeps[0].cellDep.outPoint.txHash;
    assert.ok(zeroCloseRes.tx.cellDeps.some((d) => d.outPoint.txHash === xudtDepTxHash));

    // Vault 2: >0-token (< amount) xUDT vault -> refunds clean 16B T cell to ownerLock!
    const dustTokens = 7_500n;
    const dustVault = chain.addCell({
      capacity: 214n * SHANNONS,
      lock: vaultLock,
      type: tokenType,
      outputData: ccc.hexFrom(ccc.numLeToBytes(dustTokens, 16)),
    });
    const dustCloseRes = await close(closerSigner, {
      vaultCell: dustVault,
      vaultCodeCellDep: TESTNET_VAULT_DEPLOYMENT.cellDep,
      ownerLockCache,
    });
    assert.equal(dustCloseRes.tx.inputs[0].since, periodSince);
    assert.ok(dustCloseRes.tx.outputs[0].lock.eq(ownerLock));
    assert.ok(dustCloseRes.tx.outputs[0].type?.eq(tokenType));
    assert.equal(dustCloseRes.tx.outputs[0].capacity, 214n * SHANNONS);
    assert.equal(udtAmountFromData(dustCloseRes.tx.outputsData[0]), dustTokens);

    // Rejects closing a vault whose balance is still >= amount
    const fullVault = chain.addCell({
      capacity: 214n * SHANNONS,
      lock: vaultLock,
      type: tokenType,
      outputData: ccc.hexFrom(ccc.numLeToBytes(TWENTY_TOKENS_18D, 16)),
    });
    await assert.rejects(
      () =>
        close(closerSigner, {
          vaultCell: fullVault,
          vaultCodeCellDep: TESTNET_VAULT_DEPLOYMENT.cellDep,
          ownerLockCache,
        }),
      (err) => err instanceof AutopayValidationError && err.code === "BALANCE_SUFFICIENT",
    );

    // Also test direct preimage resolution from outputs[].lock (0 extra input tx lookups)
    const vaultLock2 = makeVaultLock({
      providerLock,
      ownerLock,
      amount: 100n * SHANNONS,
      periodBlocks: 100n,
    });
    chain.addTransaction(
      {
        inputs: [{ previousOutput: { txHash: makeTxHash(9999), index: 0 } }],
        outputs: [
          { capacity: 229n * SHANNONS, lock: vaultLock2 },
          { capacity: 100n * SHANNONS, lock: providerLock },
          { capacity: 100n * SHANNONS, lock: ownerLock },
        ],
        outputsData: ["0x", "0x", "0x"],
      },
      { blockNumber: 460n },
    );
    const resolvedFromOut = await resolveOwnerLockPreimage(client, vaultLock2, ownerLock.hash());
    assert.ok(resolvedFromOut?.eq(ownerLock));
  });

  it("listVaultsByProvider & listVaultsByOwner preserve blockNumber and strictly filter asset type & offer terms", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const ownerSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.owner);
    const providerSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);
    const ownerLock = (await ownerSigner.getRecommendedAddressObj()).script;
    const providerLock = (await providerSigner.getRecommendedAddressObj()).script;

    const tokenT1 = await makeXudtType(client, 0x11);
    const tokenT1LongArgs = ccc.Script.from({
      codeHash: tokenT1.codeHash,
      hashType: tokenT1.hashType,
      args: `${tokenT1.args}ffff`, // shares prefix with T1 -> indexer returns it, client must filter out!
    });

    const vLockMatch = makeVaultLock({ providerLock, ownerLock, amount: 100n, periodBlocks: 100n });
    const vLockLowerAmt = makeVaultLock({ providerLock, ownerLock, amount: 50n, periodBlocks: 100n });

    chain.addCell({
      capacity: 214n * SHANNONS,
      lock: vLockMatch,
      type: tokenT1,
      outputData: ccc.hexFrom(ccc.numLeToBytes(500n, 16)),
      blockNumber: 701n,
      txIndex: 2n,
    });
    chain.addCell({
      capacity: 214n * SHANNONS,
      lock: vLockLowerAmt,
      type: tokenT1,
      outputData: ccc.hexFrom(ccc.numLeToBytes(500n, 16)),
      blockNumber: 702n,
      txIndex: 1n,
    });
    chain.addCell({
      capacity: 214n * SHANNONS,
      lock: vLockMatch,
      type: tokenT1LongArgs,
      outputData: ccc.hexFrom(ccc.numLeToBytes(500n, 16)),
      blockNumber: 703n,
      txIndex: 0n,
    });
    // CKB-mode vault at same providerLock
    chain.addCell({
      capacity: 329n * SHANNONS,
      lock: makeVaultLock({ providerLock, ownerLock, amount: 100n * SHANNONS, periodBlocks: 100n }),
      blockNumber: 704n,
      txIndex: 3n,
    });

    const xudtOffer = makeOffer({ providerLock, tokenType: tokenT1, amount: 100n, periodBlocks: 100n });
    const matchedAllT1 = [];
    for await (const info of listVaultsByProvider(client, xudtOffer, { pageSize: 1 })) {
      matchedAllT1.push(info);
    }
    assert.equal(matchedAllT1.length, 2);
    assert.equal(matchedAllT1[0].blockNumber, 701n);
    assert.equal(matchedAllT1[0].txIndex, 2n);
    assert.equal(matchedAllT1[1].blockNumber, 702n);

    const matchedStrictTerms = [];
    for await (const info of listVaultsByProvider(client, xudtOffer, { matchOfferTerms: true })) {
      matchedStrictTerms.push(info);
    }
    assert.equal(matchedStrictTerms.length, 1);
    assert.equal(matchedStrictTerms[0].config.amount, 100n);

    const ownerVaults = [];
    for await (const info of listVaultsByOwner(
      client,
      { codeHash: TESTNET_VAULT_DEPLOYMENT.codeHash, hashType: TESTNET_VAULT_DEPLOYMENT.hashType },
      ownerLock.hash(),
      { pageSize: 2 },
    )) {
      ownerVaults.push(info);
    }
    assert.equal(ownerVaults.length, 4);
  });
});

// ============================================================================
// 5. waitForCommitAndIndexer, getCellsRaw, getIndexerTip, canonicalAuthMessage
// ============================================================================
describe("5. RPC helpers (waitForCommitAndIndexer, getCellsRaw, getIndexerTip) & Auth helpers", () => {
  it("waitForCommitAndIndexer exits IMMEDIATELY with TransactionRejectedError on status === 'rejected'", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const txHash = makeTxHash(0xdead);
    chain.addTransaction(
      { outputs: [], outputsData: [] },
      { txHash, status: "rejected", reason: "ScriptFailed(12)" },
    );

    const start = Date.now();
    await assert.rejects(
      () => waitForCommitAndIndexer(client, txHash, { timeoutMs: 30_000, pollMs: 5_000 }),
      (err) =>
        err instanceof TransactionRejectedError &&
        err.txHash === txHash &&
        err.reason === "ScriptFailed(12)",
    );
    assert.ok(Date.now() - start < 1_000, "must exit immediately without waiting pollMs");
  });

  it("waitForCommitAndIndexer waits for commit AND get_indexer_tip >= blockNumber", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const txHash = makeTxHash(0x5050);

    const dummyTxRpc = {
      version: "0x0",
      cell_deps: [],
      header_deps: [],
      inputs: [],
      outputs: [],
      outputs_data: [],
      witnesses: [],
      hash: txHash,
    };
    let txPoll = 0;
    chain.rpcOverrides.set("get_transaction", async () => {
      txPoll += 1;
      if (txPoll === 1) {
        return { transaction: dummyTxRpc, tx_status: { status: "pending", block_hash: null } };
      }
      if (txPoll === 2) {
        return { transaction: dummyTxRpc, tx_status: { status: "proposed", block_hash: null } };
      }
      return {
        transaction: dummyTxRpc,
        tx_status: {
          status: "committed",
          block_hash: makeTxHash(0x1111),
          block_number: ccc.numToHex(500n),
        },
      };
    });

    let tipPoll = 0;
    chain.rpcOverrides.set("get_indexer_tip", async () => {
      tipPoll += 1;
      const tipNum = tipPoll === 1 ? 498n : tipPoll === 2 ? 499n : 500n;
      return {
        block_number: ccc.numToHex(tipNum),
        block_hash: makeTxHash(0x2222),
      };
    });

    const statuses = [];
    const res = await waitForCommitAndIndexer(client, txHash, {
      timeoutMs: 5_000,
      pollMs: 5,
      onStatus: (status, blk) => statuses.push({ status, blk }),
    });

    assert.equal(res.blockNumber, 500n);
    assert.equal(txPoll, 3);
    assert.equal(tipPoll, 3);
    assert.deepEqual(statuses, [
      { status: "pending", blk: undefined },
      { status: "proposed", blk: undefined },
      { status: "committed", blk: 500n },
      { status: "indexer_synced", blk: 500n },
    ]);
  });

  it("waitForCommitAndIndexer times out cleanly both on commit timeout and on indexer lag timeout", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const txHash = makeTxHash(0x7070);

    // 1. Stuck in pending
    chain.addTransaction({ outputs: [], outputsData: [] }, { txHash, status: "pending" });
    await assert.rejects(
      () => waitForCommitAndIndexer(client, txHash, { timeoutMs: 25, pollMs: 5 }),
      /Timed out after 25ms waiting for transaction .* to commit/,
    );

    // 2. Committed at block 500, but indexer tip stuck at 490
    chain.addTransaction(
      { outputs: [], outputsData: [] },
      { txHash, status: "committed", blockNumber: 500n },
    );
    chain.indexerTipBlockNumber = 490n;
    await assert.rejects(
      () => waitForCommitAndIndexer(client, txHash, { timeoutMs: 25, pollMs: 5 }),
      /Timed out after 25ms waiting for indexer tip \(490\) to reach block 500/,
    );
  });

  it("getCellsRaw preserves blockNumber & txIndex and getIndexerTip parses hex block_number", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const lock = await ccc.Script.fromKnownScript(
      client,
      ccc.KnownScript.Secp256k1Blake160,
      "0x" + "aa".repeat(20),
    );
    chain.addCell({
      capacity: 100n * SHANNONS,
      lock,
      blockNumber: 12_345n,
      txIndex: 7n,
    });
    chain.indexerTipBlockNumber = 99_999n;

    const tip = await getIndexerTip(client);
    assert.equal(tip.blockNumber, 99_999n);
    assert.equal(tip.blockHash, chain.indexerTipBlockHash);

    const page = await getCellsRaw(
      client,
      {
        script: lock,
        scriptType: "lock",
        scriptSearchMode: "exact",
        filter: {
          scriptLenRange: [0, 1],
          outputDataLenRange: [0, 1],
        },
      },
      "asc",
      10,
    );
    assert.equal(page.cells.length, 1);
    assert.equal(page.cells[0].blockNumber, 12_345n);
    assert.equal(page.cells[0].txIndex, 7n);
    assert.equal(page.cells[0].cell.cellOutput.capacity, 100n * SHANNONS);
    assert.equal(page.lastCursor, "0x");
  });

  it("buildCanonicalAuthMessage & encodeAutopayAuthHeader / decodeAutopayAuthHeader round-trip verbatim", () => {
    const msg = buildCanonicalAuthMessage({
      origin: "https://api.autopay.example",
      offerId: "pro-monthly-ckb",
      nonce: "9f86d081884c7d65",
      expiresAt: "2026-12-10T04:00:00.000Z",
    });
    assert.equal(
      msg,
      [
        "CKB Autopay Vault Login",
        "Origin: https://api.autopay.example",
        "Offer: pro-monthly-ckb",
        "Nonce: 9f86d081884c7d65",
        "Expires-At: 2026-12-10T04:00:00.000Z",
      ].join("\n"),
    );

    const payload = {
      nonce: "9f86d081884c7d65",
      signature: "0x" + "ab".repeat(65),
      identity: "0x1234567890abcdef1234567890abcdef12345678",
      signType: "EvmPersonal",
    };
    const encoded = encodeAutopayAuthHeader(payload);
    assert.match(encoded, /^[A-Za-z0-9_-]+$/, "must be strict unpadded base64url");
    assert.deepEqual(decodeAutopayAuthHeader(encoded), payload);

    // Rejects malformed headers
    assert.throws(() => decodeAutopayAuthHeader(""), /Empty/);
    assert.throws(() => decodeAutopayAuthHeader("not+valid/base64="), /Invalid base64url/);
    const missingField = Buffer.from(JSON.stringify({ nonce: "a" })).toString("base64url");
    assert.throws(() => decodeAutopayAuthHeader(missingField), /must contain string fields/);
    const arrayPayload = Buffer.from(JSON.stringify([1, 2, 3])).toString("base64url");
    assert.throws(() => decodeAutopayAuthHeader(arrayPayload), /JSON object/);
  });
});

// ============================================================================
// 6. Security hardening regression tests (S1, S2, S3, S4, S5)
// ============================================================================
describe("6. SDK security hardening regressions (S1–S5)", () => {
  it("S1: waitForCommitAndIndexer throws TransactionRejectedError IMMEDIATELY when raw get_transaction returns transaction: null + status: rejected", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const txHash = makeTxHash(0xbeef01);

    // Real CKB 0.208.0 JSON-RPC shape for rejected txs: transaction is null!
    chain.rpcOverrides.set("get_transaction", async () => ({
      transaction: null,
      tx_status: {
        status: "rejected",
        block_hash: null,
        reason: "PoolRejectedRBF: replaced by higher-fee owner cancel",
      },
    }));

    const start = Date.now();
    await assert.rejects(
      () => waitForCommitAndIndexer(client, txHash, { timeoutMs: 30_000, pollMs: 5_000 }),
      (err) =>
        err instanceof TransactionRejectedError &&
        err.txHash === txHash &&
        /PoolRejectedRBF/.test(err.reason ?? ""),
    );
    assert.ok(Date.now() - start < 1_000, "must exit immediately even when transaction === null");
  });

  it("S2: validateProviderLock is a fail-closed allowlist rejecting data-hash ACP/OmniLock and unknown scripts, accepting Secp256k1/Multisig/OmniLock 0x12 0x00", async () => {
    const client = new MockCkbClient();
    const acpInfo = await client.getKnownScript(ccc.KnownScript.AnyoneCanPay);
    const omniInfo = await client.getKnownScript(ccc.KnownScript.OmniLock);
    const multisigInfo = await client.getKnownScript(ccc.KnownScript.Secp256k1Multisig);

    // Accepts Secp256k1Multisig (20B and 28B args)
    for (const len of [20, 28]) {
      const ms = ccc.Script.from({
        codeHash: multisigInfo.codeHash,
        hashType: multisigInfo.hashType,
        args: "0x" + "77".repeat(len),
      });
      assert.ok((await validateProviderLock(client, ms)).eq(ms));
    }

    // Rejects data-hash ("data2") ACP bypass!
    const dataHashAcp = ccc.Script.from({
      codeHash: acpInfo.codeHash,
      hashType: "data2",
      args: "0x" + "11".repeat(20),
    });
    await assert.rejects(
      () => validateProviderLock(client, dataHashAcp),
      (err) => err instanceof AutopayValidationError,
    );

    // Rejects data-hash ("data2") OmniLock bypass!
    const dataHashOmni = ccc.Script.from({
      codeHash: omniInfo.codeHash,
      hashType: "data2",
      args: "0x12" + "11".repeat(20) + "00",
    });
    await assert.rejects(
      () => validateProviderLock(client, dataHashOmni),
      (err) => err instanceof AutopayValidationError && err.code === "DISALLOWED_PROVIDER_LOCK",
    );

    // Rejects arbitrary unknown custom lock script (fail-closed!)
    const unknownLock = ccc.Script.from({
      codeHash: "0x" + "ab".repeat(32),
      hashType: "data2",
      args: "0x" + "22".repeat(20),
    });
    await assert.rejects(
      () => validateProviderLock(client, unknownLock),
      (err) => err instanceof AutopayValidationError && err.code === "DISALLOWED_PROVIDER_LOCK",
    );

    // Rejects OmniLock non-0x12 auth & non-0x00 flags (e.g. 0x04 TimeLock)
    const omniTimeLock = ccc.Script.from({
      codeHash: omniInfo.codeHash,
      hashType: omniInfo.hashType,
      args: "0x12" + "11".repeat(20) + "04",
    });
    await assert.rejects(
      () => validateProviderLock(client, omniTimeLock),
      (err) => err instanceof AutopayValidationError && err.code === "DISALLOWED_PROVIDER_LOCK_OMNI_FLAGS",
    );
  });

  it("S3: resolveOwnerLockPreimage bounds inputs via maxInputs and scans up to maxTxs", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const owner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.owner);
    const other = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.otherOwner);
    const provider = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);
    const ownerLock = (await owner.getRecommendedAddressObj()).script;
    const otherLock = (await other.getRecommendedAddressObj()).script;
    const providerLock = (await provider.getRecommendedAddressObj()).script;
    const vaultLock = makeVaultLock({ providerLock, ownerLock, amount: 100n * SHANNONS });

    // Tx 1 (earliest, block 100): 5 decoy inputs followed by ownerLock at input index 5 (outside maxInputs=3!)
    const decoyInputs = [];
    for (let i = 0; i < 5; i++) {
      const f = chain.addTransaction(
        { outputs: [{ capacity: (100n + BigInt(i)) * SHANNONS, lock: otherLock }], outputsData: ["0x"] },
        { blockNumber: 50n },
      );
      decoyInputs.push({ previousOutput: { txHash: f.txHash, index: 0 } });
    }
    const ownerFunding = chain.addTransaction(
      { outputs: [{ capacity: 500n * SHANNONS, lock: ownerLock }], outputsData: ["0x"] },
      { blockNumber: 51n },
    );
    chain.addTransaction(
      {
        inputs: [...decoyInputs, { previousOutput: { txHash: ownerFunding.txHash, index: 0 } }],
        outputs: [{ capacity: 329n * SHANNONS, lock: vaultLock }],
        outputsData: ["0x"],
      },
      { blockNumber: 100n },
    );

    // With maxInputs: 3 and maxTxs: 1 -> stops at 3 inputs and returns undefined (no DoS!)
    const capped = await resolveOwnerLockPreimage(client, vaultLock, ownerLock.hash(), undefined, {
      maxTxs: 1,
      maxInputs: 3,
    });
    assert.equal(capped, undefined);

    // Add Tx 2 (block 105): owner topUp with ownerLock in outputs -> resolved when maxTxs >= 2!
    chain.addTransaction(
      {
        inputs: [],
        outputs: [
          { capacity: 429n * SHANNONS, lock: vaultLock },
          { capacity: 100n * SHANNONS, lock: ownerLock },
        ],
        outputsData: ["0x", "0x"],
      },
      { blockNumber: 105n },
    );
    const resolvedSecondTx = await resolveOwnerLockPreimage(
      client,
      vaultLock,
      ownerLock.hash(),
      undefined,
      { maxTxs: 2, maxInputs: 3 },
    );
    assert.ok(resolvedSecondTx?.eq(ownerLock));
  });

  it("S4: validateOffer rejects invalid vaultCodeCellDep & CR/LF in offerId; buildCanonicalAuthMessage rejects CR/LF in all 4 fields", async () => {
    const client = new MockCkbClient();
    const providerLock = await ccc.Script.fromKnownScript(
      client,
      ccc.KnownScript.Secp256k1Blake160,
      "0x" + "22".repeat(20),
    );
    const validOffer = makeOffer({ providerLock, amount: 61n * SHANNONS, periodBlocks: 100n });

    // Invalid vaultCodeCellDep
    await assert.rejects(
      () =>
        validateOffer(client, {
          ...validOffer,
          vaultCodeCellDep: { outPoint: { txHash: "0xbad", index: 0 }, depType: "invalid" },
        }),
      (err) => err instanceof AutopayValidationError && err.code === "INVALID_VAULT_CELL_DEP",
    );

    // CR/LF in offerId
    await assert.rejects(
      () => validateOffer(client, { ...validOffer, offerId: "pro\nOrigin: https://evil" }),
      (err) => err instanceof AutopayValidationError && err.code === "INVALID_OFFER_ID",
    );

    // CR/LF rejected in all 4 fields of buildCanonicalAuthMessage
    const baseMsg = {
      origin: "https://api.example.com",
      offerId: "offer-1",
      nonce: "abcd1234",
      expiresAt: "2026-12-10T04:00:00.000Z",
    };
    for (const field of ["origin", "offerId", "nonce", "expiresAt"]) {
      assert.throws(
        () => buildCanonicalAuthMessage({ ...baseMsg, [field]: `${baseMsg[field]}\nInjected: yes` }),
        /Invalid canonical auth field .*single-line/,
      );
      assert.throws(
        () => buildCanonicalAuthMessage({ ...baseMsg, [field]: `${baseMsg[field]}\rInjected: yes` }),
        /Invalid canonical auth field .*single-line/,
      );
    }
  });

  it("S5: cancel() rejects duplicate OutPoints and gracefully rescues a misconfigured <16B typed vault", async () => {
    const chain = new MockCkbChain();
    const client = new MockCkbClient(chain);
    const ownerSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.owner);
    const providerSigner = new ccc.SignerCkbPrivateKey(client, TEST_PRIVKEYS.provider);
    const ownerLock = (await ownerSigner.getRecommendedAddressObj()).script;
    const providerLock = (await providerSigner.getRecommendedAddressObj()).script;
    const tokenT = await makeXudtType(client, 0x33);

    const vaultLock = makeVaultLock({ providerLock, ownerLock, amount: 100n * SHANNONS });
    const ckbVault = chain.addCell({ capacity: 329n * SHANNONS, lock: vaultLock });
    chain.addCell({ capacity: 100n * SHANNONS, lock: ownerLock });

    // Duplicate OutPoint rejected with DUPLICATE_VAULT_OUTPOINT
    await assert.rejects(
      () => cancel(ownerSigner, [ckbVault, ckbVault], { vaultCodeCellDep: TESTNET_VAULT_DEPLOYMENT.cellDep }),
      (err) => err instanceof AutopayValidationError && err.code === "DUPLICATE_VAULT_OUTPOINT",
    );

    // Misconfigured typed vault with < 16B data can still be emergency-rescued in Owner Mode!
    const shortTypedVault = chain.addCell({
      capacity: 214n * SHANNONS,
      lock: vaultLock,
      type: tokenT,
      outputData: "0x1234",
    });
    const rescueRes = await cancel(ownerSigner, [shortTypedVault], {
      vaultCodeCellDep: TESTNET_VAULT_DEPLOYMENT.cellDep,
      buildOnly: true,
    });
    assert.ok(rescueRes.tx.outputs.some((o) => o.lock.eq(ownerLock) && !o.type));
  });
});
