import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  VAULT_CONFIG_SIZE,
  decodeVaultConfig,
  encodeVaultConfig,
  encodeVaultConfigBytes,
} from "../dist/index.js";

const MAX_U64 = (1n << 64n) - 1n;
const MAX_U128 = (1n << 128n) - 1n;
const TWENTY_TOKENS_18D = 20_000_000_000_000_000_000n; // 20 * 10^18 > u64::MAX
const REL_BLOCK_100 = 0x8000_0000_0000_0064n;

function makeHash(startByte) {
  let hex = "0x";
  for (let i = 0; i < 32; i++) {
    hex += ((startByte + i) & 0xff).toString(16).padStart(2, "0");
  }
  return hex;
}

const SAMPLE_CONFIG = {
  providerLockHash: makeHash(0x01),
  ownerLockHash: makeHash(0x80),
  amount: TWENTY_TOKENS_18D,
  periodSince: REL_BLOCK_100,
};

describe("@autopay/sdk VaultConfig codec", () => {
  it("exports VAULT_CONFIG_SIZE === 88", () => {
    assert.equal(VAULT_CONFIG_SIZE, 88);
  });

  it("encodes exact 88-byte layout matching Rust VaultConfigReader offsets (0/32/64/80)", () => {
    const bytes = encodeVaultConfigBytes(SAMPLE_CONFIG);
    assert.equal(bytes.length, 88);

    // [0..32]: provider_lock_hash
    for (let i = 0; i < 32; i++) {
      assert.equal(bytes[i], (0x01 + i) & 0xff);
    }

    // [32..64]: owner_lock_hash
    for (let i = 0; i < 32; i++) {
      assert.equal(bytes[32 + i], (0x80 + i) & 0xff);
    }

    // [64..80]: amount = 20_000_000_000_000_000_000n (0x01158e460913d00000 in hex) LE
    // Little-endian bytes: 00 00 d0 13 09 46 8e 15 01 00 00 00 00 00 00 00
    assert.deepEqual(
      Array.from(bytes.slice(64, 80)),
      [0x00, 0x00, 0xd0, 0x13, 0x09, 0x46, 0x8e, 0x15, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
    );

    // [80..88]: period_since = 0x8000_0000_0000_0064n LE
    assert.deepEqual(
      Array.from(bytes.slice(80, 88)),
      [0x64, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x80],
    );
  });

  it("round-trips VaultConfig with amount > u64::MAX across hex, Uint8Array, and ArrayBuffer", () => {
    assert.ok(SAMPLE_CONFIG.amount > MAX_U64);

    const hex = encodeVaultConfig(SAMPLE_CONFIG);
    assert.equal(hex.length, 2 + 88 * 2);
    assert.deepEqual(decodeVaultConfig(hex), SAMPLE_CONFIG);

    const bytes = encodeVaultConfigBytes(SAMPLE_CONFIG);
    assert.deepEqual(decodeVaultConfig(bytes), SAMPLE_CONFIG);

    const arrayBuf = bytes.slice().buffer;
    assert.deepEqual(decodeVaultConfig(arrayBuf), SAMPLE_CONFIG);
  });

  it("round-trips boundary values (0n, MAX_U128, MAX_U64)", () => {
    const zeroCfg = {
      providerLockHash: "0x" + "00".repeat(32),
      ownerLockHash: "0x" + "00".repeat(32),
      amount: 0n,
      periodSince: 0n,
    };
    assert.deepEqual(decodeVaultConfig(encodeVaultConfig(zeroCfg)), zeroCfg);

    const maxCfg = {
      providerLockHash: "0x" + "ff".repeat(32),
      ownerLockHash: "0x" + "aa".repeat(32),
      amount: MAX_U128,
      periodSince: MAX_U64,
    };
    assert.deepEqual(decodeVaultConfig(encodeVaultConfig(maxCfg)), maxCfg);
  });

  it("normalizes uppercase hex input to lowercase hex hashes on decode", () => {
    const upperHex = "0x" + encodeVaultConfig(SAMPLE_CONFIG).slice(2).toUpperCase();
    assert.deepEqual(decodeVaultConfig(upperHex), SAMPLE_CONFIG);
  });

  it("rejects wrong byte lengths on decode (0B, 87B, 89B)", () => {
    const valid = encodeVaultConfigBytes(SAMPLE_CONFIG);

    assert.throws(() => decodeVaultConfig("0x"));
    assert.throws(() => decodeVaultConfig(new Uint8Array(0)));
    assert.throws(() => decodeVaultConfig(new ArrayBuffer(0)));

    assert.throws(() => decodeVaultConfig(valid.slice(0, 87)));
    assert.throws(() => decodeVaultConfig("0x" + "11".repeat(87)));

    const longBuf = new Uint8Array(89);
    longBuf.set(valid, 0);
    assert.throws(() => decodeVaultConfig(longBuf));
    assert.throws(() => decodeVaultConfig("0x" + "11".repeat(89)));
  });

  it("rejects malformed hex strings on decode and encode", () => {
    assert.throws(() => decodeVaultConfig("11".repeat(88))); // missing 0x
    assert.throws(() => decodeVaultConfig("0x123")); // odd length
    assert.throws(() => decodeVaultConfig("0x" + "zz".repeat(88))); // non-hex

    assert.throws(() =>
      encodeVaultConfig({ ...SAMPLE_CONFIG, providerLockHash: "11".repeat(32) }),
    );
    assert.throws(() =>
      encodeVaultConfig({ ...SAMPLE_CONFIG, ownerLockHash: "0x" + "gg".repeat(32) }),
    );
  });

  it("rejects invalid providerLockHash and ownerLockHash lengths", () => {
    assert.throws(() =>
      encodeVaultConfig({ ...SAMPLE_CONFIG, providerLockHash: "0x" + "11".repeat(31) }),
    );
    assert.throws(() =>
      encodeVaultConfig({ ...SAMPLE_CONFIG, providerLockHash: "0x" + "11".repeat(33) }),
    );
    assert.throws(() =>
      encodeVaultConfig({ ...SAMPLE_CONFIG, ownerLockHash: "0x" + "22".repeat(31) }),
    );
    assert.throws(() =>
      encodeVaultConfig({ ...SAMPLE_CONFIG, ownerLockHash: "0x" + "22".repeat(33) }),
    );
  });

  it("matches exact 88-byte Rust VaultConfigReader golden vector", () => {
    const expectedHex =
      "0x" +
      "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20" +
      "808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f" +
      "0000d01309468e150100000000000000" +
      "6400000000000080";
    assert.equal(encodeVaultConfig(SAMPLE_CONFIG), expectedHex);
    assert.deepEqual(decodeVaultConfig(expectedHex), SAMPLE_CONFIG);
  });

  it("decodes a valid 88-byte Uint8Array.subarray view into a larger backing buffer", () => {
    const raw = encodeVaultConfigBytes(SAMPLE_CONFIG);
    const backing = new Uint8Array(128);
    backing.fill(0xff);
    backing.set(raw, 4);
    const view = backing.subarray(4, 92);
    assert.equal(view.byteLength, 88);
    assert.deepEqual(decodeVaultConfig(view), SAMPLE_CONFIG);
  });

  it("rejects uppercase 0X hex prefix", () => {
    const withUpperPrefix = "0X" + encodeVaultConfig(SAMPLE_CONFIG).slice(2);
    assert.throws(() => decodeVaultConfig(withUpperPrefix));
    assert.throws(() =>
      encodeVaultConfig({
        ...SAMPLE_CONFIG,
        providerLockHash: "0X" + "11".repeat(32),
      }),
    );
  });

  it("decodes a valid 88-byte pooled Node Buffer.from(bytes)", () => {
    const raw = encodeVaultConfigBytes(SAMPLE_CONFIG);
    const pooled = Buffer.from(raw);
    assert.equal(pooled.byteLength, 88);
    assert.deepEqual(decodeVaultConfig(pooled), SAMPLE_CONFIG);
  });

  it("rejects a truncated 40-byte unpooled Buffer slice without slab over-read", () => {
    const raw = encodeVaultConfigBytes(SAMPLE_CONFIG);
    const backing = Buffer.allocUnsafeSlow(88);
    backing.set(raw, 0);
    const truncated = backing.subarray(10, 50);
    assert.equal(truncated.byteLength, 40);
    assert.throws(() => decodeVaultConfig(truncated));
  });

  it("rejects non-string/non-buffer/nullish inputs on decodeVaultConfig with TypeError", () => {
    const validHex = encodeVaultConfig(SAMPLE_CONFIG);
    assert.throws(() => decodeVaultConfig(null), TypeError);
    assert.throws(() => decodeVaultConfig(undefined), TypeError);
    assert.throws(() => decodeVaultConfig(12345), TypeError);
    assert.throws(() => decodeVaultConfig({ toString: () => validHex }), TypeError);
  });

  it("rejects non-object config, non-string hashes, odd-length hashes, and non-bigint numbers on encodeVaultConfig", () => {
    assert.throws(() => encodeVaultConfig(null), TypeError);
    assert.throws(() => encodeVaultConfig(undefined), TypeError);
    assert.throws(() => encodeVaultConfigBytes("0x"), TypeError);

    assert.throws(
      () => encodeVaultConfig({ ...SAMPLE_CONFIG, providerLockHash: { toString: () => makeHash(0x01) } }),
      TypeError,
    );
    assert.throws(
      () => encodeVaultConfig({ ...SAMPLE_CONFIG, ownerLockHash: null }),
      TypeError,
    );
    assert.throws(() =>
      encodeVaultConfig({ ...SAMPLE_CONFIG, providerLockHash: "0x123" }),
    );

    assert.throws(
      () => encodeVaultConfig({ ...SAMPLE_CONFIG, amount: "100" }),
      TypeError,
    );
    assert.throws(
      () => encodeVaultConfig({ ...SAMPLE_CONFIG, amount: Number.NaN }),
      TypeError,
    );
    assert.throws(
      () => encodeVaultConfig({ ...SAMPLE_CONFIG, amount: 100 }),
      TypeError,
    );
    assert.throws(
      () => encodeVaultConfig({ ...SAMPLE_CONFIG, periodSince: "100" }),
      TypeError,
    );
    assert.throws(
      () => encodeVaultConfig({ ...SAMPLE_CONFIG, periodSince: Number.NaN }),
      TypeError,
    );
    assert.throws(
      () => encodeVaultConfig({ ...SAMPLE_CONFIG, periodSince: 100 }),
      TypeError,
    );
  });

  it("rejects out-of-range amount and periodSince with RangeError", () => {
    assert.throws(
      () => encodeVaultConfig({ ...SAMPLE_CONFIG, amount: -1n }),
      RangeError,
    );
    assert.throws(
      () => encodeVaultConfig({ ...SAMPLE_CONFIG, amount: MAX_U128 + 1n }),
      RangeError,
    );
    assert.throws(
      () => encodeVaultConfig({ ...SAMPLE_CONFIG, periodSince: -1n }),
      RangeError,
    );
    assert.throws(
      () => encodeVaultConfig({ ...SAMPLE_CONFIG, periodSince: MAX_U64 + 1n }),
      RangeError,
    );
  });
});
