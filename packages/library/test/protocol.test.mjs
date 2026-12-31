import test from "node:test";
import assert from "node:assert/strict";
import {
  bytesFromHex,
  hexOf,
  crc16,
  encode,
  decode,
  unescapeFrame,
  FrameExtractor,
  extractFramesFromNotify,
  cmdEquipmentInfo,
  cmdStatus,
  cmdTelemetry,
  cmdStandard,
  cmdEccentric,
  cmdChain,
  cmdSpeed,
  cmdGear,
  cmdOutage,
  cmdUnload,
  cmdVolumeQuery,
  cmdVolumeSet,
  cmdUnit,
  parseEquipmentInfo,
  parseTelemetry,
  telemetryToDict,
  llzSigned16Vendor,
  llzModeFromByte,
  normalizeP1Label,
  familyForDeviceType,
  MODE_STANDARD,
} from "../dist/index.js";

const JOE_CAPTURED_WIRES = [
  "F5 0A 00 05 06 00 32 1B 12 FA",
  "F5 0A 00 05 06 00 3C 1D 8F FA",
  "F5 0A 00 05 06 00 5A 84 24 FA",
  "F5 0B 00 05 06 00 64 75 F0 0C FA",
  "F5 09 00 0C 0B F0 04 01 FA",
  "F5 08 00 05 04 99 C2 FA",
  "F5 08 00 05 02 EE E2 FA",
  "F5 0A 00 05 08 00 64 05 B4 FA",
  "F5 0A 00 05 0A 00 96 99 65 FA",
  "F5 0A 00 05 0D 00 C8 BE 12 FA",
  "F5 0C 00 03 01 01 00 00 01 8D 53 FA",
  "F5 0C 00 03 01 01 00 00 00 79 3D FA",
  "F5 1F 00 01 00 1F 00 A8 5D CB 00 02 EE 00 14 0A 15 00 00 64 00 64 00 64 00 01 00 32 D7 33 FA",
  "F5 0F 00 09 02 00 00 00 01 00 00 00 41 95 FA",
  "F5 09 00 0C 0B 0A 87 10 FA",
  "F5 09 00 0E 00 F0 0C 9A FA",
  "F5 0A 00 D0 05 06 00 0A 05 FA",
  "F5 09 00 0C 09 03 67 56 FA",
  "F5 09 00 0C 09 02 93 38 FA",
  "F5 0A 00 D0 05 04 00 6F 90 FA",
  "F5 0A 00 D0 05 02 00 8F 69 FA",
  "F5 0A 00 D0 05 08 00 E0 25 FA",
  "F5 0A 00 D0 05 0A 00 85 B0 FA",
  "F5 0B 00 D0 05 0D 00 F0 00 A0 FA",
  "F5 0A 00 D0 03 01 00 4F 3D FA",
  "F5 0A 00 05 06 01 18 4D E2 FA",
  "F5 0A 00 05 06 01 2C 25 5A FA",
  "F5 0A 00 05 06 01 5E 8E 30 FA",
  "F5 0A 00 05 06 01 CC EC 72 FA",
  "F5 0B 00 05 06 01 F0 04 6A 8A FA",
];

test("all 30 captured wire frames decode and re-encode byte-for-byte", () => {
  assert.equal(JOE_CAPTURED_WIRES.length, 30);
  for (const hx of JOE_CAPTURED_WIRES) {
    const wire = bytesFromHex(hx);
    const payload = decode(wire);
    assert.deepEqual(encode(payload, true), wire, `round-trip failed for ${hx}`);
  }
});

test("known hardware command vectors", () => {
  assert.equal(hexOf(cmdEquipmentInfo()), "f5 07 00 01 26 d8 fa");
  assert.equal(hexOf(cmdStatus()), "f5 08 00 09 02 61 57 fa");
  assert.equal(hexOf(cmdTelemetry()), "f5 08 00 09 04 16 77 fa");
  assert.equal(hexOf(cmdStandard(5.0)), "f5 0a 00 05 06 00 32 1b 12 fa");
  assert.equal(hexOf(cmdStandard(30.0)), "f5 0a 00 05 06 01 2c 25 5a fa");
  assert.equal(hexOf(cmdStandard(50.0)), "f5 0b 00 05 06 01 f0 04 6a 8a fa");
  assert.equal(hexOf(cmdEccentric(10.0)), "f5 0a 00 05 08 00 64 05 b4 fa");
  assert.equal(hexOf(cmdChain(15.0)), "f5 0a 00 05 0a 00 96 99 65 fa");
  assert.equal(hexOf(cmdSpeed(20.0)), "f5 0a 00 05 0d 00 c8 be 12 fa");
  assert.equal(hexOf(cmdUnload()), "f5 08 00 05 02 ee e2 fa");
  assert.equal(hexOf(cmdVolumeQuery()), "f5 09 00 0c 0b f0 04 01 fa");
  assert.equal(hexOf(cmdUnit(true)), "f5 0c 00 03 01 01 00 00 01 8d 53 fa");
  assert.equal(hexOf(cmdUnit(false)), "f5 0c 00 03 01 01 00 00 00 79 3d fa");
});

test("load command guard requires confirmLoad=true", () => {
  assert.throws(() => cmdOutage(true, false), /confirmLoad/);
  assert.throws(() => cmdOutage(true), /confirmLoad/);
  assert.equal(hexOf(cmdOutage(true, true)), "f5 08 00 05 04 99 c2 fa");
});

test("escape boundary 0xEF vs 0xF0 and needSplit=false", () => {
  const payload = Uint8Array.of(0xf5, 0xfa, 0xf0, 0xef, 0x9c);
  const wire = encode(payload, true);
  assert.equal(hexOf(wire), "f5 0e 00 f0 05 f0 0a f0 00 ef 9c e0 74 fa");
  assert.deepEqual(decode(wire), payload);

  const noSplit = encode(Uint8Array.of(0x05, 0x06, 0x01, 0xf4), false);
  assert.equal(hexOf(noSplit), "f5 0a 00 05 06 01 f4 6a 8a fa");
  assert.deepEqual(decode(noSplit), Uint8Array.of(0x05, 0x06, 0x01, 0xf4));

  assert.equal(hexOf(cmdGear(5, "vtfit")), "f5 0a 00 05 0c 00 05 3f 61 fa");
  assert.equal(hexOf(cmdGear(2, "0.1.2")), "f5 0a 00 05 0c 00 02 bc 2f fa");
  assert.equal(hexOf(cmdVolumeSet(2, "0.1.2")), "f5 09 00 0c 0d 02 16 54 fa");
});

test("decoder accepts both firmware length conventions and rejects bad CRC/tail", () => {
  const a = "F5 0B 00 D0 05 0D 00 F0 00 A0 FA";
  const b = "F5 0A 00 D0 05 0D 00 F0 00 A0 FA";
  const expected = "f5 0a 00 d0 05 0d 00 f0 a0 fa";
  assert.equal(hexOf(unescapeFrame(bytesFromHex(a))), expected);
  assert.equal(hexOf(unescapeFrame(bytesFromHex(b))), expected);
  assert.throws(() => decode(bytesFromHex("F5 0A 00 05 06 00 33 1B 12 FA")), /CRC/);
  const bad = bytesFromHex("F5 08 00 09 04 16 77 FA");
  bad[bad.length - 1] = 0xfb;
  assert.throws(() => decode(bad));
});

test("equipment info & V6 telemetry match hardware vectors", () => {
  const info = parseEquipmentInfo(decode(bytesFromHex(JOE_CAPTURED_WIRES[12])));
  assert.equal(info.deviceType, 0x001f);
  assert.equal(info.brandCode, 0x00a8);
  assert.equal(info.deviceCode, 0x5dcb);
  assert.equal(info.maxWeightKg, 75.0);
  assert.equal(info.minWeightKg, 2.0);
  assert.equal(info.protocolVersion, 0x15);
  assert.equal(info.usesV6Telemetry, true);

  const payload = bytesFromHex("09 04 04 04 06 06 00 00 00 32 00 32 00 32 00 32 00 0d 00 15 16 12 01 89 00 02 00 13 00 00 00 35 00 00");
  assert.equal(payload.length, 34);
  const wire = encode(payload);
  assert.equal(unescapeFrame(wire).length, 40);
  const t = parseTelemetry(decode(wire), info.protocolVersion);
  assert.equal(t.leftStateRaw, 0x04);
  assert.equal(t.loadedLeft, true);
  assert.equal(t.mode, MODE_STANDARD);
  assert.equal(t.modeName, "standard");
  assert.equal(t.wireSetKgL, 5.0);
  assert.equal(t.wireSetKgR, 5.0);
  assert.equal(t.wireForceKgL, 5.0);
  assert.equal(t.wireForceKgR, 5.0);
  assert.equal(t.wireRepsL, 13);
  assert.equal(t.wireRepsR, 21);
  assert.equal(t.wirePosL, 0x0189);
  assert.equal(t.wirePosR, 2);
  assert.equal(t.leftFrequency, 22);
  assert.equal(t.rightFrequency, 18);
  assert.equal(t.velocity15f, 53);
  assert.equal(t.setWeightLTenths153, 50);

  const d = telemetryToDict(t);
  assert.equal(d.force_kg_l, 5.0);
  assert.equal(d.set_kg_l, 5.0);
  assert.equal(d.reps_l, 13);
  assert.equal(d.mode, "standard");
});

test("right load state P[3] parsed for V6 and loadedAny covers both motors", () => {
  const base = bytesFromHex("09 04 04 04 06 06 00 00 00 32 00 32 00 32 00 32 00 0d 00 15 16 12 01 89 00 02 00 13 00 00 00 35 00 00");
  const rightLoaded = base.slice();
  rightLoaded[2] = 0x02; // left unloaded
  rightLoaded[3] = 0x04; // right loaded
  const t1 = parseTelemetry(rightLoaded, 21);
  assert.equal(t1.rightStateRaw, 0x04);
  assert.equal(t1.loadedAny, true);
  assert.equal(telemetryToDict(t1).loaded, true);
  assert.equal(telemetryToDict(t1).state_raw_r, 0x04);

  const bothUnloaded = base.slice();
  bothUnloaded[2] = 0x02;
  bothUnloaded[3] = 0x02;
  const t2 = parseTelemetry(bothUnloaded, 21);
  assert.equal(t2.rightStateRaw, 0x02);
  assert.equal(t2.loadedAny, false);

  // Legacy (<=5) never exposes P[3] as right state:
  const t3 = parseTelemetry(bothUnloaded, 5);
  assert.equal(t3.rightStateRaw, null);
  assert.equal(t3.loadedAny, false);
});

test("vendor one's-complement signed velocity quirk & mode map", () => {
  assert.equal(llzSigned16Vendor(0x0035), 53);
  assert.equal(llzSigned16Vendor(0x7fff), 32767);
  assert.equal(llzSigned16Vendor(0x8000), -32767);
  assert.equal(llzSigned16Vendor(0xffff), 0);
  assert.equal(llzSigned16Vendor(0xff9c), -99);
  assert.equal(llzModeFromByte(0x08), 0x08);
  assert.equal(llzModeFromByte(0x99), MODE_STANDARD);
});

test("family/model label helpers", () => {
  assert.equal(normalizeP1Label("P1 PLUS"), "P1 Plus");
  assert.deepEqual(familyForDeviceType(0x1f, "P1 Plus"), { family: "p1", label: "P1 Plus", deviceTypeWord: 31 });
  assert.equal(familyForDeviceType(0x1f, "P1 Plus").label, "P1 Plus");
  assert.equal(familyForDeviceType(0x23, "OMNI").family, "omni");
});

test("FrameExtractor handles garbage prefix, coalesced and partial chunks", () => {
  const f1 = cmdStandard(5);
  const f2 = cmdTelemetry();
  const both = new Uint8Array(f1.length + f2.length);
  both.set(f1, 0);
  both.set(f2, f1.length);
  const withGarbage = new Uint8Array(both.length + 3);
  withGarbage.set([0x99, 0x88, 0x77], 0);
  withGarbage.set(both, 3);

  const ext = new FrameExtractor();
  const got = [];
  for (let i = 0; i < withGarbage.length; i += 3) {
    got.push(...ext.push(withGarbage.slice(i, i + 3)));
  }
  assert.equal(got.length, 2);
  assert.equal(hexOf(got[0]), hexOf(f1));
  assert.equal(hexOf(got[1]), hexOf(f2));

  const single = extractFramesFromNotify(Array.from(f1).concat([0xf5, 0x08, 0x00]));
  assert.equal(single.frames.length, 1);
  assert.deepEqual(single.rest, [0xf5, 0x08, 0x00]);
});
