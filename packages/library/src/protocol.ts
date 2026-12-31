/**
 * Innodigym P1 wire protocol: GATT UUIDs, CRC-16 framing & escaping, safe command builders,
 * and equipment-info / telemetry decoders.
 *
 * Safety:
 *  - Command builders never produce a Load (`05 04`) frame unless BOTH `load=true` and `confirmLoad=true`.
 *  - OTA/bootloader and device-binding/recode commands are intentionally not implemented.
 */

export const GATT_SERVICE_SHORT = "fff0";
export const GATT_NOTIFY_SHORT = "fff1";
export const GATT_WRITE_SHORT = "fff2";
export const GATT_RADIO_FW_SHORT = "fff3";

export function fullUuid16(shortHex: string): string {
  const s = shortHex.toLowerCase();
  return s.length === 4 ? `0000${s}-0000-1000-8000-00805f9b34fb` : s;
}

export const SERVICE_UUID = fullUuid16(GATT_SERVICE_SHORT);
export const NOTIFY_UUID = fullUuid16(GATT_NOTIFY_SHORT);
export const WRITE_UUID = fullUuid16(GATT_WRITE_SHORT);
export const RADIO_FW_UUID = fullUuid16(GATT_RADIO_FW_SHORT);

export const MODE_STANDARD = 0x06;
export const MODE_ECCENTRIC = 0x08;
export const MODE_CHAIN = 0x0a;
export const MODE_GEAR = 0x0c;
export const MODE_SPEED = 0x0d;

export const MODE_NAMES: Record<number, string> = {
  [MODE_STANDARD]: "standard",
  [MODE_ECCENTRIC]: "eccentric",
  [MODE_CHAIN]: "chain",
  [MODE_GEAR]: "gear",
  [MODE_SPEED]: "speed",
};

export const WORKOUT_MODES = ["standard", "eccentric", "chain", "speed"] as const;
export type WorkoutMode = (typeof WORKOUT_MODES)[number];

export const COMPANY_IDS = [0x912f, 0xcb90] as const;
export const P1_PLUS_ADVERTISED_NAME = "P1 Plus";
export const POWER_MODEL_DEVICE_TYPES = new Set([30, 31, 32, 33]);

export type DeviceFamily = "p1" | "omni" | "unknown";

export function hexOf(bytes: Uint8Array, sep = " "): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(sep);
}

export function bytesFromHex(hex: string): Uint8Array {
  const clean = hex.replace(/0x/gi, "").replace(/[^0-9a-fA-F]/g, "");
  if (clean.length % 2 !== 0) throw new Error(`Invalid hex string length: ${hex}`);
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function be16(b: ArrayLike<number>, i: number): number {
  return ((b[i] & 0xff) << 8) | (b[i + 1] & 0xff);
}

export function llzModeFromByte(b: number): number {
  return b in MODE_NAMES ? b : MODE_STANDARD;
}

export function llzSigned16Vendor(u: number): number {
  return u <= 0x7fff ? u : u - 65535;
}

// ---------------------------------------------------------------------------
// Framing: CRC-16, escaping, encoding, decoding, stream reassembly
// ---------------------------------------------------------------------------
export const HEAD = 0xf5;
export const TAIL = 0xfa;
export const ESC = 0xf0;
export const CRC_POLY_REFLECTED = 0xa327;

export function crc16(data: ArrayLike<number>): number {
  let crc = 0xffff;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i] & 0xff;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 1 ? (crc >> 1) ^ CRC_POLY_REFLECTED : crc >> 1;
      crc &= 0xffff;
    }
  }
  return crc & 0xffff;
}

/** Frame a payload for FFF2 write-without-response (matches vendor CrcTools.encryptCmd). */
export function encode(payload: Uint8Array, needSplit = true): Uint8Array {
  const totalUnescaped = payload.length + 6;
  const L: number[] = [HEAD, totalUnescaped & 0xff, (totalUnescaped >> 8) & 0xff];
  for (const b of payload) L.push(b & 0xff);
  const crc = crc16(L);
  L.push(crc & 0xff, (crc >> 8) & 0xff, TAIL);

  let out: number[];
  if (needSplit) {
    out = [];
    for (let i = 0; i < L.length; i++) {
      const b = L[i];
      if (i === 0 || i === L.length - 1 || (b >> 4) !== 0xf) {
        out.push(b);
      } else {
        out.push(ESC, b & 0x0f);
      }
    }
  } else {
    out = L.slice();
  }
  if (out.length > 255) throw new Error("frame length exceeds vendor single-byte length implementation");
  out[1] = out.length & 0xff;
  return Uint8Array.from(out);
}

/** Unescape one on-wire F5..FA frame into F (F5..FA) and verify CRC-16. */
export function unescapeFrame(wire: Uint8Array): Uint8Array {
  const w = wire;
  if (w.length < 7 || w[0] !== HEAD || w[w.length - 1] !== TAIL) {
    throw new Error(`not an F5..FA frame of >=7 bytes: ${hexOf(w)}`);
  }
  const body: number[] = [];
  let i = 2;
  while (i < w.length - 1) {
    const cur = w[i];
    if (i + 1 < w.length - 1) {
      const nxt = w[i + 1];
      if (cur === ESC && nxt < 0xf0) {
        body.push(cur | nxt);
        i += 2;
        continue;
      }
    }
    body.push(cur);
    i++;
  }
  body.push(w[w.length - 1]);
  body.unshift(w[0]);
  const unescapedTotalLen = body.length + 1;
  body.splice(1, 0, unescapedTotalLen & 0xff);
  const F = body;

  if (F.length < 7) throw new Error("unescaped frame too short");
  const expectedCrc = (F[F.length - 3] & 0xff) | ((F[F.length - 2] & 0xff) << 8);
  const calcCrc = crc16(F.slice(0, F.length - 3));
  if (calcCrc !== expectedCrc) {
    throw new Error(`CRC mismatch: calc ${calcCrc.toString(16)} != frame ${expectedCrc.toString(16)}`);
  }
  return Uint8Array.from(F);
}

/** Verify CRC and return just the payload P (between length bytes and CRC bytes). */
export function decode(wire: Uint8Array): Uint8Array {
  const f = unescapeFrame(wire);
  return f.slice(3, f.length - 3);
}

/** Stateful reassembler for FFF1 notification chunks (handles split/coalesced frames). */
export class FrameExtractor {
  private buf: number[] = [];

  reset(): void {
    this.buf = [];
  }

  push(chunk: Uint8Array): Uint8Array[] {
    for (let i = 0; i < chunk.length; i++) this.buf.push(chunk[i] & 0xff);
    if (this.buf.length > 4096) this.buf.splice(0, this.buf.length - 4096);
    const frames: Uint8Array[] = [];
    for (;;) {
      const start = this.buf.indexOf(HEAD);
      if (start === -1) {
        this.buf = [];
        return frames;
      }
      if (start > 0) this.buf.splice(0, start);
      const end = this.buf.indexOf(TAIL, 1);
      if (end === -1) return frames;
      frames.push(Uint8Array.from(this.buf.slice(0, end + 1)));
      this.buf.splice(0, end + 1);
    }
  }
}

export function extractFramesFromNotify(buf: number[]): { frames: Uint8Array[]; rest: number[] } {
  const b = buf.slice();
  const frames: Uint8Array[] = [];
  for (;;) {
    const start = b.indexOf(HEAD);
    if (start === -1) return { frames, rest: [] };
    if (start > 0) b.splice(0, start);
    const end = b.indexOf(TAIL, 1);
    if (end === -1) return { frames, rest: b.slice() };
    frames.push(Uint8Array.from(b.slice(0, end + 1)));
    b.splice(0, end + 1);
  }
}

// ---------------------------------------------------------------------------
// Client -> machine command builders
// ---------------------------------------------------------------------------
export function cmdEquipmentInfo(): Uint8Array {
  return encode(Uint8Array.of(0x01));
}

export function cmdStatus(): Uint8Array {
  return encode(Uint8Array.of(0x09, 0x02));
}

export function cmdTelemetry(): Uint8Array {
  return encode(Uint8Array.of(0x09, 0x04));
}

export function modeByteFromName(mode: string): number {
  switch (mode.toLowerCase()) {
    case "standard": return MODE_STANDARD;
    case "eccentric": return MODE_ECCENTRIC;
    case "chain":
    case "spring": return MODE_CHAIN;
    case "speed": return MODE_SPEED;
    case "gear": return MODE_GEAR;
    default: throw new Error(`Unknown mode ${JSON.stringify(mode)}. Choose standard, eccentric, chain, or speed.`);
  }
}

export function cmdWeightMode(mode: number, weightKg: number): Uint8Array {
  if (mode !== MODE_STANDARD && mode !== MODE_ECCENTRIC && mode !== MODE_CHAIN && mode !== MODE_SPEED) {
    throw new Error(`use cmdGear for gear mode or a valid P1 mode; got ${mode}`);
  }
  const tenths = Math.trunc(weightKg * 10);
  if (!(tenths >= 0 && tenths <= 0xffff) || !Number.isFinite(tenths)) {
    throw new Error("weight out of 16-bit 0.1 kg range");
  }
  return encode(Uint8Array.of(0x05, mode, (tenths >> 8) & 0xff, tenths & 0xff));
}

export const cmdStandard = (kg: number) => cmdWeightMode(MODE_STANDARD, kg);
export const cmdEccentric = (kg: number) => cmdWeightMode(MODE_ECCENTRIC, kg);
export const cmdChain = (kg: number) => cmdWeightMode(MODE_CHAIN, kg);
export const cmdSpeed = (kg: number) => cmdWeightMode(MODE_SPEED, kg);

export function cmdGear(gear = 2, version: "0.1.2" | "vtfit" = "0.1.2"): Uint8Array {
  if (version === "0.1.2") return encode(Uint8Array.of(0x05, 0x0c, 0x00, 0x02));
  if (!(gear >= 0 && gear <= 0xff)) throw new Error("gear byte out of range");
  return encode(Uint8Array.of(0x05, 0x0c, 0x00, gear & 0xff));
}

/** Unload (`05 02`, default) or explicit opt-in Load (`05 04`, requires confirmLoad=true). */
export function cmdOutage(load = false, confirmLoad = false): Uint8Array {
  if (load) {
    if (confirmLoad !== true) {
      throw new Error("Load (05 04) turns motor resistance on. Refusing without confirmLoad=true.");
    }
    return encode(Uint8Array.of(0x05, 0x04));
  }
  return encode(Uint8Array.of(0x05, 0x02));
}

export function cmdUnload(): Uint8Array {
  return encode(Uint8Array.of(0x05, 0x02));
}

export function cmdVolumeQuery(): Uint8Array {
  return encode(Uint8Array.of(0x0c, 0x0b));
}

export function cmdVolumeSet(volume = 2, version: "0.1.2" | "vtfit" = "vtfit"): Uint8Array {
  if (version === "0.1.2") return encode(Uint8Array.of(0x0c, 0x0d, 0x02));
  if (!(volume >= 0 && volume <= 0xff)) throw new Error("volume byte out of range");
  return encode(Uint8Array.of(0x0c, 0x0d, volume & 0xff));
}

export function cmdUnit(pounds = false): Uint8Array {
  return encode(Uint8Array.of(0x03, 0x01, 0x01, 0x00, 0x00, pounds ? 1 : 0));
}

// ---------------------------------------------------------------------------
// Decoders
// ---------------------------------------------------------------------------
export interface EquipmentInfo {
  rawPayload: Uint8Array;
  deviceType: number;
  brandCode: number;
  deviceCode: number;
  byteP7: number;
  maxWeightTenths: number;
  minWeightTenths: number;
  byteP12: number;
  protocolVersion: number;
  maxWeightKg: number;
  minWeightKg: number;
  usesV6Telemetry: boolean;
}

export function parseEquipmentInfo(frameOrPayload: Uint8Array): EquipmentInfo {
  let b = frameOrPayload;
  if (b.length >= 4 && b[0] === HEAD) b = b.slice(3, b.length - 3);
  if (b.length < 14 || b[0] !== 0x01) {
    throw new Error(`expected equipment info payload (>=14 bytes, opcode 01), got ${hexOf(b)}`);
  }
  const maxT = be16(b, 8);
  const minT = be16(b, 10);
  const pv = b[13];
  return {
    rawPayload: Uint8Array.from(b),
    deviceType: be16(b, 1),
    brandCode: be16(b, 3),
    deviceCode: be16(b, 5),
    byteP7: b[7],
    maxWeightTenths: maxT,
    minWeightTenths: minT,
    byteP12: b[12],
    protocolVersion: pv,
    maxWeightKg: maxT / 10,
    minWeightKg: minT / 10,
    usesV6Telemetry: pv > 5,
  };
}

export interface Telemetry {
  rawPayload: Uint8Array;
  protocolVersion: number;
  leftStateRaw: number;
  rightStateRaw: number | null;
  loadedAny: boolean;
  modeByteLeft: number;
  modeByteSecondary: number;
  mode: number;
  modeName: string;
  leftCount: number;
  rightCount: number;
  leftFrequency: number;
  rightFrequency: number;
  leftLength: number;
  rightLength: number;
  field14f: number;
  leftForce15b: number;
  velocity15f: number;
  setWeightLTenths153: number | null;
  legacySlots: Record<string, number>;
  wireSetKgL: number;
  wireSetKgR: number;
  wireForceKgL: number;
  wireForceKgR: number;
  wireRepsL: number;
  wireRepsR: number;
  wirePosL: number;
  wirePosR: number;
  wireVelRawU16: number;
  loadedLeft: boolean;
}

export function parseTelemetry(frameOrPayload: Uint8Array, protocolVersion?: number | null): Telemetry {
  let b = frameOrPayload;
  if (b.length >= 4 && b[0] === HEAD) b = b.slice(3, b.length - 3);
  if (b.length < 2 || b[0] !== 0x09 || b[1] !== 0x04) {
    throw new Error(`expected 09 04 telemetry, got ${hexOf(b.slice(0, 8))}`);
  }
  const ver = protocolVersion == null ? 6 : protocolVersion;
  if (b.length < 34) throw new Error(`telemetry payload shorter than 34 bytes (${b.length})`);
  const P = b;
  const t: Telemetry = {
    rawPayload: Uint8Array.from(P),
    protocolVersion: ver,
    leftStateRaw: P[2],
    rightStateRaw: null,
    loadedAny: false,
    modeByteLeft: 0,
    modeByteSecondary: 0,
    mode: MODE_STANDARD,
    modeName: "standard",
    leftCount: be16(P, 16),
    rightCount: be16(P, 18),
    leftFrequency: 0,
    rightFrequency: 0,
    leftLength: be16(P, 22),
    rightLength: be16(P, 24),
    field14f: be16(P, 26),
    leftForce15b: be16(P, 12),
    velocity15f: llzSigned16Vendor(be16(P, 30)),
    setWeightLTenths153: null,
    legacySlots: {},
    wireSetKgL: be16(P, 8) / 10,
    wireSetKgR: be16(P, 10) / 10,
    wireForceKgL: be16(P, 12) / 10,
    wireForceKgR: be16(P, 14) / 10,
    wireRepsL: be16(P, 16),
    wireRepsR: be16(P, 18),
    wirePosL: be16(P, 22),
    wirePosR: be16(P, 24),
    wireVelRawU16: be16(P, 30),
    loadedLeft: P[2] === 0x04,
  };

  if (ver > 5 && P.length > 3 && (P[3] === 0x02 || P[3] === 0x04)) {
    t.rightStateRaw = P[3];
  }
  t.loadedAny = t.leftStateRaw === 0x04 || t.rightStateRaw === 0x04;

  if (ver > 5) {
    t.modeByteLeft = P[4];
    t.mode = llzModeFromByte(P[4]);
    t.modeName = MODE_NAMES[t.mode];
    t.modeByteSecondary = P[7];
    t.leftFrequency = P[20];
    t.rightFrequency = P[21];
    if (t.mode === MODE_STANDARD || t.mode === MODE_ECCENTRIC || t.mode === MODE_SPEED) {
      t.setWeightLTenths153 = be16(P, 8);
    }
  } else {
    t.modeByteLeft = P[4];
    t.modeByteSecondary = P[5];
    t.mode = llzModeFromByte(P[5]);
    t.modeName = MODE_NAMES[t.mode];
    t.leftLength = be16(P, 14);
    t.rightLength = be16(P, 16);
    t.field14f = be16(P, 18);
    t.leftForce15b = be16(P, 26);
    t.legacySlots = {
      slot_0x137_from_P8_9: be16(P, 8),
      slot_0x13b_from_P10_11: be16(P, 10),
      slot_0x13f_from_byte_P12: P[12],
      slot_0x143_from_byte_P13: P[13],
      slot_0x147_from_P14_15: be16(P, 14),
      slot_0x14b_from_P16_17: be16(P, 16),
      slot_0x14f_from_P18_19: be16(P, 18),
      slot_0x15b_from_P26_27: be16(P, 26),
    };
  }
  return t;
}

export interface TelemetryDict {
  loaded: boolean;
  state_raw: number;
  state_raw_r: number | null;
  mode: string;
  mode_byte: number;
  set_kg_l: number;
  set_kg_r: number;
  force_kg_l: number;
  force_kg_r: number;
  reps_l: number;
  reps_r: number;
  pos_l: number;
  pos_r: number;
  vel_signed: number;
  freq_l: number;
  freq_r: number;
  raw_hex: string;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** UI/engine-friendly dictionary (snake_case keys matching WorkoutEngine telemetry input). */
export function telemetryToDict(tel: Telemetry): TelemetryDict;
export function telemetryToDict(tel: null | undefined): Partial<TelemetryDict>;
export function telemetryToDict(tel: Telemetry | null | undefined): Partial<TelemetryDict>;
export function telemetryToDict(tel: Telemetry | null | undefined): Partial<TelemetryDict> {
  if (!tel) return {};
  return {
    loaded: tel.loadedAny,
    state_raw: tel.leftStateRaw,
    state_raw_r: tel.rightStateRaw,
    mode: tel.modeName,
    mode_byte: tel.modeByteLeft,
    set_kg_l: round2(tel.wireSetKgL),
    set_kg_r: round2(tel.wireSetKgR),
    force_kg_l: round2(tel.wireForceKgL),
    force_kg_r: round2(tel.wireForceKgR),
    reps_l: tel.wireRepsL,
    reps_r: tel.wireRepsR,
    pos_l: tel.wirePosL,
    pos_r: tel.wirePosR,
    vel_signed: tel.velocity15f,
    freq_l: tel.leftFrequency,
    freq_r: tel.rightFrequency,
    raw_hex: hexOf(tel.rawPayload),
  };
}

export function normalizeP1Label(name: string): string | null {
  const n = (name || "").trim();
  const map: Array<[string, string[]]> = [
    ["P1 Max", ["P1 MAX", "P1 Max"]],
    ["P1 Plus", ["P1 Plus", "P1 PLUS"]],
    ["P1 Lite", ["P1 Lite", "P1 LITE"]],
  ];
  for (const [canonical, variants] of map) {
    if (variants.some((v) => n.includes(v))) return canonical;
  }
  if (n.toUpperCase().startsWith("P1")) return "P1";
  return null;
}

export interface ModelHint {
  family: DeviceFamily;
  label: string;
  deviceTypeWord: number | null;
}

export function familyForDeviceType(deviceType: number, name = ""): ModelHint {
  if (deviceType === 0x23) return { family: "omni", label: "Omni / X1", deviceTypeWord: deviceType };
  if (POWER_MODEL_DEVICE_TYPES.has(deviceType)) {
    return { family: "p1", label: (name && normalizeP1Label(name)) || "P1", deviceTypeWord: deviceType };
  }
  const lbl = name ? normalizeP1Label(name) : null;
  if (lbl) return { family: "p1", label: lbl, deviceTypeWord: deviceType };
  return { family: "unknown", label: `Unknown Innodigym (type ${deviceType.toString(16)})`, deviceTypeWord: deviceType };
}
