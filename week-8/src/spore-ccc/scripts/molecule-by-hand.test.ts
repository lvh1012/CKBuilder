// The hand decoder of lib.ts against hand-built Molecule bytes (Week 6 layout) and against CCC's codec.
import test from "node:test";
import assert from "node:assert/strict";
import { ccc } from "@ckb-ccc/core";
import { packRawSporeData } from "@ckb-ccc/spore/advanced";
import { decodeSporeDataByHand } from "../lib";

const utf8 = (s: string) => ccc.hexFrom(ccc.bytesFrom(s, "utf8")).slice(2);

test("text/plain 'hi', no cluster, built by hand", () => {
  // total 36 | offsets 16, 30, 36 | Bytes("text/plain") = 0a000000 + 10 bytes | Bytes("hi") = 02000000 6869 | None = 0 bytes
  const hex =
    "0x" + "24000000" + "10000000" + "1e000000" + "24000000" + "0a000000" + utf8("text/plain") + "02000000" + utf8("hi");
  const d = decodeSporeDataByHand(hex);
  assert.equal(d.totalSize, 36);
  assert.deepEqual(d.offsets, [16, 30, 36]);
  assert.equal(d.contentType, "text/plain");
  assert.equal(ccc.hexFrom(d.content), "0x6869");
  assert.equal(d.clusterId, undefined);
  assert.deepEqual(d.fieldSizes, [14, 6, 0]); // the option is None: 0 bytes
  // and CCC encodes the same value to the same bytes
  assert.equal(
    ccc.hexFrom(packRawSporeData({ contentType: "text/plain", content: ccc.bytesFrom("hi", "utf8") })),
    hex,
  );
});

test("with a 32-byte cluster id: Some(Bytes) = 4 + 32 bytes", () => {
  const id = "ab".repeat(32);
  const hex =
    "0x" + "48000000" + "10000000" + "1e000000" + "24000000" + "0a000000" + utf8("text/plain") + "02000000" + utf8("hi") + "20000000" + id;
  const d = decodeSporeDataByHand(hex);
  assert.equal(d.totalSize, 72);
  assert.equal(d.clusterId, "0x" + id);
  assert.deepEqual(d.fieldSizes, [14, 6, 36]);
  assert.equal(
    ccc.hexFrom(packRawSporeData({ contentType: "text/plain", content: ccc.bytesFrom("hi", "utf8"), clusterId: "0x" + id })),
    hex,
  );
});

test("agrees with CCC on a larger value (an SVG-sized content)", () => {
  const content = new Uint8Array(773).map((_, i) => i % 251);
  const packed = packRawSporeData({ contentType: "image/svg+xml", content });
  const d = decodeSporeDataByHand(packed);
  assert.equal(packed.length, 810); // 16 header + (4 + 13) + (4 + 773), the SVG of this week
  assert.deepEqual(d.offsets, [16, 33, 810]);
  assert.equal(d.offsets[2], d.totalSize); // None: the third offset equals the total size
  assert.deepEqual([...d.content], [...content]);
});

test("malformed data is rejected, like the Week 6 canonical-form tests", () => {
  const good = packRawSporeData({ contentType: "text/plain", content: ccc.bytesFrom("hi", "utf8") });
  assert.throws(() => decodeSporeDataByHand(good.subarray(0, good.length - 1)), /total size/); // one byte less
  assert.throws(() => decodeSporeDataByHand(new Uint8Array([...good, 0])), /total size/); // one byte more
  const badOffset = new Uint8Array(good);
  badOffset[4] = 20; // first offset must equal the header size 16
  assert.throws(() => decodeSporeDataByHand(badOffset), /first offset/);
  const badLen = new Uint8Array(good);
  badLen[16] = 0xff; // content_type says 255 bytes, the field has 10
  assert.throws(() => decodeSporeDataByHand(badLen), /header says/);
  assert.throws(() => decodeSporeDataByHand("0x"), /need 4 bytes/);
});
