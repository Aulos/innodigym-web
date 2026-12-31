/**
 * Transport-agnostic async client for Innodigym P1 smart gyms.
 *
 * Works over any `BleTransport` (browser Web Bluetooth via `WebBluetoothTransport`,
 * or a test harness). Enforces strict safety guards on weight/load operations.
 */
import {
  type DeviceFamily,
  type EquipmentInfo,
  type Telemetry,
  type TelemetryDict,
  FrameExtractor,
  MODE_CHAIN,
  MODE_ECCENTRIC,
  MODE_SPEED,
  MODE_STANDARD,
  cmdEquipmentInfo,
  cmdOutage,
  cmdStatus,
  cmdTelemetry,
  cmdUnload,
  cmdVolumeQuery,
  cmdVolumeSet,
  cmdWeightMode,
  decode,
  familyForDeviceType,
  hexOf,
  parseEquipmentInfo,
  parseTelemetry,
  telemetryToDict,
  unescapeFrame,
} from "./protocol.js";

export interface BleTransport {
  readonly deviceId: string;
  readonly deviceName: string;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  isConnected(): boolean;
  startNotifications(cb: (data: Uint8Array) => void): Promise<void>;
  stopNotifications?(): Promise<void>;
  writeWithoutResponse(data: Uint8Array): Promise<void>;
  readFirmware?(): Promise<string>;
  setOnDisconnect?(cb: () => void): void;
}

export interface InnodigymClientOptions {
  nameHint?: string;
  allowLoad?: boolean;
  forceLimits?: boolean;
  hardMaxKg?: number;
  writeMinIntervalMs?: number;
  onTelemetry?: (tel: Telemetry, dict: TelemetryDict) => void;
  onButtonEvent?: (payload: Uint8Array) => void;
  onAck?: (payload: Uint8Array) => void;
  onInfo?: (info: EquipmentInfo) => void;
  onDisconnected?: () => void;
}

interface PendingRequest {
  matches: (p: Uint8Array) => boolean;
  resolve: (p: Uint8Array) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const monoSec = () =>
  (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now()) / 1000;

export const VOLUME_MIN = 0;
export const VOLUME_MAX = 10;

const MODE_BYTE_TO_NAME: Record<number, string> = {
  [MODE_STANDARD]: "standard",
  [MODE_ECCENTRIC]: "eccentric",
  [MODE_CHAIN]: "chain",
  [MODE_SPEED]: "speed",
};

export class InnodigymClient {
  readonly transport: BleTransport;
  readonly nameHint: string;
  allowLoad: boolean;
  forceLimits: boolean;
  readonly hardMaxKg: number;
  readonly writeMinIntervalMs: number;
  readonly onTelemetry?: InnodigymClientOptions["onTelemetry"];
  readonly onButtonEvent?: InnodigymClientOptions["onButtonEvent"];
  readonly onAck?: InnodigymClientOptions["onAck"];
  readonly onInfo?: InnodigymClientOptions["onInfo"];
  readonly onDisconnected?: InnodigymClientOptions["onDisconnected"];

  equipmentInfo: EquipmentInfo | null = null;
  family: DeviceFamily = "p1";
  modelLabel: string;
  radioFw = "";

  lastTelemetry: Telemetry | null = null;
  /** Monotonic seconds timestamp of last telemetry (use `telemetryAgeS` for age). */
  lastTelemetryMono = 0;
  lastStatus: Uint8Array | null = null;
  lastAck: Uint8Array | null = null;
  volume: number | null = null;
  buttonLoaded: boolean | null = null;
  private btnHintVal: boolean | null = null;
  private btnHintTs = 0;
  receivedFrames = 0;
  badFrames = 0;

  private extractor = new FrameExtractor();
  private pending: PendingRequest[] = [];
  private writeChain: Promise<void> = Promise.resolve();
  private lastWriteMono = -10;
  private closed = false;

  constructor(transport: BleTransport, opts: InnodigymClientOptions = {}) {
    this.transport = transport;
    this.nameHint = opts.nameHint || transport.deviceName || "";
    this.allowLoad = opts.allowLoad ?? false;
    this.forceLimits = opts.forceLimits ?? false;
    this.hardMaxKg = opts.hardMaxKg ?? 75;
    this.writeMinIntervalMs = opts.writeMinIntervalMs ?? 50;
    this.modelLabel = this.nameHint || "Innodigym P1";
    this.onTelemetry = opts.onTelemetry;
    this.onButtonEvent = opts.onButtonEvent;
    this.onAck = opts.onAck;
    this.onInfo = opts.onInfo;
    this.onDisconnected = opts.onDisconnected;
  }

  get isConnected(): boolean {
    return !this.closed && this.transport.isConnected();
  }

  get isLoaded(): boolean | null {
    if (this.buttonLoaded !== null) return this.buttonLoaded;
    if (this.lastTelemetry) return this.lastTelemetry.loadedAny;
    return null;
  }

  telemetryAgeS(): number | null {
    if (!this.lastTelemetry || this.lastTelemetryMono <= 0) return null;
    return Math.max(0, Math.round((monoSec() - this.lastTelemetryMono) * 100) / 100);
  }

  async connect(): Promise<void> {
    this.closed = false;
    this.transport.setOnDisconnect?.(() => this._handleTransportDisconnect());
    await this.transport.connect();
    await this.transport.startNotifications((data) => this._onNotify(data));
    try {
      await this.getEquipmentInfo();
    } catch {
      // Equipment info can retry later via getEquipmentInfo() / pollTelemetry().
    }
    if (this.transport.readFirmware) {
      try {
        this.radioFw = await this.transport.readFirmware();
      } catch {
        this.radioFw = "";
      }
    }
  }

  async disconnect(): Promise<void> {
    this.closed = true;
    this._rejectAllPending(new Error("Client disconnected"));
    if (this.transport.stopNotifications) {
      try {
        await this.transport.stopNotifications();
      } catch {
        /* ignore */
      }
    }
    await this.transport.disconnect();
  }

  private _handleTransportDisconnect(): void {
    this.closed = true;
    this._rejectAllPending(new Error("BLE link disconnected"));
    this.onDisconnected?.();
  }

  private _rejectAllPending(err: Error): void {
    const list = this.pending.splice(0);
    for (const p of list) {
      clearTimeout(p.timer);
      p.reject(err);
    }
  }

  private _removePending(entry: PendingRequest): void {
    const i = this.pending.indexOf(entry);
    if (i !== -1) this.pending.splice(i, 1);
    clearTimeout(entry.timer);
  }

  private _onNotify(data: Uint8Array): void {
    for (const wire of this.extractor.push(data)) {
      this.receivedFrames++;
      let F: Uint8Array;
      try {
        F = unescapeFrame(wire);
      } catch {
        this.badFrames++;
        continue;
      }
      this._handleUnescaped(F);
    }
  }

  private _handleUnescaped(F: Uint8Array): void {
    if (F.length < 7) return;
    const P = F.slice(3, F.length - 3);
    if (P.length === 0) return;

    for (let i = 0; i < this.pending.length; i++) {
      const entry = this.pending[i];
      if (entry.matches(P)) {
        this._removePending(entry);
        entry.resolve(P);
        break;
      }
    }

    const k1 = P[0];
    const k2 = P.length > 1 ? P[1] : -1;
    if (k1 === 0x01 && P.length >= 14) {
      try {
        const info = parseEquipmentInfo(P);
        this.equipmentInfo = info;
        const hint = familyForDeviceType(info.deviceType, this.nameHint);
        this.family = hint.family;
        this.modelLabel = hint.label;
        this.onInfo?.(info);
      } catch {
        /* malformed info frame ignored */
      }
    } else if (k1 === 0x09 && k2 === 0x04 && P.length >= 34) {
      const pv = this.equipmentInfo ? this.equipmentInfo.protocolVersion : 6;
      const tel = parseTelemetry(P, pv);
      this._applyTelemetry(tel);
      this.onTelemetry?.(tel, telemetryToDict(tel));
    } else if (k1 === 0x09 && k2 === 0x02) {
      this.lastStatus = P;
    } else if (k1 === 0x0c && k2 === 0x09 && P.length >= 3) {
      if (P[2] === 0x03) {
        this.buttonLoaded = true;
        this.btnHintVal = true;
        this.btnHintTs = monoSec();
      } else if (P[2] === 0x02) {
        this.buttonLoaded = false;
        this.btnHintVal = false;
        this.btnHintTs = monoSec();
      }
      this.onButtonEvent?.(P);
    } else if (k1 === 0xd0) {
      this.lastAck = P;
      this.onAck?.(P);
    }
  }

  private _write(wire: Uint8Array): Promise<void> {
    const run = async (): Promise<void> => {
      if (!this.transport.isConnected()) throw new Error("Not connected to a machine.");
      const now = monoSec();
      const minIntervalS = this.writeMinIntervalMs / 1000;
      const delta = now - this.lastWriteMono;
      if (delta < minIntervalS) await sleep(Math.ceil((minIntervalS - delta) * 1000));
      await this.transport.writeWithoutResponse(wire);
      this.lastWriteMono = monoSec();
    };
    const next = this.writeChain.then(run, run);
    this.writeChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  async request(
    wire: Uint8Array,
    opts: { respKey?: [number, number | null]; timeoutMs?: number; retries?: number } = {}
  ): Promise<Uint8Array> {
    const reqP = decode(wire);
    const respKey: [number, number | null] =
      opts.respKey ?? [reqP[0], reqP.length > 1 ? reqP[1] : null];
    const timeoutMs = opts.timeoutMs ?? 2000;
    const retries = opts.retries ?? 3;

    let lastErr: Error = new Error("request timed out");
    for (let attempt = 0; attempt <= retries; attempt++) {
      let entry!: PendingRequest;
      const p = new Promise<Uint8Array>((resolve, reject) => {
        entry = {
          matches: (P: Uint8Array) =>
            P.length >= 1 &&
            P[0] === respKey[0] &&
            (respKey[1] === null || (P.length >= 2 && P[1] === respKey[1])),
          resolve,
          reject,
          timer: setTimeout(() => {
            this._removePending(entry);
            entry.reject(new Error("request timeout"));
          }, timeoutMs),
        };
        this.pending.push(entry);
      });
      try {
        await this._write(wire);
        return await p;
      } catch (e) {
        this._removePending(entry);
        const err = e as Error;
        if (err.message === "request timeout") {
          lastErr = new Error(`request ${hexOf(wire)} unanswered (${attempt + 1}/${retries + 1})`);
          continue;
        }
        throw err;
      }
    }
    throw new Error(`request ${hexOf(wire)} unanswered after ${retries + 1} attempts: ${lastErr.message}`);
  }

  async getEquipmentInfo(): Promise<EquipmentInfo> {
    if (this.equipmentInfo) return this.equipmentInfo;
    const payload = await this.request(cmdEquipmentInfo(), { respKey: [0x01, null], timeoutMs: 2000, retries: 3 });
    const info = parseEquipmentInfo(payload);
    this.equipmentInfo = info;
    const hint = familyForDeviceType(info.deviceType, this.nameHint);
    this.family = hint.family;
    this.modelLabel = hint.label;
    return info;
  }

  async getStatus(): Promise<Uint8Array> {
    return this.request(cmdStatus(), { respKey: [0x09, 0x02], timeoutMs: 2000, retries: 3 });
  }

  private _applyTelemetry(tel: Telemetry): void {
    this.lastTelemetry = tel;
    this.lastTelemetryMono = monoSec();
    if (tel.leftStateRaw === 0x02 || tel.leftStateRaw === 0x04) {
      const nowM = monoSec();
      const wireLoaded = tel.loadedAny;
      // Recent handle-button push gets a 1.5s grace window against an already in-flight stale poll:
      if (this.btnHintVal !== null && nowM - this.btnHintTs < 1.5 && wireLoaded !== this.btnHintVal) {
        this.buttonLoaded = this.btnHintVal;
      } else {
        this.btnHintVal = null;
        this.buttonLoaded = wireLoaded;
      }
    }
  }

  async pollTelemetry(timeoutMs = 1200, retries = 1): Promise<Telemetry> {
    const payload = await this.request(cmdTelemetry(), { respKey: [0x09, 0x04], timeoutMs, retries });
    // State (lastTelemetry, buttonLoaded with button-hint grace) was already applied in _handleUnescaped
    // when the notification arrived; return the parsed reply for callers awaiting the poll.
    return parseTelemetry(payload, this.equipmentInfo ? this.equipmentInfo.protocolVersion : 6);
  }

  /** Set target weight per cable and mode while UNLOADED (strict guards mirror Python client). */
  async setWeight(
    weightKg: number,
    mode: string | number = "standard",
    opts: { clamp?: boolean; forceLimits?: boolean } = {}
  ): Promise<Uint8Array> {
    if (this.family !== "p1") {
      throw new Error(`setWeight is only for P1 protocol family (detected ${this.family}, ${this.modelLabel})`);
    }
    const forceLimits = opts.forceLimits ?? this.forceLimits;
    let modeByte: number;
    if (typeof mode === "number") {
      if (!(mode in MODE_BYTE_TO_NAME)) throw new Error(`Unsupported P1 workout mode byte 0x${mode.toString(16)}`);
      modeByte = mode;
    } else {
      const m = mode.toLowerCase();
      if (m === "standard") modeByte = MODE_STANDARD;
      else if (m === "eccentric") modeByte = MODE_ECCENTRIC;
      else if (m === "chain" || m === "spring") modeByte = MODE_CHAIN;
      else if (m === "speed") modeByte = MODE_SPEED;
      else throw new Error(`Unknown mode ${JSON.stringify(mode)}. Choose standard, eccentric, chain, or speed.`);
    }

    const w = Number(weightKg);
    if (!Number.isFinite(w)) throw new Error("weight_kg must be a number");

    const info = await this.getEquipmentInfo();
    if (!this.lastTelemetry || monoSec() - this.lastTelemetryMono > 2.5) {
      try {
        await this.pollTelemetry(1500, 2);
      } catch {
        /* fall through to load-state check */
      }
    }

    const loaded = this.isLoaded;
    if (loaded === true) {
      throw new Error("Machine reports LOADED. Stop/unload via handle button before changing weight or mode.");
    }
    if (loaded === null && !forceLimits) {
      throw new Error("Load state unknown (no fresh telemetry yet). Poll telemetry or unload first.");
    }

    const minKg = info.minWeightKg;
    const maxAllowed = forceLimits ? this.hardMaxKg : Math.min(info.maxWeightKg, this.hardMaxKg);
    if (w < minKg && !forceLimits) {
      throw new Error(`weight ${w} kg below machine min_weight ${minKg} kg`);
    }
    if (w > maxAllowed) {
      if (opts.clamp) {
        return this._writeWeightClamped(modeByte, maxAllowed);
      }
      throw new Error(`weight ${w} kg above allowed ${maxAllowed} kg (device max ${info.maxWeightKg}, hard_max ${this.hardMaxKg})`);
    }
    return this._writeWeightClamped(modeByte, w);
  }

  private async _writeWeightClamped(modeByte: number, w: number): Promise<Uint8Array> {
    const wire = cmdWeightMode(modeByte, w);
    await this._write(wire);
    return wire;
  }

  async unload(): Promise<Uint8Array> {
    const wire = cmdUnload();
    await this._write(wire);
    return wire;
  }

  async loadExplicitlyConfirmed(confirm: boolean): Promise<Uint8Array> {
    if (!this.allowLoad) {
      throw new Error("Remote load is disabled (construct InnodigymClient with allowLoad: true to enable).");
    }
    if (confirm !== true) throw new Error("Explicit confirmation required (confirm === true) to apply motor resistance.");
    if (this.isLoaded) throw new Error("Machine already reports LOADED. Press Unload or release handle first.");
    if (!this.lastTelemetry || monoSec() - this.lastTelemetryMono > 5) {
      throw new Error("Refusing Load: no fresh telemetry (<5 s old). Check BLE link and retry.");
    }
    const wire = cmdOutage(true, true);
    await this._write(wire);
    return wire;
  }

  async getVolume(): Promise<number | null> {
    const P = await this.request(cmdVolumeQuery(), { respKey: [0x0c, 0x0b], timeoutMs: 1500, retries: 2 });
    if (P.length >= 3) this.volume = P[2];
    return this.volume;
  }

  async setVolume(volume: number): Promise<number | null> {
    const v = Number(volume);
    if (!Number.isInteger(v) || v < VOLUME_MIN || v > VOLUME_MAX) {
      throw new Error(`Volume must be an integer ${VOLUME_MIN}–${VOLUME_MAX} (0 = mute, 10 = max observed).`);
    }
    await this._write(cmdVolumeSet(v));
    await sleep(120);
    try {
      await this.getVolume();
    } catch {
      this.volume = v;
    }
    return this.volume;
  }

  /** Write a pre-encoded frame (advanced; validates framing/CRC before sending). */
  async writeFrame(frame: Uint8Array): Promise<void> {
    decode(frame);
    await this._write(frame);
  }
}
