import test from "node:test";
import assert from "node:assert/strict";
import { crc32, createZip, readZip, isSafeZipEntryName } from "../dist/index.js";

test("CRC32 known standard vector", () => {
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
  assert.equal(crc32(new Uint8Array(0)), 0);
});

test("ZIP round-trip of binary, repetitive compressible data and UTF-8 names", async () => {
  const enc = new TextEncoder();
  const randomBin = new Uint8Array(8192);
  for (let i = 0; i < randomBin.length; i++) randomBin[i] = (i * 73 + 19) & 0xff;
  const repetitive = enc.encode("workout-plan-data ".repeat(2000));

  const zip = await createZip([
    { name: "workouts.json", data: enc.encode(JSON.stringify({ format: "innodigym-workouts", version: 1 })) },
    { name: "images/animated.svg", data: repetitive },
    { name: "images/blob.bin", data: randomBin },
    { name: "images/unicode-ąć.txt", data: enc.encode("żółć") },
    { name: "tiny.txt", data: enc.encode("x") },
  ]);
  assert.equal(zip[0], 0x50);
  assert.equal(zip[1], 0x4b);

  const back = await readZip(zip);
  assert.equal(back.size, 5);
  assert.deepEqual(back.get("images/blob.bin"), randomBin);
  assert.deepEqual(back.get("images/animated.svg"), repetitive);
  assert.equal(new TextDecoder().decode(back.get("tiny.txt")), "x");
  assert.equal(new TextDecoder().decode(back.get("images/unicode-ąć.txt")), "żółć");
});

test("ZIP safety: path traversal, CRC corruption, uncompressed size limits", async () => {
  await assert.rejects(() => createZip([{ name: "../evil.json", data: new Uint8Array(1) }]), /Unsafe/);
  assert.equal(isSafeZipEntryName("../evil"), false);
  assert.equal(isSafeZipEntryName("images/a.png"), true);

  const zip = await createZip([{ name: "a.txt", data: new TextEncoder().encode("hello world ".repeat(100)) }]);
  await assert.rejects(() => readZip(zip, { maxUncompressedBytes: 100 }), /limit/);
  await assert.rejects(() => readZip(zip, { maxEntries: 0 }), /Too many/);

  // Find "hello world" bytes and flip one byte in compressed/stored data -> CRC or inflate failure:
  const tampered = zip.slice();
  tampered[tampered.length - 80] ^= 0xff;
  await assert.rejects(() => readZip(tampered));

  await assert.rejects(() => readZip(new TextEncoder().encode("not a zip file at all")), /ZIP/);
});
