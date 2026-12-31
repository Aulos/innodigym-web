import test from "node:test";
import assert from "node:assert/strict";
import { InnodigymClient, FrameExtractor, encode, decode, hexOf, bytesFromHex } from "../dist/index.js";

class FakeP1Transport {
  constructor({ name = "P1 Plus", dropFirstTelemetry = 0, splitWrites = false } = {}) {
    this.deviceId = "fake-device-001";
    this.deviceName = name;
    this.name = name;
    this.connected = false;
    this.cb = null;
    this.onDisc = null;
    this.extractor = new FrameExtractor();
    this.loaded = false;
    this.setTenths = 30;
    this.modeByte = 0x06;
    this.repsL = 0;
    this.repsR = 0;
    this.volume = 2;
    this.writtenHex = [];
    this.dropFirstTelemetry = dropFirstTelemetry;
    this.splitWrites = splitWrites;
  }

  async connect() { this.connected = true; }
  async disconnect() { this.connected = false; }
  isConnected() { return this.connected; }
  setOnDisconnect(cb) { this.onDisc = cb; }
  async startNotifications(cb) { this.cb = cb; }
  async stopNotifications() { this.cb = null; }

  emit(payload) {
    if (!this.cb || !this.connected) return;
    const wire = encode(payload);
    if (this.splitWrites) {
      for (let i = 0; i < wire.length; i += 4) this.cb(wire.slice(i, i + 4));
    } else {
      this.cb(wire);
    }
  }

  pushButton(stateByte) {
    this.loaded = stateByte === 0x03;
    this.emit(Uint8Array.of(0x0c, 0x09, stateByte));
  }

  telemetryPayload() {
    const b = new Uint8Array(34);
    b[0] = 0x09; b[1] = 0x04;
    b[2] = this.loaded ? 0x04 : 0x02; b[3] = b[2];
    b[4] = this.modeByte; b[5] = this.modeByte;
    b[8] = (this.setTenths >> 8) & 0xff; b[9] = this.setTenths & 0xff;
    b[10] = (this.setTenths >> 8) & 0xff; b[11] = this.setTenths & 0xff;
    const fl = this.loaded ? Math.round(this.setTenths * 0.8) : 25;
    b[12] = (fl >> 8) & 0xff; b[13] = fl & 0xff;
    b[14] = (fl >> 8) & 0xff; b[15] = fl & 0xff;
    b[16] = (this.repsL >> 8) & 0xff; b[17] = this.repsL & 0xff;
    b[18] = (this.repsR >> 8) & 0xff; b[19] = this.repsR & 0xff;
    return b;
  }

  async writeWithoutResponse(wireBytes) {
    assert.equal(this.connected, true);
    this.writtenHex.push(hexOf(wireBytes));
    const pl = decode(wireBytes);
    if (pl[0] === 0x01) {
      // info: deviceType 0x001F, brand 0x00A8, code 0x5DD9, max 450 tenths (45kg), min 30 (3kg), pv 21
      this.emit(bytesFromHex("01 00 1F 00 A8 5D D9 00 01 C2 00 1E 0A 15 00 00 64 00 64 00 64 00 01 00 32"));
    } else if (pl[0] === 0x09 && pl[1] === 0x04) {
      if (this.dropFirstTelemetry > 0) { this.dropFirstTelemetry--; return; }
      this.emit(this.telemetryPayload());
    } else if (pl[0] === 0x05 && pl[1] === 0x02) {
      this.loaded = false;
      this.emit(Uint8Array.of(0xd0, 0x05, 0x02, 0x00));
    } else if (pl[0] === 0x05 && pl[1] === 0x04) {
      this.loaded = true;
      this.emit(Uint8Array.of(0xd0, 0x05, 0x04, 0x00));
    } else if (pl[0] === 0x05) {
      this.modeByte = pl[1];
      this.setTenths = (pl[2] << 8) | pl[3];
      this.emit(Uint8Array.of(0xd0, pl[0], pl[1], 0x00));
    } else if (pl[0] === 0x0c && pl[1] === 0x0b) {
      this.emit(Uint8Array.of(0x0c, 0x0b, this.volume));
    } else if (pl[0] === 0x0c && pl[1] === 0x0d) {
      this.volume = pl[2];
    }
  }

  async readFirmware() { return "WLT3266_R22_TEST"; }

  simulateBleDrop() {
    this.connected = false;
    this.onDisc?.();
  }
}

test("client connects, parses info & radio FW, splits notifications across chunks", async () => {
  const fake = new FakeP1Transport({ splitWrites: true });
  const client = new InnodigymClient(fake, { nameHint: "P1 Plus", writeMinIntervalMs: 0 });
  await client.connect();
  assert.equal(client.isConnected, true);
  assert.equal(client.family, "p1");
  assert.equal(client.modelLabel, "P1 Plus");
  assert.equal(client.equipmentInfo.minWeightKg, 3);
  assert.equal(client.equipmentInfo.maxWeightKg, 45);
  assert.equal(client.radioFw, "WLT3266_R22_TEST");
  await client.pollTelemetry();
  assert.equal(client.isLoaded, false);
  await client.disconnect();
  assert.equal(client.isConnected, false);
});

test("setWeight builds exact wire frame and enforces safety guards", async () => {
  const fake = new FakeP1Transport();
  const client = new InnodigymClient(fake, { writeMinIntervalMs: 0 });
  await client.connect();

  const before = fake.writtenHex.length;
  await client.setWeight(5.0, "standard");
  assert.ok(fake.writtenHex.slice(before).includes("f5 0a 00 05 06 00 32 1b 12 fa"), "expected exact 5kg standard wire frame in written frames");

  // Below min (3 kg machine min):
  await assert.rejects(() => client.setWeight(2.0, "standard"), /below machine min/);
  // Above device max (45 kg):
  await assert.rejects(() => client.setWeight(46, "standard"), /above allowed/);
  // Unknown mode:
  await assert.rejects(() => client.setWeight(5, "turbo"), /Unknown mode/);

  // Loaded refusal:
  fake.loaded = true;
  await client.pollTelemetry();
  assert.equal(client.isLoaded, true);
  await assert.rejects(() => client.setWeight(8, "standard"), /LOADED/);

  // Unload is sent; load state updates from the next telemetry reply, then setWeight is allowed again:
  await client.unload();
  await client.pollTelemetry();
  assert.equal(client.isLoaded, false);
  await client.setWeight(8, "eccentric");
  assert.equal(fake.modeByte, 0x08);
  assert.equal(fake.setTenths, 80);
});

test("unknown load state refuses weight changes unless forceLimits", async () => {
  // Transport that answers info but never answers telemetry:
  const fake = new FakeP1Transport();
  const orig = fake.writeWithoutResponse.bind(fake);
  fake.writeWithoutResponse = async (b) => {
    const p = decode(b);
    if (p[0] === 0x09 && p[1] === 0x04) return; // drop telemetry
    return orig(b);
  };
  const client = new InnodigymClient(fake, { writeMinIntervalMs: 0 });
  await client.connect();
  await assert.rejects(() => client.setWeight(5, "standard"), /Load state unknown|unanswered/);
  await assert.rejects(() => client.setWeight(5, "standard"), /Load state unknown/);
});

test("remote load requires allowLoad option + confirm=true + fresh telemetry + unloaded", async () => {
  const fake = new FakeP1Transport();
  const client = new InnodigymClient(fake, { writeMinIntervalMs: 0 });
  await client.connect();
  await client.pollTelemetry();
  await assert.rejects(() => client.loadExplicitlyConfirmed(true), /allowLoad/);

  client.allowLoad = true;
  await assert.rejects(() => client.loadExplicitlyConfirmed(false), /confirm/);
  await client.loadExplicitlyConfirmed(true);
  await client.pollTelemetry();
  assert.equal(client.isLoaded, true);
  // Already loaded -> refuse repeat load
  await assert.rejects(() => client.loadExplicitlyConfirmed(true), /already reports LOADED/);
});

test("button events 0C 09 flip isLoaded and dropped replies trigger retry", async () => {
  const fake = new FakeP1Transport({ dropFirstTelemetry: 1 });
  let buttonEvents = 0;
  const client = new InnodigymClient(fake, { writeMinIntervalMs: 0, onButtonEvent: () => buttonEvents++ });
  await client.connect();
  const tel = await client.pollTelemetry(300, 2); // first dropped, retry succeeds
  assert.equal(tel.wireSetKgL, 3.0);

  fake.pushButton(3);
  assert.equal(client.isLoaded, true);
  assert.equal(buttonEvents, 1);
  fake.pushButton(2);
  assert.equal(client.isLoaded, false);
  assert.equal(buttonEvents, 2);
});

test("right state byte loads machine and button push hint survives stale in-flight poll", async () => {
  const fake = new FakeP1Transport();
  const client = new InnodigymClient(fake, { writeMinIntervalMs: 0 });
  await client.connect();

  const pl = fake.telemetryPayload();
  pl[2] = 0x02; // left unloaded
  pl[3] = 0x04; // right loaded
  fake.emit(pl);
  assert.equal(client.lastTelemetry.rightStateRaw, 0x04);
  assert.equal(client.isLoaded, true);

  // Handle-button LOAD push followed by a slightly stale telemetry frame (both unloaded):
  fake.pushButton(3);
  assert.equal(client.isLoaded, true);
  const stale = fake.telemetryPayload();
  stale[2] = stale[3] = 0x02;
  fake.emit(stale);
  assert.equal(client.isLoaded, true, "button hint must win within 1.5s grace window");

  // Fresh telemetry confirming loaded clears the hint:
  const freshLoaded = fake.telemetryPayload();
  freshLoaded[3] = 0x04;
  fake.emit(freshLoaded);
  assert.equal(client.isLoaded, true);
  fake.emit(stale);
  assert.equal(client.isLoaded, false);
});

test("volume get/set with 0–10 bounds and transport disconnect rejects pending", async () => {
  const fake = new FakeP1Transport();
  let disconnected = 0;
  const client = new InnodigymClient(fake, { writeMinIntervalMs: 0, onDisconnected: () => disconnected++ });
  await client.connect();
  assert.equal(await client.getVolume(), 2);
  assert.equal(await client.setVolume(7), 7);
  await assert.rejects(() => client.setVolume(11), /Volume must be/);
  fake.simulateBleDrop();
  assert.equal(disconnected, 1);
  assert.equal(client.isConnected, false);
});
