// Byte-level tests of the generated TypeScript bindings (token.js / token.d.ts).
// The expected hex strings are the same ones asserted by rust/tests/layout.rs, so
// a pass in both proves the two languages produce identical bytes.
import test from "node:test";
import assert from "node:assert/strict";
import {
  SerializeTokenCell,
  SerializeTokenCellVec,
  SerializeTokenMetadata,
  SerializeTokenMetadataVec,
  SerializeTokenAction,
  SerializeBytes,
  SerializeBytesOpt,
  TokenMetadata,
  TokenAction,
} from "./token.js";

const hex = (buf) => Buffer.from(buf).toString("hex");
const fromHex = (h) => Uint8Array.from(Buffer.from(h, "hex")).buffer;
const bytes = (s) => new TextEncoder().encode(s).buffer;
const byte32 = (fill) => new Uint8Array(32).fill(fill).buffer;
function uint128(value) {
  const out = new Uint8Array(16);
  new DataView(out.buffer).setBigUint64(0, BigInt(value), true);
  return out.buffer;
}
const cell = (fill, amount) => ({ owner_lock_hash: byte32(fill), amount: uint128(amount) });
const metadata = (description) => ({
  name: bytes("Demo"),
  symbol: bytes("DMO"),
  // moleculec-es serializes a `byte` field with setUint8(): pass a plain number,
  // although token.d.ts declares it as CanCastToArrayBuffer (generator quirk).
  decimals: 8,
  ...(description === undefined ? {} : { description: bytes(description) }),
});

test("struct has no header: 48 bytes", () => {
  const out = hex(SerializeTokenCell(cell(0x11, 1000)));
  assert.equal(out, "11".repeat(32) + "e8030000000000000000000000000000");
});

test("fixvec is count then items", () => {
  assert.equal(hex(SerializeBytes(bytes("Demo"))), "0400000044656d6f");
  const cells = hex(SerializeTokenCellVec([cell(0x11, 1), cell(0x22, 2)]));
  assert.equal(cells.length / 2, 4 + 2 * 48);
  assert.equal(cells.slice(0, 8), "02000000");
});

test("option is zero bytes or the item", () => {
  assert.equal(SerializeBytesOpt(undefined).byteLength, 0);
  assert.equal(hex(SerializeBytesOpt(bytes("hi"))), "020000006869");
});

test("table has header and offsets", () => {
  const out = hex(SerializeTokenMetadata(metadata()));
  assert.equal(
    out,
    "24000000" + // total size = 36
      "14000000" + // offset of name = 20
      "1c000000" + // offset of symbol = 28
      "23000000" + // offset of decimals = 35
      "24000000" + // offset of description = 36 (empty option)
      "0400000044656d6f" + // "Demo"
      "03000000444d4f" + // "DMO"
      "08", // decimals
  );
  // Read back through the generated class (validates the layout).
  const meta = new TokenMetadata(fromHex(out), { validate: true });
  assert.equal(hex(meta.getName().raw()), "44656d6f");
  assert.equal(meta.getDecimals(), 8);
  assert.equal(meta.getDescription().hasValue(), false);
});

test("table with Some(option)", () => {
  const out = hex(SerializeTokenMetadata(metadata("x")));
  assert.equal(out.length / 2, 41);
  assert.equal(out.slice(0, 8), "29000000");
});

test("dynvec has offsets", () => {
  const out = hex(SerializeTokenMetadataVec([metadata(), metadata()]));
  assert.equal(out.length / 2, 84);
  assert.equal(out.slice(0, 24), "54000000" + "0c000000" + "30000000");
});

test("union is id then item", () => {
  const burn = hex(SerializeTokenAction({ type: "Burn", value: { amount: uint128(5) } }));
  assert.equal(burn, "01000000" + "05000000000000000000000000000000");

  const mint = hex(
    SerializeTokenAction({
      type: "Mint",
      value: { to_lock_hash: byte32(0xaa), amount: uint128(7) },
    }),
  );
  assert.equal(mint.slice(0, 8), "00000000");
  assert.equal(mint.length / 2, 4 + 48);
  const action = new TokenAction(fromHex(mint), { validate: true });
  assert.equal(action.unionType(), "Mint");
});

test("malformed data is rejected", () => {
  const good = hex(SerializeTokenMetadata(metadata()));
  assert.throws(() => new TokenMetadata(fromHex(good.slice(0, -2)), { validate: true }));
  assert.throws(() => new TokenMetadata(fromHex(good + "00"), { validate: true }));
  assert.throws(() => new TokenAction(fromHex("09000000" + "05000000000000000000000000000000"), { validate: true }));
});
