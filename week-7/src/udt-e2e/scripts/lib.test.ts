import assert from "node:assert/strict";
import { test } from "node:test";
import { readEnvNetwork } from "../ccc-client";
import { decodeAmount, encodeAmount, getUdtDeployment, udtTypeScript } from "../lib";

const OWNER = "0x" + "ab".repeat(32);
const deployed = {
  testnet: {
    "simple-udt": {
      codeHash: ("0x" + "11".repeat(32)) as `0x${string}`,
      hashType: "type" as const,
      cellDeps: [{ cellDep: { outPoint: { txHash: "0x" + "22".repeat(32), index: 0 }, depType: "code" } }],
    },
  },
};

test("amount is a 16-byte little-endian uint128 (Week 6 layout: 1000 = e803…)", () => {
  assert.equal(encodeAmount(1000n), "0xe8030000000000000000000000000000");
  assert.equal(decodeAmount(encodeAmount(2n ** 100n)), 2n ** 100n);
  // the Script reads only the first 16 bytes, extra data is ignored
  assert.equal(decodeAmount(("0x" + "e8030000000000000000000000000000" + "ff".repeat(8)) as `0x${string}`), 1000n);
});

test("token Type Script = Type ID code hash + hash_type type + owner lock hash as args", () => {
  const info = getUdtDeployment("testnet", deployed as any);
  const type = udtTypeScript(info, OWNER as `0x${string}`);
  assert.equal(type.codeHash, deployed.testnet["simple-udt"].codeHash);
  assert.equal(type.hashType, "type");
  assert.equal(type.args, OWNER);
});

test("a missing deployment explains how to create it", () => {
  assert.throws(() => getUdtDeployment("testnet", { testnet: {} } as any), /offckb deploy --network testnet --type-id/);
});

test("NETWORK defaults to devnet and rejects typos", () => {
  assert.equal(readEnvNetwork(undefined), "devnet");
  assert.equal(readEnvNetwork("testnet"), "testnet");
  assert.throws(() => readEnvNetwork("testnett"), /Unsupported NETWORK/);
});
