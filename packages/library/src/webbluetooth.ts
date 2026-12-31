/**
 * Web Bluetooth GATT transport for browsers (Chrome / Edge on Android, Windows, macOS;
 * Linux Chrome with experimental-web-platform-features enabled).
 *
 * Note: `getPrimaryService` uses full 128-bit UUID strings for vendor service FFF0.
 */
import { NOTIFY_UUID, RADIO_FW_UUID, SERVICE_UUID, WRITE_UUID } from "./protocol.js";
import type { BleTransport } from "./client.js";

// Minimal structural types so compilation never depends on ambient Web Bluetooth types in lib.dom.
export interface BluetoothCharacteristicLike {
  uuid: string;
  value?: DataView;
  properties?: { writeWithoutResponse?: boolean; write?: boolean };
  startNotifications?(): Promise<BluetoothCharacteristicLike>;
  stopNotifications?(): Promise<BluetoothCharacteristicLike>;
  addEventListener(type: string, listener: (ev: unknown) => void): void;
  removeEventListener?(type: string, listener: (ev: unknown) => void): void;
  writeValueWithoutResponse?(value: BufferSource): Promise<void>;
  writeValue?(value: BufferSource): Promise<void>;
  readValue(): Promise<DataView>;
}

export interface BluetoothServiceLike {
  uuid: string;
  getCharacteristic(uuid: string): Promise<BluetoothCharacteristicLike>;
}

export interface BluetoothGattServerLike {
  connected: boolean;
  connect(): Promise<BluetoothGattServerLike>;
  disconnect(): void;
  getPrimaryService(uuid: string): Promise<BluetoothServiceLike>;
}

export interface BluetoothDeviceLike {
  id: string;
  name?: string;
  gatt?: BluetoothGattServerLike;
  addEventListener(type: string, listener: (ev: unknown) => void): void;
  removeEventListener?(type: string, listener: (ev: unknown) => void): void;
}

export interface BluetoothRequestDeviceFilter {
  services?: string[];
  name?: string;
  namePrefix?: string;
}

export interface BluetoothRequestDeviceOptions {
  filters?: BluetoothRequestDeviceFilter[];
  optionalServices?: string[];
  acceptAllDevices?: boolean;
}

export interface BluetoothNavigatorLike {
  requestDevice(options: BluetoothRequestDeviceOptions): Promise<BluetoothDeviceLike>;
  getDevices?(): Promise<BluetoothDeviceLike[]>;
  getAvailability?(): Promise<boolean>;
}

export function getBluetoothNavigator(): BluetoothNavigatorLike {
  const nav = (globalThis as unknown as { navigator?: { bluetooth?: BluetoothNavigatorLike } }).navigator;
  if (!nav || !nav.bluetooth) {
    throw new Error(
      "Web Bluetooth is not available in this browser/context. Use Chrome or Edge over HTTPS (or localhost) in a top-level tab (on Linux enable chrome://flags/#enable-experimental-web-platform-features)."
    );
  }
  return nav.bluetooth;
}

export function isWebBluetoothSupported(): boolean {
  try {
    getBluetoothNavigator();
    return true;
  } catch {
    return false;
  }
}

/** Opens the native browser Bluetooth picker for an Innodigym P1 gym. Must be called from a user gesture. */
export async function requestP1Device(bt?: BluetoothNavigatorLike): Promise<BluetoothDeviceLike> {
  const nav = bt ?? getBluetoothNavigator();
  return nav.requestDevice({
    filters: [{ services: [SERVICE_UUID] }, { namePrefix: "P1" }],
    optionalServices: [SERVICE_UUID],
  });
}

/** Lists Bluetooth devices this origin has already been granted access to (no chooser UI). */
export async function getGrantedDevices(bt?: BluetoothNavigatorLike): Promise<BluetoothDeviceLike[]> {
  const nav = bt ?? getBluetoothNavigator();
  if (typeof nav.getDevices !== "function") return [];
  try {
    return await nav.getDevices();
  } catch {
    return [];
  }
}

export interface WebBluetoothTransportOptions {
  onDisconnect?: () => void;
}

export class WebBluetoothTransport implements BleTransport {
  readonly device: BluetoothDeviceLike;
  private server: BluetoothGattServerLike | null = null;
  private service: BluetoothServiceLike | null = null;
  private writeChar: BluetoothCharacteristicLike | null = null;
  private notifyChar: BluetoothCharacteristicLike | null = null;
  private notifyCb: ((data: Uint8Array) => void) | null = null;
  private disconnectCbs: Array<() => void> = [];
  private listening = false;

  private readonly onValueChanged = (ev: unknown): void => {
    const target = (ev as { target?: BluetoothCharacteristicLike }).target ?? this.notifyChar;
    const dv = target?.value;
    if (!dv || !this.notifyCb) return;
    // Copy exact slice so DataView buffer reuse never mutates past notifications.
    const copy = new Uint8Array(dv.byteLength);
    for (let i = 0; i < dv.byteLength; i++) copy[i] = dv.getUint8(i);
    this.notifyCb(copy);
  };

  private readonly onGattDisconnected = (): void => {
    this.server = null;
    this.service = null;
    this.writeChar = null;
    this.notifyChar = null;
    for (const cb of this.disconnectCbs.slice()) cb();
  };

  constructor(device: BluetoothDeviceLike, opts: WebBluetoothTransportOptions = {}) {
    this.device = device;
    if (opts.onDisconnect) this.disconnectCbs.push(opts.onDisconnect);
  }

  get deviceId(): string {
    return this.device.id;
  }

  get deviceName(): string {
    return this.device.name || "P1";
  }

  setOnDisconnect(cb: () => void): void {
    this.disconnectCbs.push(cb);
  }

  async connect(): Promise<void> {
    if (!this.device.gatt) throw new Error(`Device ${this.device.name || this.device.id} has no GATT server.`);
    if (!this.listening) {
      this.device.addEventListener("gattserverdisconnected", this.onGattDisconnected);
      this.listening = true;
    }
    this.server = this.device.gatt.connected ? this.device.gatt : await this.device.gatt.connect();
    this.service = await this.server.getPrimaryService(SERVICE_UUID);
    this.writeChar = await this.service.getCharacteristic(WRITE_UUID);
    this.notifyChar = await this.service.getCharacteristic(NOTIFY_UUID);
  }

  async startNotifications(cb: (data: Uint8Array) => void): Promise<void> {
    if (!this.notifyChar) throw new Error("Not connected — FFF1 characteristic unavailable.");
    this.notifyCb = cb;
    this.notifyChar.addEventListener("characteristicvaluechanged", this.onValueChanged);
    if (this.notifyChar.startNotifications) await this.notifyChar.startNotifications();
  }

  async stopNotifications(): Promise<void> {
    this.notifyChar?.removeEventListener?.("characteristicvaluechanged", this.onValueChanged);
    if (this.notifyChar?.stopNotifications) {
      try {
        await this.notifyChar.stopNotifications();
      } catch {
        /* ignore */
      }
    }
    this.notifyCb = null;
  }

  async writeWithoutResponse(data: Uint8Array): Promise<void> {
    if (!this.writeChar) throw new Error("Not connected — FFF2 write characteristic unavailable.");
    // Copy into a standalone ArrayBuffer-backed view for BufferSource compatibility.
    const payload = new Uint8Array(data.length);
    payload.set(data);
    if (typeof this.writeChar.writeValueWithoutResponse === "function") {
      await this.writeChar.writeValueWithoutResponse(payload);
    } else if (typeof this.writeChar.writeValue === "function") {
      await this.writeChar.writeValue(payload);
    } else {
      throw new Error("Characteristic does not support GATT writes.");
    }
  }

  async readFirmware(): Promise<string> {
    if (!this.service) return "";
    const ch = await this.service.getCharacteristic(RADIO_FW_UUID);
    const dv = await ch.readValue();
    const bytes: number[] = [];
    for (let i = 0; i < dv.byteLength; i++) {
      const b = dv.getUint8(i);
      if (b === 0) break;
      bytes.push(b);
    }
    return String.fromCharCode(...bytes);
  }

  isConnected(): boolean {
    return !!this.device.gatt && this.device.gatt.connected && !!this.server?.connected;
  }

  async disconnect(): Promise<void> {
    await this.stopNotifications();
    try {
      if (this.device.gatt && this.device.gatt.connected) this.device.gatt.disconnect();
    } finally {
      this.server = null;
      this.service = null;
      this.writeChar = null;
      this.notifyChar = null;
    }
  }
}
