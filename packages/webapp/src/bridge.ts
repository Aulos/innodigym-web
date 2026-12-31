import {
  type EquipmentInfo,
  type Telemetry,
  type ImportConflictMode,
  type TelemetryDict,
  type WorkoutAction,
  type WorkoutConfig,
  WorkoutEngine,
  type WorkoutPlan,
  type WorkoutPlanInput,
  type WorkoutSnapshot,
  type WorkoutTelemetryInput,
  IMAGE_NAME_RE,
  IMPORT_EXPORT_FORMAT,
  IMPORT_EXPORT_VERSION,
  createLocalStorageStorage,
  createZip,
  isSafeZipEntryName,
  readZip,
  telemetryToDict,
} from "innodigym-web";
import { InnodigymClient } from "innodigym-web";
import {
  type BluetoothDeviceLike,
  WebBluetoothTransport,
  getGrantedDevices,
  requestP1Device,
} from "innodigym-web";
import { ImageStore, newImageName, prepareImageFile } from "./images.js";
import { lsGet, lsSet } from "./dom.js";

export const WEB_APP_VERSION = "0.4.6";

export interface EventItem {
  ts: string;
  text: string;
}

export interface AutoConnectState {
  enabled: boolean;
  address: string;
  name_hint: string;
  interval_s: number;
  active: boolean;
}

export interface AppState {
  version: string;
  connected: boolean;
  connecting: boolean;
  address: string;
  default_address: string;
  auto_connect: AutoConnectState;
  esphome_proxy: string | null;
  model: string;
  info: { min_kg: number; max_kg: number; protocol_version: number | null } | null;
  radio_fw: string;
  volume: number | null;
  loaded: boolean;
  button_loaded: boolean | null;
  telemetry: Partial<TelemetryDict>;
  telemetry_age_s: number | null;
  poll_errors: number;
  allow_load: boolean;
  force_limits: boolean;
  hard_max_kg: number;
  status: string;
  last_error: string | null;
  events: EventItem[];
  workout: WorkoutSnapshot;
}

export interface ImportResult {
  imported: number;
  renamed: number;
  overwritten: number;
  skipped: number;
  plan_ids: string[];
  images_imported: number;
  images_reused: number;
  missing_images: string[];
}

interface PollTask {
  promise?: Promise<void>;
  done: boolean;
  error: unknown;
}

interface BridgeSettings {
  autoConnectEnabled: boolean;
  targetDeviceId: string;
  targetName: string;
  reconnectIntervalS: number;
  allowLoad: boolean;
}

const SETTINGS_KEY = "innodigym-web.bridge.v1";

function defaultSettings(): BridgeSettings {
  return { autoConnectEnabled: true, targetDeviceId: "", targetName: "", reconnectIntervalS: 600, allowLoad: false };
}

function loadSettings(): BridgeSettings {
  const base = defaultSettings();
  const raw = lsGet(SETTINGS_KEY);
  if (!raw) return base;
  try {
    const p = JSON.parse(raw) as Partial<BridgeSettings>;
    if (typeof p.autoConnectEnabled === "boolean") base.autoConnectEnabled = p.autoConnectEnabled;
    if (typeof p.targetDeviceId === "string") base.targetDeviceId = p.targetDeviceId;
    if (typeof p.targetName === "string") base.targetName = p.targetName;
    if (typeof p.reconnectIntervalS === "number" && p.reconnectIntervalS >= 0 && p.reconnectIntervalS <= 86400) {
      base.reconnectIntervalS = p.reconnectIntervalS;
    }
    if (typeof p.allowLoad === "boolean") base.allowLoad = p.allowLoad;
  } catch {
    /* corrupted settings -> defaults */
  }
  return base;
}

export class WebBridge {
  readonly images = new ImageStore();
  readonly engine: WorkoutEngine;

  private settings: BridgeSettings = loadSettings();
  private client: InnodigymClient | null = null;
  private transport: WebBluetoothTransport | null = null;

  private telemetry: Partial<TelemetryDict> = {};
  private volume: number | null = null;
  private connecting = false;
  private statusMessage = "Disconnected.";
  private lastError: string | null = null;
  private pollErrors = 0;
  private events: EventItem[] = [];

  private loopTimer: ReturnType<typeof setInterval> | null = null;
  private pollInFlight: PollTask | null = null;
  private lastTickAt = 0;
  private autoTimer: ReturnType<typeof setInterval> | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private nextRetryAt = 0;
  private lastPollAt = 0;
  private loopBusy = false;
  private pollIntervalMs = 280;
  private loopTimerMs = 120;
  private listeners = new Set<(s: AppState) => void>();
  private emitQueued = false;
  private closed = false;

  constructor() {
    this.engine = new WorkoutEngine(createLocalStorageStorage("innodigym-web"), {
      isConnected: () => this.isConnected,
      applyWeight: (kg, mode) => {
        if (!this.client) throw new Error("Not connected.");
        return this.client.setWeight(kg, mode);
      },
      unload: async () => {
        if (this.client) await this.client.unload();
      },
      onChange: () => this.emitSoon(),
    });
  }

  get isConnected(): boolean {
    return !!this.client && this.client.isConnected;
  }

  get autoConnectEnabled(): boolean {
    return this.settings.autoConnectEnabled;
  }

  get targetDeviceId(): string {
    return this.settings.targetDeviceId;
  }

  get allowLoadSetting(): boolean {
    return this.settings.allowLoad;
  }

  onState(cb: (s: AppState) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  async init(): Promise<void> {
    await this.images.init();
    this.nextRetryAt = Date.now() + Math.max(0, this.settings.reconnectIntervalS) * 1000;
    this.autoTimer = setInterval(() => this.autoCheck(), 2000);
    this.startupTimer = setTimeout(() => {
      if (this.settings.autoConnectEnabled) void this.autoAttempt("startup");
    }, 700);
    this.emitSoon();
  }

  private saveSettings(): void {
    lsSet(SETTINGS_KEY, JSON.stringify(this.settings));
  }

  private record(text: string): void {
    const ts = new Date().toTimeString().slice(0, 8);
    this.events.push({ ts, text });
    if (this.events.length > 60) this.events.splice(0, this.events.length - 60);
  }

  emitNow(): void {
    const snap = this.snapshot();
    for (const cb of Array.from(this.listeners)) cb(snap);
  }

  emitSoon(): void {
    if (this.emitQueued) return;
    this.emitQueued = true;
    queueMicrotask(() => {
      this.emitQueued = false;
      this.emitNow();
    });
  }

  // -----------------------------------------------------------------------
  // Connection flow (Web Bluetooth picker, granted-device reconnect, auto-reconnect)
  // -----------------------------------------------------------------------
  async pairAndConnect(): Promise<AppState> {
    const dev = await requestP1Device();
    return this.connectWithDevice(dev);
  }

  /** Connect now to saved granted device (or open picker if none); optionally resume auto-connect. */
  async connectNow(resumeAutoConnect: boolean): Promise<AppState> {
    if (resumeAutoConnect) {
      this.settings.autoConnectEnabled = true;
      this.saveSettings();
    }
    if (this.settings.targetDeviceId) {
      const granted = await getGrantedDevices();
      const found = granted.find((d) => d.id === this.settings.targetDeviceId);
      if (found) return this.connectWithDevice(found);
    }
    // No saved granted device available -> open native picker so user can pick one:
    return this.pairAndConnect();
  }

  async connectWithDevice(dev: BluetoothDeviceLike): Promise<AppState> {
    if (this.connecting) throw new Error("Connection already in progress — wait for it to finish.");
    if (this.isConnected && this.transport?.deviceId === dev.id) return this.snapshot();

    if (this.isConnected) await this.disconnect(false);

    this.connecting = true;
    this.lastError = null;
    this.statusMessage = `Connecting to ${dev.name || "machine"}…`;
    this.emitSoon();

    let attemptClient: InnodigymClient | null = null;
    try {
      const transport = new WebBluetoothTransport(dev);
      const client = new InnodigymClient(transport, {
        nameHint: dev.name || "",
        allowLoad: this.settings.allowLoad,
        onDisconnected: () => {
          void this.handleBleLost();
        },
      });
      attemptClient = client;
      await client.connect();

      this.client = client;
      this.transport = transport;
      this.pollErrors = 0;
      this.telemetry = telemetryToDict(client.lastTelemetry) || {};
      this.settings.targetDeviceId = dev.id;
      this.settings.targetName = dev.name || client.modelLabel;
      this.settings.autoConnectEnabled = true;
      this.saveSettings();
      this.nextRetryAt = Date.now() + this.settings.reconnectIntervalS * 1000;

      this.volume = null;
      try {
        this.volume = await client.getVolume();
      } catch {
        /* volume query optional */
      }
      try {
        await this.pollOnce();
      } catch {
        /* first poll optional */
      }

      this.statusMessage = `Connected to ${client.modelLabel} (${client.transport.deviceName})`;
      this.record(`Connected to ${client.modelLabel} (${client.transport.deviceName})`);
      this.startLoop();
      this.connecting = false;
      this.emitNow();
      return this.snapshot();
    } catch (err) {
      this.connecting = false;
      const msg = (err as Error)?.message || String(err);
      this.lastError = msg;
      this.statusMessage = `Connection failed: ${msg}`;
      this.record(this.statusMessage);
      if (attemptClient) {
        try { await attemptClient.disconnect(); } catch { /* ignore */ }
      }
      this.client = null;
      this.transport = null;
      this.emitNow();
      throw err instanceof Error ? err : new Error(msg);
    }
  }

  async disconnect(pauseAutoConnect = true): Promise<AppState> {
    this.stopLoop();
    if (this.engine.running) {
      try { await this.engine.action("stop"); } catch { /* ignore */ }
    }
    const client = this.client;
    this.client = null;
    this.transport = null;
    if (client) {
      try {
        await Promise.race([client.unload(), new Promise((r) => setTimeout(r, 1500))]);
      } catch { /* best effort */ }
      try { await client.disconnect(); } catch { /* best effort */ }
    }
    this.telemetry = {};
    this.volume = null;
    this.statusMessage = "Disconnected.";
    this.record("Disconnected (Unload sent best-effort)");
    if (pauseAutoConnect && this.settings.autoConnectEnabled) {
      this.settings.autoConnectEnabled = false;
      this.saveSettings();
      this.record("Auto-reconnect paused (click Connect to re-enable)");
    }
    this.emitNow();
    return this.snapshot();
  }

  private async handleBleLost(): Promise<void> {
    this.stopLoop();
    this.client = null;
    this.transport = null;
    this.volume = null;
    if (this.engine.running) {
      try { await this.engine.action("stop"); } catch { /* ignore */ }
    }
    this.lastError = "Bluetooth link disconnected.";
    this.statusMessage = "BLE connection lost. Use Connect or wait for auto-reconnect.";
    this.record("Bluetooth connection lost");
    this.nextRetryAt = Date.now() + Math.min(30_000, Math.max(10_000, this.settings.reconnectIntervalS * 1000));
    if (this.settings.autoConnectEnabled) {
      this.nextRetryAt = Date.now() + 15_000;
    }
    this.emitNow();
  }

  private autoCheck(): void {
    if (this.closed || !this.settings.autoConnectEnabled) return;
    const now = Date.now();
    if (now < this.nextRetryAt) return;
    const ivMs = Math.max(10_000, this.settings.reconnectIntervalS * 1000);
    this.nextRetryAt = now + ivMs;
    void this.autoAttempt(`every ${Math.round(ivMs / 1000)}s`);
  }

  private async autoAttempt(reason: string): Promise<void> {
    if (this.closed || !this.settings.autoConnectEnabled || this.connecting || this.isConnected) return;
    if (!this.settings.targetDeviceId) return;
    const ivMs = Math.max(10_000, this.settings.reconnectIntervalS * 1000);
    this.nextRetryAt = Date.now() + ivMs;
    try {
      const granted = await getGrantedDevices();
      const found = granted.find((d) => d.id === this.settings.targetDeviceId);
      if (!found) {
        this.record(`Auto-connect (${reason}): saved device not granted in this browser yet — tap Choose machine.`);
        return;
      }
      this.record(`Auto-connect (${reason}): reconnecting to ${found.name || this.settings.targetName}…`);
      await this.connectWithDevice(found);
    } catch (e) {
      this.record(`Auto-connect failed (${(e as Error).message || e}) — retry scheduled.`);
    }
  }

  // -----------------------------------------------------------------------
  // Poll & workout tick loop
  // -----------------------------------------------------------------------
  private startLoop(): void {
    this.stopLoop();
    this.lastPollAt = 0;
    this.loopTimer = setInterval(() => void this.loopTick(), this.loopTimerMs);
  }

  private stopLoop(): void {
    if (this.loopTimer) clearInterval(this.loopTimer);
    this.loopTimer = null;
  }

  /** Single-attempt, short-timeout telemetry request; notification handler updates live state anyway. */
  private async pollOnce(): Promise<void> {
    if (!this.client || !this.isConnected) return;
    const tel: Telemetry = await this.client.pollTelemetry(600, 0);
    this.telemetry = telemetryToDict(tel);
    this.pollErrors = 0;
  }

  private loopTick(): void {
    if (this.loopBusy || this.closed || !this.client || !this.isConnected) return;
    this.loopBusy = true;
    try {
      const now = Date.now();
      // Workout ticks run on a steady timer regardless of telemetry latency/timeouts:
      if (now - this.lastTickAt >= this.pollIntervalMs) {
        this.lastTickAt = now;
        void this.engine
          .onTick(this.telemetry as WorkoutTelemetryInput, this.client.isLoaded ?? false)
          .catch(() => {})
          .finally(() => this.emitSoon());
      }

      // Collect finished background telemetry result, then start at most one new request:
      const prev = this.pollInFlight;
      if (prev) {
        if (!prev.done) return;
        this.pollInFlight = null;
        if (prev.error) {
          this.pollErrors++;
          if (this.pollErrors % 10 === 1) this.record(`Telemetry poll timeout (${this.pollErrors} recent)`);
        }
      }
      const task: PollTask = { done: false, error: null };
      task.promise = this.pollOnce()
        .catch((e: unknown) => {
          task.error = e;
        })
        .finally(() => {
          task.done = true;
          this.emitSoon();
        });
      this.pollInFlight = task;
    } finally {
      this.loopBusy = false;
    }
  }

  private kickButtonTick(): void {
    void this.engine
      .onTick(this.telemetry as WorkoutTelemetryInput, this.client?.isLoaded ?? false)
      .then(() => this.emitSoon());
  }

  // -----------------------------------------------------------------------
  // Controls & settings
  // -----------------------------------------------------------------------
  setAutoConnectEnabled(enabled: boolean): void {
    this.settings.autoConnectEnabled = enabled;
    if (enabled) this.nextRetryAt = Date.now() + 1000;
    this.saveSettings();
    this.record(enabled ? "Auto-connect & auto-reconnect enabled" : "Auto-connect disabled by user");
    this.emitNow();
  }

  setReconnectIntervalSeconds(seconds: number): void {
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > 86400) throw new Error("interval must be 0–86400 seconds");
    this.settings.reconnectIntervalS = seconds;
    this.nextRetryAt = Date.now() + seconds * 1000;
    this.saveSettings();
    this.emitNow();
  }

  setAllowLoad(enabled: boolean): void {
    this.settings.allowLoad = enabled;
    if (this.client) this.client.allowLoad = enabled;
    this.saveSettings();
    this.record(enabled ? "Remote Load enabled in browser (still requires confirmation)" : "Remote Load disabled");
    this.emitNow();
  }

  async setWeight(weightKg: number, mode: string): Promise<void> {
    if (!this.client) throw new Error("Not connected to a machine.");
    await this.client.setWeight(weightKg, mode);
    this.record(`Set ${mode} weight ${weightKg.toFixed(1)} kg/cable`);
    this.statusMessage = `Set ${mode} ${weightKg.toFixed(1)} kg per cable (takes effect when loaded via handle button).`;
    this.emitNow();
  }

  async unload(): Promise<void> {
    if (!this.client) throw new Error("Not connected to a machine.");
    await this.client.unload();
    this.record("Sent Unload");
    this.statusMessage = "Unload sent — resistance off.";
    this.emitNow();
  }

  async load(confirm: boolean): Promise<void> {
    if (!this.client) throw new Error("Not connected to a machine.");
    await this.client.loadExplicitlyConfirmed(confirm);
    this.record("Sent remote Load (confirmed)");
    this.statusMessage = "Remote Load sent. Use Unload or release handle to stop resistance.";
    this.emitNow();
  }

  async setVolume(volume: number): Promise<number | null> {
    if (!this.client) throw new Error("Not connected to a machine.");
    this.volume = await this.client.setVolume(volume);
    this.record(`Set buzzer volume ${this.volume}`);
    this.emitNow();
    return this.volume;
  }

  async uploadImage(file: File): Promise<string> {
    const { name, blob } = await prepareImageFile(file);
    await this.images.putBlob(name, blob);
    this.record(`Uploaded exercise image (${file.name})`);
    this.emitSoon();
    return name;
  }

  // -----------------------------------------------------------------------
  // Plans & Import / Export (JSON + ZIP compatible with Python bridge)
  // -----------------------------------------------------------------------
  savePlan(plan: WorkoutPlanInput): WorkoutPlan {
    const saved = this.engine.savePlan(plan);
    this.record(`Saved workout plan '${saved.name}'`);
    this.emitNow();
    return saved;
  }

  deletePlan(id: string): boolean {
    const ok = this.engine.deletePlan(id);
    if (ok) {
      this.record("Deleted workout plan");
      this.emitNow();
    }
    return ok;
  }

  async startWorkout(planId: string, cfg: Partial<WorkoutConfig>): Promise<void> {
    await this.engine.start(planId, cfg);
    this.record(`Started workout '${this.engine.plan?.name || ""}'`);
    this.emitNow();
  }

  async workoutAction(cmd: WorkoutAction): Promise<void> {
    await this.engine.action(cmd);
    this.emitNow();
  }

  private overviewAllPlans(): WorkoutPlan[] {
    const ov = this.engine.overview(1);
    return [...ov.saved, ...ov.presets];
  }

  async buildExportZip(planId?: string | null): Promise<{
    bytes: Uint8Array;
    plansCount: number;
    imagesCount: number;
    missing: string[];
    filename: string;
  }> {
    const data = this.engine.exportPlans(planId ?? null, false);
    const localRefs: string[] = [];
    for (const p of data.plans) {
      for (const ex of p.exercises) {
        if (ex.image && IMAGE_NAME_RE.test(ex.image) && !localRefs.includes(ex.image)) localRefs.push(ex.image);
      }
    }
    const found: Array<[string, Uint8Array]> = [];
    const missing: string[] = [];
    let totalSize = 0;
    for (const name of localRefs) {
      const bytes = await this.images.getLocalBytes(name);
      if (!bytes) { missing.push(name); continue; }
      totalSize += bytes.length;
      if (totalSize > 160 * 1024 * 1024) throw new Error("Export archive exceeds 160 MB uncompressed limit.");
      found.push([name, bytes]);
    }

    const meta = { ...data, images: found.map(([n]) => n), missing_images: missing };
    const jsonBytes = new TextEncoder().encode(JSON.stringify(meta, null, 2));
    const bytes = await createZip([
      { name: "workouts.json", data: jsonBytes },
      ...found.map(([name, b]): { name: string; data: Uint8Array } => ({ name: `images/${name}`, data: b })),
    ]);

    let filename = "innodigym-workouts-export.zip";
    if (planId) {
      const safe = planId.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 40);
      filename = `innodigym-workout-${safe}.zip`;
    }
    return { bytes, plansCount: data.plans.length, imagesCount: found.length, missing, filename };
  }

  buildExportJson(planId?: string | null): { data: { format: string; version: number; plans: WorkoutPlan[] }; filename: string } {
    const data = this.engine.exportPlans(planId ?? null, false);
    const filename = planId
      ? `innodigym-workout-${planId.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 40)}.json`
      : "innodigym-workouts-export.json";
    return { data, filename };
  }

  async importData(bytes: Uint8Array, filename: string, onConflict: ImportConflictMode): Promise<ImportResult> {
    const isZip = (filename || "").toLowerCase().endsWith(".zip") || (bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b);

    if (!isZip) {
      const text = new TextDecoder("utf-8").decode(bytes).replace(/^\uFEFF/, "");
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error("Selected file is not valid JSON (choose a .zip workout archive or .json file).");
      }
      const res = this.engine.importPlans(parsed, onConflict);
      const missing = this.computeMissingForIds(res.plan_ids);
      this.record(`Imported workout JSON (${res.imported} added, ${res.renamed} renamed)`);
      this.emitNow();
      return { ...res, images_imported: 0, images_reused: 0, missing_images: missing };
    }

    const zipMap = await readZip(bytes, { maxCompressedBytes: 64 * 1024 * 1024, maxUncompressedBytes: 160 * 1024 * 1024, maxEntries: 1000 });
    let jsonKey: string | null = zipMap.has("workouts.json") ? "workouts.json" : null;
    if (!jsonKey) {
      for (const k of zipMap.keys()) {
        if (k.endsWith("/workouts.json") && k.split("/").length === 2) { jsonKey = k; break; }
      }
    }
    if (!jsonKey) throw new Error("Archive does not contain workouts.json.");
    const prefix = jsonKey.slice(0, jsonKey.length - "workouts.json".length);

    let meta: unknown;
    try {
      meta = JSON.parse(new TextDecoder("utf-8").decode(zipMap.get(jsonKey)!).replace(/^\uFEFF/, ""));
    } catch {
      throw new Error("workouts.json inside archive is not valid JSON.");
    }

    // Validate ALL plans before writing any image or touching saved plans (all-or-nothing validation):
    const validated = this.engine.validateImportPlans(meta);

    // Gather archive image members under images/ with safe local basenames:
    const imagePrefix = prefix + "images/";
    const archiveImages = new Map<string, Uint8Array>();
    for (const [k, v] of zipMap) {
      if (!k.startsWith(imagePrefix)) continue;
      const base = k.slice(imagePrefix.length);
      if (!base || base.includes("/") || !isSafeZipEntryName(k) || !IMAGE_NAME_RE.test(base)) continue;
      archiveImages.set(base, v);
    }

    const nameMap = new Map<string, string>();
    let imagesImported = 0;
    let imagesReused = 0;

    const neededRefs = new Set<string>();
    for (const p of validated) {
      for (const ex of p.exercises) {
        if (ex.image && IMAGE_NAME_RE.test(ex.image)) neededRefs.add(ex.image);
      }
    }

    for (const oldName of neededRefs) {
      const raw = archiveImages.get(oldName);
      if (!raw) continue;
      const { bytes: cleanBytes, mime } = await this.images.putVerifiedZipImage(oldName, raw);
      const identicalExisting = await this.images.findIdenticalUploaded(cleanBytes);
      if (identicalExisting) {
        nameMap.set(oldName, identicalExisting);
        imagesReused++;
        continue;
      }
      let targetName = oldName;
      if (this.images.hasUploaded(oldName)) {
        // Same filename, different content -> assign fresh filename so nothing gets overwritten:
        const ext = "." + (oldName.split(".").pop() || "png");
        targetName = newImageName(ext);
      }
      await this.images.putBlob(targetName, new Blob([cleanBytes.slice().buffer], { type: mime }));
      nameMap.set(oldName, targetName);
      imagesImported++;
    }

    // Rewrite image refs on validated plans before importing:
    const rewritten: WorkoutPlan[] = validated.map((p) => ({
      ...p,
      exercises: p.exercises.map((ex) => {
        if (ex.image && nameMap.has(ex.image)) return { ...ex, image: nameMap.get(ex.image)! };
        return { ...ex };
      }),
    }));

    const res = this.engine.importPlans(
      { format: IMPORT_EXPORT_FORMAT, version: IMPORT_EXPORT_VERSION, plans: rewritten },
      onConflict
    );
    const missing = this.computeMissingForIds(res.plan_ids);
    this.record(`Imported workout archive (${res.imported + res.renamed + res.overwritten} plans saved, ${imagesImported} new images)`);
    this.emitNow();
    return { ...res, images_imported: imagesImported, images_reused: imagesReused, missing_images: missing };
  }

  private computeMissingForIds(ids: string[]): string[] {
    const missing = new Set<string>();
    for (const id of ids) {
      try {
        const p = this.engine.findPlan(id);
        for (const ex of p.exercises) {
          if (ex.image && IMAGE_NAME_RE.test(ex.image) && !this.images.hasLocal(ex.image)) missing.add(ex.image);
        }
      } catch {
        /* ignore */
      }
    }
    return Array.from(missing).sort();
  }

  overviewPlans() {
    return this.engine.overview(15);
  }

  pickerImages() {
    return this.images.listPickerImages(this.overviewAllPlans());
  }

  resolveImageUrl(u: string | null | undefined): string {
    return this.images.resolveImageUrl(u);
  }

  snapshot(): AppState {
    const c = this.client;
    const info: EquipmentInfo | null = c?.equipmentInfo ?? null;
    const t = this.telemetry as TelemetryDict;
    const loaded = c ? (c.isLoaded !== null ? c.isLoaded : Boolean(t?.loaded)) : Boolean(t?.loaded);
    const targetLabel = this.settings.targetName || (c ? c.transport.deviceName : "");

    return {
      version: WEB_APP_VERSION,
      connected: this.isConnected,
      connecting: this.connecting,
      address: this.isConnected ? (c ? c.transport.deviceName : targetLabel) : targetLabel,
      default_address: "",
      auto_connect: {
        enabled: this.settings.autoConnectEnabled,
        address: this.settings.targetDeviceId,
        name_hint: targetLabel,
        interval_s: this.settings.reconnectIntervalS,
        active: this.settings.autoConnectEnabled && !!this.settings.targetDeviceId,
      },
      esphome_proxy: null,
      model: this.isConnected && c ? c.modelLabel : "Innodigym P1",
      info: info
        ? { min_kg: info.minWeightKg, max_kg: info.maxWeightKg, protocol_version: info.protocolVersion }
        : null,
      radio_fw: c ? c.radioFw : "",
      volume: this.volume,
      loaded,
      button_loaded: c ? c.buttonLoaded : null,
      telemetry: this.telemetry,
      telemetry_age_s: c ? c.telemetryAgeS() : null,
      poll_errors: this.pollErrors,
      allow_load: this.settings.allowLoad,
      force_limits: false,
      hard_max_kg: c ? c.hardMaxKg : 75,
      status: this.statusMessage,
      last_error: this.lastError,
      events: this.events.slice(-15),
      workout: this.engine.snapshot(),
    };
  }

  close(): void {
    this.closed = true;
    this.stopLoop();
    if (this.autoTimer) clearInterval(this.autoTimer);
    if (this.startupTimer) clearTimeout(this.startupTimer);
    void this.disconnect(false);
  }
}

