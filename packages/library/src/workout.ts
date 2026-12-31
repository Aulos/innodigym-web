/**
 * Guided workout engine, plan validation, and storage adapters for Innodigym P1 gyms.
 *
 * Port of the pure state machine with identical JSON plan schema and `snapshot()` keys,
 * so JSON and ZIP exports interchange directly with the Python bridge.
 *
 * Safety invariants:
 *  - Target weight/mode is only applied while UNLOADED (between sets / during rest, never under tension).
 *  - Machine rep counters are cumulative; per-set reps are deltas from set start to set end.
 *  - Engine NEVER auto-loads motor resistance. Loading happens via handle button or explicit user action.
 */
import { WORKOUT_MODES, type WorkoutMode } from "./protocol.js";

export const REP_SOURCES = ["max", "min", "left", "right"] as const;
export type RepSource = (typeof REP_SOURCES)[number];

export const MAX_HISTORY = 200;
export const IMPORT_EXPORT_FORMAT = "innodigym-workouts";
export const IMPORT_EXPORT_VERSION = 1;
export const MAX_IMPORT_PLANS = 200;
export const IMPORT_CONFLICT_MODES = ["rename", "skip", "overwrite"] as const;
export type ImportConflictMode = (typeof IMPORT_CONFLICT_MODES)[number];
/** Handle release must stay continuously unloaded for this long before auto-ending a set: */
export const RELEASE_DEBOUNCE_S = 1.3;
/** Unloads with 0 counted reps faster than this are accidental touches/re-grips (no set consumed): */
export const MIN_SET_DURATION_S = 5.0;

const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
export const IMAGE_NAME_RE = /^[A-Za-z0-9_.-]{1,80}$/;
const IMAGE_EXTS = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"];
const DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i;

export interface SetTarget {
  weight_kg: number;
  reps: number;
  rest_s: number;
}

export interface SetTargetInput {
  weight_kg: number;
  reps: number;
  rest_s?: number;
}

export interface ExercisePlanInput {
  name: string;
  mode?: WorkoutMode | string;
  rep_source?: RepSource;
  rest_s?: number;
  weight_kg?: number;
  reps?: number;
  sets: SetTargetInput[] | number;
  image?: string;
  image_mirror?: boolean;
}

export interface WorkoutPlanInput {
  id?: string;
  name: string;
  exercises: ExercisePlanInput[];
  builtin?: boolean;
}

export type WorkoutAction =
  | "pause"
  | "resume"
  | "skip_rest"
  | "next"
  | "begin_set"
  | "finish_set"
  | "skip_set"
  | "skip_exercise"
  | "stop"
  | "dismiss";

export interface WorkoutTelemetryInput {
  reps_l?: number;
  reps_r?: number;
  force_kg_l?: number;
  force_kg_r?: number;
}

export interface WorkoutSnapshot {
  running: boolean;
  phase: WorkoutPhase;
  paused: boolean;
  plan_id: string | null;
  plan_name: string;
  exercise_index: number;
  exercise_name: string;
  image: string | null;
  image_mirror: boolean;
  mode: WorkoutMode | null;
  set_in_exercise: number;
  exercise_set_count: number;
  flat_set_number: number;
  total_sets: number;
  sets_done_count: number;
  target_weight_kg: number | null;
  target_reps: number | null;
  rep_source: RepSource;
  reps_done: number;
  reps_l: number;
  reps_r: number;
  target_reached: boolean;
  peak_force_l: number;
  peak_force_r: number;
  rest_remaining_s: number;
  rest_total_s: number;
  auto_set_weight: boolean;
  auto_unload_on_target: boolean;
  message: string;
  results: SetResult[];
  plan: WorkoutPlan | null;
  elapsed_s: number;
}

export interface ExercisePlan {
  name: string;
  mode: WorkoutMode;
  rep_source: RepSource;
  rest_s: number;
  sets: SetTarget[];
  image?: string;
  image_mirror?: boolean;
}

export interface WorkoutPlan {
  id: string;
  name: string;
  exercises: ExercisePlan[];
  builtin?: boolean;
}

export interface SetResult {
  exercise: string;
  set_number: number;
  mode: string;
  weight_kg: number;
  target_reps: number;
  reps_done: number;
  reps_l: number;
  reps_r: number;
  target_met: boolean;
  peak_force_kg_l: number;
  peak_force_kg_r: number;
  duration_s: number;
  reason: string;
  start_counter_l: number;
  start_counter_r: number;
  end_counter_l: number;
  end_counter_r: number;
  unload_held_s: number;
  ended_wall: number;
}

export interface HistoryEntry {
  id: string;
  plan_id: string | null;
  plan_name: string;
  status: string;
  started_wall: number;
  ended_wall: number;
  duration_s: number;
  sets_completed: number;
  total_reps: number;
  per_exercise: Record<string, { sets: number; reps: number; weight_kg: number }>;
  sets: SetResult[];
}

export type WorkoutPhase = "idle" | "ready" | "active" | "rest" | "completed";

export interface StorageAdapter {
  loadPlans(): unknown[];
  savePlans(plans: WorkoutPlan[]): void;
  loadHistory(): HistoryEntry[];
  saveHistory(history: HistoryEntry[]): void;
}

export class MemoryStorage implements StorageAdapter {
  private plans: WorkoutPlan[] = [];
  private hist: HistoryEntry[] = [];

  loadPlans(): unknown[] {
    return JSON.parse(JSON.stringify(this.plans));
  }
  savePlans(plans: WorkoutPlan[]): void {
    this.plans = JSON.parse(JSON.stringify(plans));
  }
  loadHistory(): HistoryEntry[] {
    return JSON.parse(JSON.stringify(this.hist));
  }
  saveHistory(history: HistoryEntry[]): void {
    this.hist = JSON.parse(JSON.stringify(history));
  }
}

export function createLocalStorageStorage(prefix = "innodigym"): StorageAdapter {
  const g = globalThis as unknown as { localStorage?: Storage };
  const ls = g.localStorage;
  const read = <T>(key: string, fallback: T): T => {
    try {
      const raw = ls?.getItem(key);
      return raw ? (JSON.parse(raw) as T) : fallback;
    } catch {
      return fallback;
    }
  };
  const write = (key: string, val: unknown) => {
    try {
      ls?.setItem(key, JSON.stringify(val));
    } catch {
      /* quota / private mode */
    }
  };
  return {
    loadPlans: () => read(`${prefix}.plans.v1`, [] as unknown[]),
    savePlans: (p) => write(`${prefix}.plans.v1`, p),
    loadHistory: () => read(`${prefix}.history.v1`, [] as HistoryEntry[]),
    saveHistory: (h) => write(`${prefix}.history.v1`, h),
  };
}

export const STARTER_PLANS: WorkoutPlan[] = [
  {
    id: "starter_push",
    name: "Starter Push (5 kg, conservative)",
    builtin: true,
    exercises: [
      {
        name: "Chest Press",
        mode: "standard",
        rep_source: "max",
        rest_s: 60,
        sets: Array.from({ length: 3 }, () => ({ weight_kg: 5.0, reps: 8, rest_s: 60 })),
      },
      {
        name: "Shoulder Press",
        mode: "standard",
        rep_source: "max",
        rest_s: 60,
        sets: Array.from({ length: 3 }, () => ({ weight_kg: 5.0, reps: 8, rest_s: 60 })),
      },
      {
        name: "Tricep Pushdown",
        mode: "standard",
        rep_source: "max",
        rest_s: 45,
        sets: Array.from({ length: 3 }, () => ({ weight_kg: 5.0, reps: 10, rest_s: 45 })),
      },
    ],
  },
  {
    id: "starter_pull_legs",
    name: "Starter Pull & Legs (5 kg)",
    builtin: true,
    exercises: [
      {
        name: "Seated Row",
        mode: "standard",
        rep_source: "max",
        rest_s: 60,
        sets: Array.from({ length: 3 }, () => ({ weight_kg: 5.0, reps: 10, rest_s: 60 })),
      },
      {
        name: "Bicep Curl",
        mode: "standard",
        rep_source: "max",
        rest_s: 45,
        sets: Array.from({ length: 3 }, () => ({ weight_kg: 5.0, reps: 10, rest_s: 45 })),
      },
      {
        name: "Squat / Split Squat",
        mode: "standard",
        rep_source: "max",
        rest_s: 75,
        sets: Array.from({ length: 3 }, () => ({ weight_kg: 5.0, reps: 10, rest_s: 75 })),
      },
    ],
  },
];

export const BUILTIN_ID_SET = new Set(STARTER_PLANS.map((p) => p.id));

function makeId(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c && typeof c.randomUUID === "function") return c.randomUUID().replace(/-/g, "").slice(0, 10);
  return Math.random().toString(16).slice(2, 12).padEnd(10, "0");
}

function cleanName(val: unknown, field: string, maxLen: number): string {
  const s = String(val ?? "").trim();
  if (!s || s.length > maxLen) throw new Error(`${field} must be 1–${maxLen} characters`);
  return s;
}

export function cleanImageRef(val: unknown, field = "image"): string {
  const s = String(val ?? "").trim();
  if (!s) return "";
  if (IMAGE_NAME_RE.test(s) && !s.includes("..") && !s.startsWith(".") && IMAGE_EXTS.some((e) => s.toLowerCase().endsWith(e))) {
    return s;
  }
  if ((s.startsWith("https://") || s.startsWith("http://")) && s.length <= 2048 && !s.includes("\n") && !s.includes("\r")) {
    return s;
  }
  if (s.length <= 512_000 && DATA_IMAGE_RE.test(s)) return s;
  throw new Error(`${field} must be an image filename (.png/.jpg/.jpeg/.webp/.gif/.svg), http(s) URL, or base64 image data URL`);
}

function numIn(val: unknown, field: string, lo: number, hi: number): number {
  const f = Number(val);
  if (!(lo <= f && f <= hi) || Number.isNaN(f)) throw new Error(`${field} must be between ${lo} and ${hi}`);
  return f;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function validatePlan(data: unknown): WorkoutPlan {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Workout plan must be a JSON object");
  const d = data as Record<string, unknown>;
  const name = cleanName(d.name, "plan name", 80);
  const rawId = String(d.id ?? "").trim();
  const pid = ID_RE.test(rawId) ? rawId : makeId();

  const rawEx = d.exercises;
  if (!Array.isArray(rawEx) || rawEx.length < 1 || rawEx.length > 30) {
    throw new Error("exercises must be a list of 1–30 exercises");
  }

  const exercises: ExercisePlan[] = rawEx.map((raw, i) => {
    if (!raw || typeof raw !== "object") throw new Error(`exercises[${i}] must be an object`);
    const ex = raw as Record<string, unknown>;
    const exName = cleanName(ex.name, `exercises[${i}].name`, 60);
    const mode = String(ex.mode || "standard").toLowerCase() as WorkoutMode;
    if (!(WORKOUT_MODES as readonly string[]).includes(mode)) {
      throw new Error(`exercises[${i}].mode must be one of ${WORKOUT_MODES.join(", ")}`);
    }
    const repSource = String(ex.rep_source || "max").toLowerCase() as RepSource;
    if (!(REP_SOURCES as readonly string[]).includes(repSource)) {
      throw new Error(`exercises[${i}].rep_source must be one of ${REP_SOURCES.join(", ")}`);
    }
    const restS = Math.trunc(numIn(ex.rest_s ?? 60, `exercises[${i}].rest_s`, 0, 600));

    const normSets: SetTarget[] = [];
    if (typeof ex.sets === "number" && Number.isInteger(ex.sets) && ex.sets >= 1 && ex.sets <= 30) {
      if (!("weight_kg" in ex) || !("reps" in ex)) {
        throw new Error(`exercises[${i}] with integer sets needs weight_kg and reps`);
      }
      for (let k = 0; k < ex.sets; k++) {
        const w = numIn(ex.weight_kg, `exercises[${i}].weight_kg`, 0.5, 100.0);
        const r = Math.trunc(numIn(ex.reps, `exercises[${i}].reps`, 1, 100));
        normSets.push({ weight_kg: round2(w), reps: r, rest_s: restS });
      }
    } else if (Array.isArray(ex.sets) && ex.sets.length >= 1 && ex.sets.length <= 30) {
      ex.sets.forEach((rawS, j) => {
        if (!rawS || typeof rawS !== "object") throw new Error(`exercises[${i}].sets[${j}] must be an object`);
        const s = rawS as Record<string, unknown>;
        const w = numIn(s.weight_kg, `exercises[${i}].sets[${j}].weight_kg`, 0.5, 100.0);
        const r = Math.trunc(numIn(s.reps, `exercises[${i}].sets[${j}].reps`, 1, 100));
        const rs = Math.trunc(numIn(s.rest_s ?? restS, `exercises[${i}].sets[${j}].rest_s`, 0, 600));
        normSets.push({ weight_kg: round2(w), reps: r, rest_s: rs });
      });
    } else {
      throw new Error(`exercises[${i}].sets must be a list (1–30 sets) or integer count (1–30)`);
    }

    const exOut: ExercisePlan = { name: exName, mode, rep_source: repSource, rest_s: restS, sets: normSets };
    const img = cleanImageRef(ex.image, `exercises[${i}].image`);
    if (img) exOut.image = img;
    if (ex.image_mirror !== undefined && ex.image_mirror !== null) {
      if (typeof ex.image_mirror !== "boolean") throw new Error(`exercises[${i}].image_mirror must be a boolean`);
      if (ex.image_mirror) exOut.image_mirror = true;
    }
    return exOut;
  });

  const out: WorkoutPlan = { id: pid, name, exercises };
  if (d.builtin) out.builtin = true;
  return out;
}

export interface WorkoutConfig {
  auto_set_weight: boolean;
  auto_unload_on_target: boolean;
}

export interface EngineCallbacks {
  isConnected: () => boolean;
  applyWeight: (weightKg: number, mode: string) => Promise<unknown> | unknown;
  unload: () => Promise<unknown> | unknown;
  onChange?: () => void;
  mono?: () => number;
  wall?: () => number;
}

const defaultMono = () =>
  (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now()) / 1000;
const defaultWall = () => Date.now() / 1000;

export class WorkoutEngine {
  private storage: StorageAdapter;
  private cb: EngineCallbacks;
  private mono: () => number;
  private wall: () => number;

  private saved = new Map<string, WorkoutPlan>();

  phase: WorkoutPhase = "idle";
  paused = false;
  plan: WorkoutPlan | null = null;
  config: WorkoutConfig = { auto_set_weight: true, auto_unload_on_target: false };
  exIdx = 0;
  setIdx = 0;
  results: SetResult[] = [];
  message = "";

  private lastTel: WorkoutTelemetryInput = {};
  private lastLoaded = false;
  private startRepsL: number | null = null;
  private startRepsR: number | null = null;
  private carryBaselineL: number | null = null;
  private carryBaselineR: number | null = null;
  private unloadSince: number | null = null;
  private activeStartedMono = 0;
  private targetReached = false;
  private targetHitMono = 0;
  private autoUnloadSent = false;
  private peakL = 0;
  private peakR = 0;
  private restDeadline = 0;
  private restTotalS = 0;
  private pauseRestRemaining = 0;
  private weightApplied = false;
  private lastWeightAttempt = -10;
  private sessionStartWall = 0;
  private sessionStartMono = 0;
  private sessionEndMono: number | null = null;
  private sessionId = "";
  private tickChain: Promise<void> = Promise.resolve();

  constructor(storage: StorageAdapter = new MemoryStorage(), cb: EngineCallbacks) {
    this.storage = storage;
    this.cb = cb;
    this.mono = cb.mono ?? defaultMono;
    this.wall = cb.wall ?? defaultWall;
    const raw = storage.loadPlans();
    if (Array.isArray(raw)) {
      for (const item of raw) {
        try {
          const p = validatePlan(item);
          delete p.builtin;
          this.saved.set(p.id, p);
        } catch {
          /* skip corrupt entry */
        }
      }
    }
  }

  get running(): boolean {
    return this.phase === "ready" || this.phase === "active" || this.phase === "rest";
  }

  overview(historyLimit = 10): { presets: WorkoutPlan[]; saved: WorkoutPlan[]; history: HistoryEntry[] } {
    return {
      presets: STARTER_PLANS.map((p) => validatePlan(p)),
      saved: Array.from(this.saved.values()).map((p) => validatePlan(p)),
      history: this.history(historyLimit),
    };
  }

  history(limit = 10): HistoryEntry[] {
    const raw = this.storage.loadHistory();
    if (!Array.isArray(raw)) return [];
    return raw.slice(-Math.max(1, Math.min(MAX_HISTORY, limit))).reverse();
  }

  findPlan(planId: string): WorkoutPlan {
    const preset = STARTER_PLANS.find((p) => p.id === planId);
    if (preset) return validatePlan(preset);
    const p = this.saved.get(planId);
    if (p) return validatePlan(p);
    throw new Error(`Unknown workout plan id ${JSON.stringify(planId)}`);
  }

  savePlan(data: WorkoutPlanInput): WorkoutPlan {
    const p = validatePlan(data);
    delete p.builtin;
    this.saved.set(p.id, p);
    this.storage.savePlans(Array.from(this.saved.values()));
    this.notify();
    return validatePlan(p);
  }

  deletePlan(planId: string): boolean {
    const ok = this.saved.delete(planId);
    if (ok) {
      this.storage.savePlans(Array.from(this.saved.values()));
      this.notify();
    }
    return ok;
  }

  exportPlans(planId?: string | null, includePresets = false): { format: string; version: number; plans: WorkoutPlan[] } {
    const plans: WorkoutPlan[] = [];
    if (planId != null) {
      const pid = String(planId).trim();
      if (!pid) throw new Error("Empty plan id.");
      plans.push(validatePlan(this.findPlan(pid)));
    } else {
      if (includePresets) for (const bp of STARTER_PLANS) plans.push(validatePlan(bp));
      for (const p of this.saved.values()) plans.push(validatePlan(p));
    }
    for (const p of plans) delete p.builtin;
    return { format: IMPORT_EXPORT_FORMAT, version: IMPORT_EXPORT_VERSION, plans };
  }

  validateImportPlans(rawData: unknown): WorkoutPlan[] {
    let payload: unknown = rawData;
    for (let k = 0; k < 3; k++) {
      if (payload && typeof payload === "object" && !Array.isArray(payload)) {
        const o = payload as Record<string, unknown>;
        if (!("plans" in o) && !("exercises" in o)) {
          const inner = o.data ?? o.plan;
          if (inner && typeof inner === "object") {
            payload = inner;
            continue;
          }
        }
      }
      break;
    }

    let rawList: unknown[];
    if (payload && typeof payload === "object" && !Array.isArray(payload)) {
      const o = payload as Record<string, unknown>;
      if ("plans" in o) {
        if (o.format != null && o.format !== IMPORT_EXPORT_FORMAT) throw new Error(`Unsupported import format ${String(o.format)}`);
        if (Number(o.version ?? IMPORT_EXPORT_VERSION) !== IMPORT_EXPORT_VERSION) {
          throw new Error(`Unsupported import version ${String(o.version)}`);
        }
        rawList = o.plans as unknown[];
      } else if ("exercises" in o) {
        rawList = [o];
      } else {
        throw new Error('Import JSON must contain "plans", be a list of plans, or be a single plan with "exercises".');
      }
    } else if (Array.isArray(payload)) {
      rawList = payload;
    } else {
      throw new Error("Import payload must be a JSON object or array.");
    }

    if (!Array.isArray(rawList) || rawList.length > MAX_IMPORT_PLANS) {
      throw new Error(`Import plans must be a list of 0–${MAX_IMPORT_PLANS} items.`);
    }
    return rawList.map((item, i) => {
      try {
        const p = validatePlan(item);
        delete p.builtin;
        return p;
      } catch (e) {
        throw new Error(`plans[${i}]: ${(e as Error).message}`);
      }
    });
  }

  importPlans(
    rawData: unknown,
    onConflict: ImportConflictMode = "rename"
  ): {
    imported: number;
    renamed: number;
    overwritten: number;
    skipped: number;
    plan_ids: string[];
    items: Array<{ id: string; name: string; status: string }>;
  } {
    const mode = String(onConflict || "rename").toLowerCase() as ImportConflictMode;
    if (!(IMPORT_CONFLICT_MODES as readonly string[]).includes(mode)) throw new Error(`Invalid on_conflict ${String(onConflict)}`);

    const validated = this.validateImportPlans(rawData);
    const assigned = new Set<string>([...this.saved.keys(), ...BUILTIN_ID_SET]);
    const items: Array<{ id: string; name: string; status: string }> = [];
    const planIds: string[] = [];
    let imported = 0, renamed = 0, overwritten = 0, skipped = 0;

    for (const p of validated) {
      let pid = p.id;
      const taken = assigned.has(pid);
      if (taken && mode === "skip" && !BUILTIN_ID_SET.has(pid)) {
        skipped++;
        items.push({ id: pid, name: p.name, status: "skipped" });
        continue;
      }
      if (taken && (mode === "rename" || BUILTIN_ID_SET.has(pid))) {
        let newId = makeId();
        while (assigned.has(newId)) newId = makeId();
        p.id = newId;
        pid = newId;
        this.saved.set(newId, p);
        assigned.add(newId);
        renamed++;
        planIds.push(newId);
        items.push({ id: newId, name: p.name, status: "renamed" });
      } else if (taken) {
        this.saved.set(pid, p);
        overwritten++;
        planIds.push(pid);
        items.push({ id: pid, name: p.name, status: "overwritten" });
      } else {
        this.saved.set(pid, p);
        assigned.add(pid);
        imported++;
        planIds.push(pid);
        items.push({ id: pid, name: p.name, status: "imported" });
      }
    }

    if (imported + renamed + overwritten > 0) {
      this.storage.savePlans(Array.from(this.saved.values()));
      this.notify();
    }
    return { imported, renamed, overwritten, skipped, plan_ids: planIds, items };
  }

  private currentExSet(): [ExercisePlan | null, SetTarget | null] {
    if (!this.plan || this.exIdx >= this.plan.exercises.length) return [null, null];
    const ex = this.plan.exercises[this.exIdx];
    if (this.setIdx >= ex.sets.length) return [null, null];
    return [ex, ex.sets[this.setIdx]];
  }

  private flatSetNumber(): number {
    if (!this.plan) return 0;
    let prior = 0;
    for (let i = 0; i < this.exIdx; i++) prior += this.plan.exercises[i].sets.length;
    return prior + this.setIdx + 1;
  }

  private totalPlannedSets(): number {
    return this.plan ? this.plan.exercises.reduce((n, ex) => n + ex.sets.length, 0) : 0;
  }

  private repsDeltas(): [number, number] {
    const rl = Math.trunc(Number(this.lastTel.reps_l ?? 0));
    const rr = Math.trunc(Number(this.lastTel.reps_r ?? 0));
    const dl = Math.max(0, rl - (this.startRepsL ?? rl));
    const dr = Math.max(0, rr - (this.startRepsR ?? rr));
    return [dl, dr];
  }

  private repsDone(): number {
    const [ex] = this.currentExSet();
    const source = ex?.rep_source ?? "max";
    const [dl, dr] = this.repsDeltas();
    if (source === "left") return dl;
    if (source === "right") return dr;
    if (source === "min") return Math.min(dl, dr);
    return Math.max(dl, dr);
  }

  private notify(): void {
    try {
      this.cb.onChange?.();
    } catch {
      /* callback errors must not break state machine */
    }
  }

  async start(planInput: string | WorkoutPlanInput, config?: Partial<WorkoutConfig>): Promise<WorkoutSnapshot> {
    if (this.running) throw new Error("A workout is already running — stop it before starting another.");
    if (!this.cb.isConnected()) throw new Error("Connect to the gym before starting a workout.");

    const plan = typeof planInput === "string" ? this.findPlan(planInput) : validatePlan(planInput);
    const cfg: WorkoutConfig = { auto_set_weight: true, auto_unload_on_target: false };
    if (config) {
      for (const k of ["auto_set_weight", "auto_unload_on_target"] as const) {
        if (k in config) {
          if (typeof config[k] !== "boolean") throw new Error(`${k} must be a boolean`);
          cfg[k] = config[k]!;
        }
      }
    }

    this.plan = plan;
    this.config = cfg;
    this.phase = "ready";
    this.paused = false;
    this.exIdx = 0;
    this.setIdx = 0;
    this.results = [];
    this.startRepsL = null;
    this.startRepsR = null;
    this.carryBaselineL = null;
    this.carryBaselineR = null;
    this.unloadSince = null;
    this.targetReached = false;
    this.targetHitMono = 0;
    this.autoUnloadSent = false;
    this.peakL = 0;
    this.peakR = 0;
    this.weightApplied = false;
    this.lastWeightAttempt = -10;
    this.sessionStartWall = this.wall();
    this.sessionStartMono = this.mono();
    this.sessionEndMono = null;
    this.sessionId = makeId() + makeId().slice(0, 2);

    const [ex, s] = this.currentExSet();
    if (ex && s) {
      this.message = `Ready: ${ex.name} Set 1 — ${s.weight_kg} kg/cable, ${s.reps} reps. Press handle to start.`;
    }
    await this.applyTarget(true);
    this.notify();
    return this.snapshot();
  }

  private resetIdle(msg = ""): void {
    this.phase = "idle";
    this.paused = false;
    this.plan = null;
    this.results = [];
    this.exIdx = 0;
    this.setIdx = 0;
    this.message = msg;
    this.weightApplied = false;
    this.targetReached = false;
    this.sessionStartMono = 0;
    this.sessionEndMono = null;
    this.unloadSince = null;
    this.carryBaselineL = null;
    this.carryBaselineR = null;
  }

  private async enterActive(now: number): Promise<void> {
    const [ex, s] = this.currentExSet();
    if (!ex || !s) {
      this.finishSession("completed");
      return;
    }
    this.phase = "active";
    this.activeStartedMono = now;
    // Carry baseline from end of previous set (or session start) so reps pulled during
    // rest / ready count toward this set instead of being erased:
    if (this.carryBaselineL !== null && this.carryBaselineR !== null) {
      this.startRepsL = this.carryBaselineL;
      this.startRepsR = this.carryBaselineR;
    } else {
      this.startRepsL = Math.trunc(Number(this.lastTel.reps_l ?? 0));
      this.startRepsR = Math.trunc(Number(this.lastTel.reps_r ?? 0));
    }
    this.unloadSince = null;
    this.targetReached = false;
    this.targetHitMono = 0;
    this.autoUnloadSent = false;
    this.peakL = Number(this.lastTel.force_kg_l ?? 0);
    this.peakR = Number(this.lastTel.force_kg_r ?? 0);
    this.message = `Set ${this.flatSetNumber()}: ${ex.name} — ${s.weight_kg} kg × ${s.reps} reps. Go!`;
    this.notify();
  }

  private async applyTarget(force = false): Promise<void> {
    if (!this.config.auto_set_weight) return;
    if (this.lastLoaded) return;
    if (!this.cb.isConnected()) return;
    const now = this.mono();
    if (!force && now - this.lastWeightAttempt < 1.2) return;
    this.lastWeightAttempt = now;
    const [ex, s] = this.currentExSet();
    if (!ex || !s) return;
    try {
      await this.cb.applyWeight(Number(s.weight_kg), ex.mode);
      this.weightApplied = true;
    } catch (err) {
      this.weightApplied = false;
      this.message = `Weight set pending (${ex.name} ${s.weight_kg} kg ${ex.mode}): ${(err as Error).message || err}`;
    }
  }

  private advancePointer(): boolean {
    if (!this.plan) return false;
    this.setIdx++;
    while (this.exIdx < this.plan.exercises.length && this.setIdx >= this.plan.exercises[this.exIdx].sets.length) {
      this.exIdx++;
      this.setIdx = 0;
    }
    return this.exIdx < this.plan.exercises.length;
  }

  private saveHistory(status: string): void {
    const endedWall = this.wall();
    const totalReps = this.results.reduce((n, r) => n + (r.reps_done || 0), 0);
    const perEx: HistoryEntry["per_exercise"] = {};
    for (const r of this.results) {
      const d = perEx[r.exercise] ?? (perEx[r.exercise] = { sets: 0, reps: 0, weight_kg: r.weight_kg });
      d.sets++;
      d.reps += r.reps_done || 0;
    }
    const entry: HistoryEntry = {
      id: this.sessionId || makeId(),
      plan_id: this.plan?.id ?? null,
      plan_name: this.plan?.name ?? "Workout",
      status,
      started_wall: this.sessionStartWall,
      ended_wall: endedWall,
      duration_s: Math.round(Math.max(0, this.mono() - this.sessionStartMono) * 10) / 10,
      sets_completed: this.results.length,
      total_reps: totalReps,
      per_exercise: perEx,
      sets: this.results.map((r) => ({ ...r })),
    };
    const raw = this.storage.loadHistory();
    const hist = (Array.isArray(raw) ? raw : []).filter((h) => h.id !== entry.id);
    hist.push(entry);
    this.storage.saveHistory(hist.slice(-MAX_HISTORY));
  }

  private finishSession(status: "completed" | "stopped"): void {
    if (this.results.length || status === "completed") this.saveHistory(status);
    this.phase = status === "completed" ? "completed" : "idle";
    this.paused = false;
    this.sessionEndMono = this.mono();
    this.message = `Workout complete! ${this.results.length} sets logged.`;
    if (status !== "completed") {
      this.plan = null;
      this.results = [];
    }
  }

  private async completeSet(reason: string): Promise<void> {
    const [ex, s] = this.currentExSet();
    if (!ex || !s) return;
    const now = this.mono();
    const [dl, dr] = this.repsDeltas();
    const repsDone = this.repsDone();
    this.results.push({
      exercise: ex.name,
      set_number: this.setIdx + 1,
      mode: ex.mode,
      weight_kg: s.weight_kg,
      target_reps: s.reps,
      reps_done: repsDone,
      reps_l: dl,
      reps_r: dr,
      target_met: repsDone >= s.reps,
      peak_force_kg_l: Math.round(this.peakL * 10) / 10,
      peak_force_kg_r: Math.round(this.peakR * 10) / 10,
      duration_s: Math.round(Math.max(0, now - this.activeStartedMono) * 10) / 10,
      reason,
      start_counter_l: this.startRepsL ?? 0,
      start_counter_r: this.startRepsR ?? 0,
      end_counter_l: Math.trunc(Number(this.lastTel.reps_l ?? 0)),
      end_counter_r: Math.trunc(Number(this.lastTel.reps_r ?? 0)),
      unload_held_s: this.unloadSince !== null ? Math.round(Math.max(0, now - this.unloadSince) * 100) / 100 : 0,
      ended_wall: Math.round(this.wall() * 100) / 100,
    });
    // Next set's baseline starts where this set ended — nothing pulled between sets is lost:
    this.carryBaselineL = Math.trunc(Number(this.lastTel.reps_l ?? 0));
    this.carryBaselineR = Math.trunc(Number(this.lastTel.reps_r ?? 0));
    this.unloadSince = null;
    this.weightApplied = false;
    this.targetReached = false;

    if (!this.advancePointer()) {
      this.finishSession("completed");
      this.notify();
      return;
    }

    const restS = Number(s.rest_s || ex.rest_s || 0);
    this.phase = "rest";
    this.restTotalS = restS;
    this.restDeadline = now + restS;
    const [nex, ns] = this.currentExSet();
    this.message = nex && ns
      ? `Set logged (${repsDone} reps). Rest ${restS}s → next: ${nex.name} ${ns.weight_kg} kg × ${ns.reps}.`
      : `Set logged (${repsDone} reps).`;
    await this.applyTarget(true);
    this.notify();
  }

  onTick(tel: WorkoutTelemetryInput, loaded: boolean): Promise<void> {
    const run = async (): Promise<void> => {
      const now = this.mono();
      const cleanTel: WorkoutTelemetryInput = {};
      for (const k of ["reps_l", "reps_r", "force_kg_l", "force_kg_r"] as const) {
        const v = tel?.[k];
        if (typeof v === "number" && Number.isFinite(v)) cleanTel[k] = v;
      }
      this.lastTel = cleanTel;
      this.lastLoaded = Boolean(loaded);

      if (this.phase === "idle" || this.phase === "completed" || this.paused) return;

      // Capture session baseline on first ready tick of set 1 before any load edge:
      if (this.phase === "ready" && this.carryBaselineL === null && this.carryBaselineR === null && this.results.length === 0) {
        this.carryBaselineL = Math.trunc(Number(this.lastTel.reps_l ?? 0));
        this.carryBaselineR = Math.trunc(Number(this.lastTel.reps_r ?? 0));
      }

      if (this.phase === "active") {
        if (typeof cleanTel.force_kg_l === "number") this.peakL = Math.max(this.peakL, cleanTel.force_kg_l);
        if (typeof cleanTel.force_kg_r === "number") this.peakR = Math.max(this.peakR, cleanTel.force_kg_r);
        const [, s] = this.currentExSet();
        if (s && this.repsDone() >= s.reps && !this.targetReached) {
          this.targetReached = true;
          this.targetHitMono = now;
          this.message = `Target reps reached (${this.repsDone()}/${s.reps})! Release handle or press Finish Set.`;
          this.notify();
        }
        if (this.config.auto_unload_on_target && this.targetReached && !this.autoUnloadSent && now - this.targetHitMono >= 1.5) {
          this.autoUnloadSent = true;
          try {
            await this.cb.unload();
          } catch {
            /* best effort */
          }
          if (this.phase === "active") await this.completeSet("auto_unload");
          return;
        }
        // Handle release: require continuous unload debounce so brief slack never ends a set,
        // and never consume sets with 0 reps (<5 s touches):
        if (this.lastLoaded) {
          this.unloadSince = null;
        } else {
          if (this.unloadSince === null) this.unloadSince = now;
          if (now - this.unloadSince >= RELEASE_DEBOUNCE_S) {
            const dur = Math.max(0, now - this.activeStartedMono);
            if (this.repsDone() === 0 && dur < MIN_SET_DURATION_S) {
              this.phase = "ready";
              this.unloadSince = null;
              this.message = "Released before reps — same set is still ready. Press handle to begin.";
              this.notify();
              return;
            }
            await this.completeSet("released");
            return;
          }
        }
      } else if (this.phase === "ready") {
        if (!this.weightApplied) await this.applyTarget();
        if (this.lastLoaded) await this.enterActive(now);
      } else if (this.phase === "rest") {
        if (!this.weightApplied) await this.applyTarget();
        if (this.lastLoaded) {
          // Handle loaded during rest = starting next set early with carry-over baseline:
          await this.enterActive(now);
          return;
        }
        if (now >= this.restDeadline) {
          this.phase = "ready";
          const [nex, ns] = this.currentExSet();
          if (nex && ns) {
            this.message = `Rest over — ready for ${nex.name} (${ns.weight_kg} kg × ${ns.reps}). Press handle to start.`;
          }
          this.notify();
        }
      }
    };
    const next = this.tickChain.then(run, run);
    this.tickChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  async action(cmd: WorkoutAction): Promise<WorkoutSnapshot> {
    const c = String(cmd || "").trim().toLowerCase();
    const now = this.mono();

    if (c === "pause") {
      if (this.running && !this.paused) {
        this.paused = true;
        if (this.phase === "rest") this.pauseRestRemaining = Math.max(0, this.restDeadline - now);
        this.message = "Workout paused.";
      }
    } else if (c === "resume") {
      if (this.paused) {
        this.paused = false;
        this.unloadSince = null;
        if (this.phase === "rest") this.restDeadline = now + this.pauseRestRemaining;
        this.message = "Workout resumed.";
      }
    } else if (c === "skip_rest" || c === "next") {
      if (this.phase === "rest" && !this.paused) {
        this.phase = "ready";
        const [nex, ns] = this.currentExSet();
        this.message = nex && ns ? `Skipped rest — ready for ${nex.name} ${ns.weight_kg} kg × ${ns.reps}.` : "Ready.";
        await this.applyTarget(true);
      }
    } else if (c === "begin_set") {
      if ((this.phase === "ready" || this.phase === "rest") && !this.paused) {
        await this.enterActive(now);
      }
    } else if (c === "finish_set") {
      if (this.phase === "active") {
        try {
          await this.cb.unload();
        } catch {
          /* best effort */
        }
        this.lastLoaded = false;
        this.paused = false;
        await this.completeSet("finish_set");
      }
    } else if (c === "skip_set") {
      if ((this.phase === "ready" || this.phase === "rest") && !this.paused) {
        this.carryBaselineL = Math.trunc(Number(this.lastTel.reps_l ?? 0));
        this.carryBaselineR = Math.trunc(Number(this.lastTel.reps_r ?? 0));
        this.unloadSince = null;
        if (!this.advancePointer()) this.finishSession("completed");
        else {
          this.phase = "ready";
          this.weightApplied = false;
          this.message = "Skipped set — ready for next target.";
          await this.applyTarget(true);
        }
      }
    } else if (c === "skip_exercise") {
      if (this.phase === "ready" || this.phase === "active" || this.phase === "rest") {
        this.carryBaselineL = Math.trunc(Number(this.lastTel.reps_l ?? 0));
        this.carryBaselineR = Math.trunc(Number(this.lastTel.reps_r ?? 0));
        this.unloadSince = null;
        if (this.lastLoaded) {
          try {
            await this.cb.unload();
          } catch {
            /* best effort */
          }
          this.lastLoaded = false;
        }
        if (this.plan) {
          this.exIdx++;
          this.setIdx = 0;
          if (this.exIdx >= this.plan.exercises.length) this.finishSession("completed");
          else {
            this.phase = "ready";
            this.weightApplied = false;
            this.message = "Skipped exercise — ready for next exercise.";
            await this.applyTarget(true);
          }
        }
      }
    } else if (c === "stop") {
      if (this.phase !== "idle") {
        if (this.lastLoaded) {
          try {
            await this.cb.unload();
          } catch {
            /* best effort */
          }
          this.lastLoaded = false;
        }
        if (this.results.length) this.saveHistory("stopped");
        this.phase = "idle";
        this.paused = false;
        this.plan = null;
        this.results = [];
        this.message = "Workout stopped (Unload sent if loaded; partial sets saved).";
      }
    } else if (c === "dismiss") {
      if (this.phase === "completed") this.resetIdle("");
    } else {
      throw new Error(`Unknown workout action ${JSON.stringify(cmd)}.`);
    }

    this.notify();
    return this.snapshot();
  }

  snapshot(): WorkoutSnapshot {
    const now = this.mono();
    const [ex, s] = this.currentExSet();
    const exCount = ex ? ex.sets.length : 0;
    const restRemaining =
      this.phase === "rest" && !this.paused
        ? Math.max(0, this.restDeadline - now)
        : this.phase === "rest" && this.paused
          ? this.pauseRestRemaining
          : 0;
    const [dl, dr] = this.repsDeltas();
    const activeWithEx = this.phase === "active" && !!ex;
    const elapsed = this.sessionStartMono
      ? Math.round(Math.max(0, (this.sessionEndMono ?? now) - this.sessionStartMono))
      : 0;

    return {
      running: this.running,
      phase: this.phase,
      paused: this.paused,
      plan_id: this.plan?.id ?? null,
      plan_name: this.plan?.name ?? "",
      exercise_index: this.exIdx,
      exercise_name: ex ? ex.name : "",
      image: ex?.image ?? null,
      image_mirror: ex ? Boolean(ex.image_mirror ?? false) : false,
      mode: ex ? ex.mode : null,
      set_in_exercise: ex ? this.setIdx + 1 : 0,
      exercise_set_count: exCount,
      flat_set_number: ex ? this.flatSetNumber() : 0,
      total_sets: this.totalPlannedSets(),
      sets_done_count: this.results.length,
      target_weight_kg: s ? s.weight_kg : null,
      target_reps: s ? s.reps : null,
      rep_source: ex ? ex.rep_source : "max",
      reps_done: activeWithEx ? this.repsDone() : 0,
      reps_l: activeWithEx ? dl : 0,
      reps_r: activeWithEx ? dr : 0,
      target_reached: this.phase === "active" ? this.targetReached : false,
      peak_force_l: this.phase === "active" ? Math.round(this.peakL * 10) / 10 : 0,
      peak_force_r: this.phase === "active" ? Math.round(this.peakR * 10) / 10 : 0,
      rest_remaining_s: Math.round(restRemaining * 10) / 10,
      rest_total_s: this.restTotalS || 0,
      auto_set_weight: this.config.auto_set_weight,
      auto_unload_on_target: this.config.auto_unload_on_target,
      message: this.message,
      results: this.results.map((r) => ({ ...r })),
      plan: this.plan ? JSON.parse(JSON.stringify(this.plan)) : null,
      elapsed_s: elapsed,
    };
  }
}
