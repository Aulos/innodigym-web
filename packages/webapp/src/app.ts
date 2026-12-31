import type { HistoryEntry, ImportConflictMode, WorkoutAction, WorkoutPlan } from "innodigym-web";
import { WebBridge, type AppState } from "./bridge.js";
import { $, announce, downloadBlob, fmt, fmtDuration, initToast, lsGet, lsSet, srSay, summarizeValues } from "./dom.js";
import { initBuilder } from "./builder.js";

declare global {
  interface Window {
    innodigymBridge?: WebBridge;
  }
}

const MODE_LABELS: Record<string, string> = {
  standard: "Standard",
  eccentric: "Eccentric",
  chain: "Chain / Spring",
  speed: "Speed (isokinetic)",
  gear: "Gear",
};

interface Sample {
  t: number;
  l: number;
  r: number;
  setL: number;
  mode: string;
}

interface WoOverview {
  presets: WorkoutPlan[];
  saved: WorkoutPlan[];
  history: HistoryEntry[];
}

interface WakeLockSentinelLike {
  release(): Promise<void>;
  addEventListener(type: string, listener: () => void): void;
}

const bridge = new WebBridge();
window.innodigymBridge = bridge;

const weightInput = $<HTMLInputElement>("weight");
const weightSlider = $<HTMLInputElement>("weight-slider");
const volSlider = $<HTMLInputElement>("volume");
const volOut = $<HTMLOutputElement>("volume-out");
const inFlight = new Set<HTMLElement>();

let lastState: AppState | null = null;
let lastWeightEditTs = 0;
let lastEventsSig = "";
let lastSampleTs = 0;
let lastSummaryTs = 0;
let samples: Sample[] = [];
let hadConnection = false;

let woOverview: WoOverview = { presets: [], saved: [], history: [] };
let woSelectedPlanId: string | null = lsGet("innodigym.woPlanId") || null;
let lastWoSelectSig = "";
let lastWoResSig = "";
let lastWoHistSig = "";
let lastWoCompSig = "";
let lastWoPhase = "idle";
let lastWoTarget = false;
let lastRestCountdownSec = -1;

let gymViewPref = lsGet("innodigym.gymView") === "1";
let gymViewSnoozed = false;
let audioCtx: AudioContext | null = null;
let wakeLockObj: WakeLockSentinelLike | null = null;
let wakeLockWanted = false;

let connUserOverride: boolean | null = null;
let expectedConnOpen = true;
let prevPanelConnected: boolean | null = null;
let expectedWoOpen = true;
let woLastPhaseForOpen = "idle";

const connDetailsEl = $<HTMLDetailsElement>("sec-conn");
const woDetailsEl = $<HTMLDetailsElement>("sec-wo");

// ---------------------------------------------------------------------------
// Collapsible panel preferences (localStorage, never clobbered by state renders)
// ---------------------------------------------------------------------------
function initCollapsiblePanels(): void {
  const initStored = (id: string, storageKey: string, defaultOpen: boolean, onOpen?: () => void) => {
    const el = $<HTMLDetailsElement>(id);
    el.open = defaultOpen;
    el.addEventListener("toggle", () => {
      lsSet(storageKey, el.open ? "1" : "0");
      onOpen?.();
    });
  };
  initStored("sec-tel", "innodigym.telOpen", lsGet("innodigym.telOpen") === "1", () => {
    if ($<HTMLDetailsElement>("sec-tel").open) requestAnimationFrame(() => { drawChart(); updateChartA11y(); });
  });
  initStored("sec-vol", "innodigym.volOpen", lsGet("innodigym.volOpen") === "1");
  initStored("sec-log", "innodigym.logOpen", lsGet("innodigym.logOpen") === "1");
  initStored("sec-w", "innodigym.wOpen", lsGet("innodigym.wOpen") === "1");

  woDetailsEl.open = lsGet("innodigym.woOpen") !== "0";
  expectedWoOpen = woDetailsEl.open;
  woDetailsEl.addEventListener("toggle", () => {
    if (woDetailsEl.open !== expectedWoOpen) {
      expectedWoOpen = woDetailsEl.open;
      lsSet("innodigym.woOpen", woDetailsEl.open ? "1" : "0");
    }
  });

  connDetailsEl.addEventListener("toggle", () => {
    if (connDetailsEl.open !== expectedConnOpen) {
      connUserOverride = connDetailsEl.open;
      expectedConnOpen = connDetailsEl.open;
    }
  });
}

// ---------------------------------------------------------------------------
// Audio & haptics & wake lock
// ---------------------------------------------------------------------------
function ensureAudio(): void {
  try {
    if (!audioCtx) {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (Ctx) audioCtx = new Ctx();
    }
    if (audioCtx && audioCtx.state === "suspended") void audioCtx.resume();
  } catch {
    /* audio optional */
  }
}

function beep(freq = 800, dur = 0.12, delay = 0): void {
  if (!audioCtx) return;
  try {
    const t0 = audioCtx.currentTime + delay;
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.type = "sine";
    o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(0.15, t0 + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    o.connect(g);
    g.connect(audioCtx.destination);
    o.start(t0);
    o.stop(t0 + dur + 0.02);
  } catch {
    /* ignore */
  }
}

function vibrate(pattern: number | number[]): void {
  try {
    if (navigator.vibrate) navigator.vibrate(pattern);
  } catch {
    /* unsupported */
  }
}

function syncWakeLock(want: boolean): void {
  wakeLockWanted = want;
  if (!want) {
    if (wakeLockObj) {
      void wakeLockObj.release().catch(() => {});
      wakeLockObj = null;
    }
    return;
  }
  const nav = navigator as Navigator & { wakeLock?: { request(type: "screen"): Promise<WakeLockSentinelLike> } };
  if (wakeLockObj || document.visibilityState !== "visible" || !nav.wakeLock) return;
  void nav.wakeLock
    .request("screen")
    .then((wl) => {
      wakeLockObj = wl;
      wl.addEventListener("release", () => {
        wakeLockObj = null;
      });
    })
    .catch(() => {
      wakeLockObj = null;
    });
}

function isGymMode(w: AppState["workout"]): boolean {
  return !gymViewSnoozed && ((w && w.phase && w.phase !== "idle") || gymViewPref);
}

function applyGymMode(w: AppState["workout"]): boolean {
  const on = isGymMode(w);
  document.body.classList.toggle("gym-mode", on);
  const b = $("gym-view-btn");
  b.setAttribute("aria-pressed", String(on));
  b.textContent = on ? "⛶ Exit" : "⛶ Gym";
  b.setAttribute("aria-label", on ? "Exit Gym view" : "Turn on Gym view");
  if (on && woDetailsEl.open !== true) {
    expectedWoOpen = true;
    woDetailsEl.open = true;
  }
  return on;
}

// ---------------------------------------------------------------------------
// In-flight button tracking & action wrapper
// ---------------------------------------------------------------------------
async function runAction(btn: HTMLButtonElement | null, fn: () => Promise<void>): Promise<void> {
  if (btn) {
    inFlight.add(btn);
    btn.disabled = true;
  }
  try {
    await fn();
  } catch (err) {
    const e = err as Error & { name?: string };
    if (e?.name === "NotFoundError" || /cancelled|cancel chooser/i.test(e?.message || "")) {
      announce("Machine selection cancelled.", "info");
    } else {
      announce(e?.message || String(err), "error");
    }
  } finally {
    if (btn) inFlight.delete(btn);
    if (lastState) render(lastState);
  }
}

// ---------------------------------------------------------------------------
// Plan helpers
// ---------------------------------------------------------------------------
function allPlans(): WorkoutPlan[] {
  return [...woOverview.saved.map((p) => ({ ...p })), ...woOverview.presets.map((p) => ({ ...p, builtin: true }))];
}

function syncWoOverview(): void {
  woOverview = bridge.overviewPlans();
  renderWoPicker();
  renderWoHistory();
}

function renderWoPicker(): void {
  const sel = $<HTMLSelectElement>("wo-select");
  const sig = JSON.stringify([
    woOverview.presets.map((p) => p.id + ":" + p.name),
    woOverview.saved.map((p) => p.id + ":" + p.name),
  ]);
  if (sig !== lastWoSelectSig) {
    lastWoSelectSig = sig;
    sel.textContent = "";
    const addGroup = (label: string, plans: WorkoutPlan[]) => {
      if (!plans.length) return;
      const og = document.createElement("optgroup");
      og.label = label;
      plans.forEach((p) => {
        const o = document.createElement("option");
        o.value = p.id;
        o.textContent = p.name;
        og.appendChild(o);
      });
      sel.appendChild(og);
    };
    addGroup("Saved plans", woOverview.saved);
    addGroup("Starter plans", woOverview.presets);
  }
  const plans = allPlans();
  if (!plans.length) return;
  const fallback = (woOverview.saved[0] || plans[0]).id;
  const want = woSelectedPlanId || sel.value || fallback;
  sel.value = plans.some((p) => p.id === want) ? want : fallback;
  woSelectedPlanId = sel.value;
  lsSet("innodigym.woPlanId", woSelectedPlanId);
  renderWoPreview();
}

function renderWoPreview(): void {
  const box = $("wo-preview");
  box.textContent = "";
  const p = allPlans().find((x) => x.id === woSelectedPlanId);
  if (!p) { box.textContent = "No plans available."; return; }
  const totalSets = p.exercises.reduce((n, ex) => n + ex.sets.length, 0);
  const head = document.createElement("p");
  head.className = "small";
  head.style.margin = "0 0 0.4rem";
  head.textContent = `${p.exercises.length} exercise${p.exercises.length === 1 ? "" : "s"} · ${totalSets} sets total`;
  box.appendChild(head);

  for (const ex of p.exercises) {
    const el = document.createElement("div");
    el.className = "wo-preview-item";
    if (ex.image) {
      const im = document.createElement("img");
      im.className = "wo-thumb";
      im.loading = "lazy";
      im.alt = ex.name;
      im.src = bridge.resolveImageUrl(ex.image);
      if (ex.image_mirror) im.style.transform = "scaleX(-1)";
      el.appendChild(im);
    }
    const txt = document.createElement("div");
    const repsTxt = summarizeValues(ex.sets.map((s) => s.reps));
    const kgTxt = summarizeValues(ex.sets.map((s) => s.weight_kg));
    const restTxt = summarizeValues(ex.sets.map((s) => s.rest_s ?? ex.rest_s ?? 60));
    txt.textContent = `${ex.name}: ${ex.sets.length}× ${repsTxt} reps @ ${kgTxt} kg/cable · ${MODE_LABELS[ex.mode] || ex.mode} · rest ${restTxt}s${ex.image_mirror ? " · mirrored" : ""}`;
    el.appendChild(txt);
    box.appendChild(el);
  }
}

function renderWoHistory(): void {
  const hList = woOverview.history || [];
  const sig = JSON.stringify(hList.slice(0, 8).map((x) => [x.id, x.status, x.sets_completed, x.total_reps, x.duration_s]));
  if (sig === lastWoHistSig) return;
  lastWoHistSig = sig;
  const ul = $("wo-history");
  ul.textContent = "";
  if (!hList.length) {
    const li = document.createElement("li");
    li.textContent = "No workout sessions recorded yet.";
    ul.appendChild(li);
    return;
  }
  hList.slice(0, 8).forEach((x) => {
    const li = document.createElement("li");
    li.style.fontFamily = "inherit";
    const det = document.createElement("details");
    det.style.margin = "0.15rem 0";
    const sum = document.createElement("summary");
    sum.style.minHeight = "32px";
    sum.style.color = "var(--text)";
    const dt = new Date((x.ended_wall || 0) * 1000).toLocaleString();
    sum.textContent = `${dt} — ${x.plan_name}: ${x.sets_completed} sets, ${x.total_reps} reps${x.duration_s ? ", " + fmtDuration(x.duration_s) : ""} (${x.status})`;
    det.appendChild(sum);
    const per = x.per_exercise || {};
    const names = Object.keys(per);
    if (names.length) {
      const sub = document.createElement("ul");
      sub.className = "small muted";
      names.forEach((n) => {
        const d = per[n];
        const item = document.createElement("li");
        item.textContent = `${n}: ${d.sets} sets, ${d.reps} reps @ ${d.weight_kg} kg/cable`;
        sub.appendChild(item);
      });
      det.appendChild(sub);
    }
    li.appendChild(det);
    ul.appendChild(li);
  });
}

// ---------------------------------------------------------------------------
// Completion summary
// ---------------------------------------------------------------------------
function renderWoCompletion(w: AppState["workout"]): void {
  const box = $("wo-complete-summary");
  if (w.phase !== "completed") { box.hidden = true; lastWoCompSig = ""; return; }
  const results = w.results || [];
  const sig = JSON.stringify([w.elapsed_s, results.length, results.map((r) => r.reps_done).join(",")]);
  box.hidden = false;
  if (sig === lastWoCompSig) return;
  lastWoCompSig = sig;

  box.textContent = "";
  const totalReps = results.reduce((n, r) => n + (Number(r.reps_done) || 0), 0);
  const metCount = results.filter((r) => r.target_met).length;
  const volume = results.reduce((n, r) => n + (Number(r.weight_kg) || 0) * (Number(r.reps_done) || 0), 0);

  const h3 = document.createElement("h3");
  h3.style.margin = "0.6rem 0 0.3rem";
  h3.textContent = "Session summary";
  box.appendChild(h3);

  const grid = document.createElement("div");
  grid.className = "wo-complete-grid";
  const tiles: Array<[string, string]> = [
    ["Duration", fmtDuration(w.elapsed_s)],
    ["Sets met target", `${metCount} / ${results.length}`],
    ["Total reps", String(totalReps)],
    ["Volume (kg×reps)", `${Math.round(volume)} kg`],
  ];
  tiles.forEach(([label, val]) => {
    const d = document.createElement("div");
    d.className = "metric";
    const dt = document.createElement("div");
    dt.className = "small muted";
    dt.textContent = label;
    const dd = document.createElement("div");
    dd.style.fontSize = "1.45rem";
    dd.style.fontWeight = "800";
    dd.textContent = val;
    d.append(dt, dd);
    grid.appendChild(d);
  });
  box.appendChild(grid);

  const groups: Array<{ name: string; kg: number; sets: typeof results }> = [];
  results.forEach((r) => {
    let g = groups.find((x) => x.name === r.exercise && x.kg === r.weight_kg);
    if (!g) { g = { name: r.exercise, kg: r.weight_kg, sets: [] }; groups.push(g); }
    g.sets.push(r);
  });
  const wrap = document.createElement("div");
  wrap.style.overflowX = "auto";
  const table = document.createElement("table");
  const thead = document.createElement("thead");
  const hr = document.createElement("tr");
  ["Exercise", "kg", "Reps per set", "Met"].forEach((t) => {
    const th = document.createElement("th");
    th.scope = "col";
    th.textContent = t;
    hr.appendChild(th);
  });
  thead.appendChild(hr);
  table.appendChild(thead);
  const tb = document.createElement("tbody");
  groups.forEach((g) => {
    const tr = document.createElement("tr");
    const vals = [g.name, String(g.kg), g.sets.map((s) => s.reps_done).join(" / "), `${g.sets.filter((s) => s.target_met).length}/${g.sets.length} ✓`];
    vals.forEach((v) => {
      const td = document.createElement("td");
      td.textContent = v;
      tr.appendChild(td);
    });
    tb.appendChild(tr);
  });
  table.appendChild(tb);
  wrap.appendChild(table);
  box.appendChild(wrap);
}

const REP_SOURCE_LABELS: Record<string, string> = { max: "higher side (max)", min: "lower side (min)", left: "left side", right: "right side" };
const REP_SOURCE_SHORT: Record<string, string> = { left: "Left reps", right: "Right reps", min: "Min L/R reps", max: "Max L/R reps" };

function renderWorkout(s: AppState): void {
  const w = s.workout;
  const activeView = !!(w.phase && w.phase !== "idle");
  $("wo-setup").hidden = activeView;
  $("wo-active").hidden = !activeView;

  applyGymMode(w);
  syncWakeLock(!!w.running || document.body.classList.contains("gym-mode"));

  if (w.phase === "idle" && lastWoPhase !== "idle") gymViewSnoozed = false;
  if ((w.phase === "completed" || w.phase === "idle") && lastWoPhase !== w.phase && lastWoPhase !== "idle") {
    syncWoOverview();
  }
  if (w.phase !== lastWoPhase) {
    $("wo-results-details").hidden = false;
    $<HTMLDetailsElement>("wo-results-details").open = w.phase === "completed";
    lastRestCountdownSec = -1;
  }
  if (activeView && woLastPhaseForOpen === "idle") {
    expectedWoOpen = true;
    woDetailsEl.open = true;
  }
  woLastPhaseForOpen = w.phase || "idle";

  // Workouts panel summary (0.4.5 style):
  const wsb = $("wo-summary-badge");
  if (!activeView) {
    const pObj = allPlans().find((x) => x.id === woSelectedPlanId);
    wsb.className = "badge";
    wsb.textContent = "Idle";
    $("wo-summary-sub").textContent = pObj ? `${pObj.name} · ready to start` : "Pick a plan and press Start";
  } else {
    wsb.className = "badge " + (w.phase === "active" ? (w.target_reached ? "ok" : "warn") : w.phase === "ready" ? "ok" : "");
    wsb.textContent = ({ ready: "READY", active: "ACTIVE SET", rest: "REST", completed: "COMPLETED ✓" } as Record<string, string>)[w.phase] || w.phase;
    $("wo-summary-sub").textContent = w.phase === "completed"
      ? `${w.sets_done_count} sets done · ${fmtDuration(w.elapsed_s)}`
      : `${w.exercise_name || "Workout"} · Set ${w.set_in_exercise}/${w.exercise_set_count} (${w.sets_done_count}/${w.total_sets} done)`;
  }

  renderWoCompletion(w);

  if (activeView) {
    const pb = $("wo-phase-badge");
    const labels: Record<string, string> = { ready: "READY — load to start", active: "ACTIVE SET", rest: "REST", completed: "COMPLETED ✓" };
    pb.textContent = labels[w.phase] || w.phase;
    pb.className = "badge " + (w.phase === "active" ? (w.target_reached ? "ok" : "warn") : w.phase === "ready" ? "ok" : "");
    $("wo-paused-badge").hidden = !w.paused;
    $("wo-progress-pill").textContent = w.plan_name
      ? `${w.plan_name} · ${w.sets_done_count}/${w.total_sets} sets · ${fmtDuration(w.elapsed_s)}`
      : fmtDuration(w.elapsed_s);

    if (w.phase === "completed") {
      $("wo-ex-line").textContent = "Workout complete";
    } else if (w.phase === "rest") {
      $("wo-ex-line").textContent = w.exercise_name
        ? `Up next: ${w.exercise_name} — Set ${w.set_in_exercise} of ${w.exercise_set_count}`
        : "Rest";
    } else {
      $("wo-ex-line").textContent = w.exercise_name
        ? `${w.exercise_name} — Set ${w.set_in_exercise} of ${w.exercise_set_count}`
        : "Get ready";
    }
    const msgText = w.message || "";
    const boilerplate = /^Set \d+: .* reps\. Go!$/.test(msgText);
    $("wo-msg").hidden = boilerplate || !msgText;
    $("wo-msg").textContent = msgText;

    const refCard = $("wo-ref-card");
    const refImg = $<HTMLImageElement>("wo-ref-img");
    const imgSrc = w.phase === "completed" ? "" : bridge.resolveImageUrl(w.image);
    if (!imgSrc) {
      refCard.hidden = true;
      refImg.dataset.u = "";
      refImg.removeAttribute("src");
    } else {
      refCard.hidden = false;
      refImg.alt = `${w.exercise_name || "Exercise"} reference`;
      if (refImg.dataset.u !== imgSrc) { refImg.dataset.u = imgSrc; refImg.src = imgSrc; }
      refImg.style.transform = w.image_mirror ? "scaleX(-1)" : "";
      $("wo-ref-cap").textContent = w.phase === "rest"
        ? `Up next: ${w.exercise_name}${w.image_mirror ? " (mirrored)" : ""}`
        : `${w.exercise_name}${w.image_mirror ? " (mirrored)" : ""}`;
    }

    $("wo-active-metrics").hidden = w.phase === "completed";
    if (w.phase === "active") {
      $("wo-reps-label").textContent = "Reps this set";
      $("wo-reps-big").textContent = `${w.reps_done} / ${w.target_reps}`;
    } else {
      $("wo-reps-label").textContent = w.phase === "rest" ? "Next set reps" : "Target reps";
      $("wo-reps-big").textContent = w.target_reps != null ? String(w.target_reps) : "—";
    }
    const rb = $<HTMLProgressElement>("wo-rep-bar");
    rb.max = w.target_reps || 1;
    rb.value = w.phase === "active" ? w.reps_done || 0 : 0;

    $("wo-rest-big").textContent = w.phase === "rest" ? `${Math.ceil(w.rest_remaining_s)}s` : "—";
    $("wo-rest-big").classList.toggle("urgent", w.phase === "rest" && Number(w.rest_remaining_s) <= 5);
    const rsb = $<HTMLProgressElement>("wo-rest-bar");
    rsb.max = w.rest_total_s || 1;
    rsb.value = w.phase === "rest" ? w.rest_remaining_s : 0;

    $("wo-reps-detail").hidden = w.phase !== "active";
    if (w.phase === "active") {
      $("wo-reps-detail").textContent = `Machine reps L ${w.reps_l ?? 0} · R ${w.reps_r ?? 0} — counting ${REP_SOURCE_LABELS[w.rep_source] || w.rep_source}`;
    }

    $("wo-target-line").hidden = w.phase === "completed";
    $("wo-target-line").textContent = w.target_weight_kg != null
      ? `Target: ${w.target_weight_kg} kg/cable · ${MODE_LABELS[w.mode || ""] || w.mode || "Standard"}${w.rep_source && w.rep_source !== "max" ? " · " + (REP_SOURCE_SHORT[w.rep_source] || w.rep_source) : ""}${w.auto_set_weight ? " · auto-weight" : " · manual weight"}`
      : "";
    $("wo-force-line").hidden = w.phase === "completed";
    const t = s.telemetry;
    $("wo-force-line").textContent = `Now force L/R: ${fmt(t.force_kg_l)} / ${fmt(t.force_kg_r)} kg · Peak set L/R: ${w.peak_force_l} / ${w.peak_force_r} kg · ${s.loaded ? "LOADED" : "unloaded"}`;

    const fin = $<HTMLButtonElement>("wo-finish-set");
    fin.hidden = w.phase !== "active";
    fin.disabled = false;
    const sr = $<HTMLButtonElement>("wo-skip-rest");
    sr.hidden = w.phase !== "rest";
    sr.disabled = !!w.paused;
    const bs = $<HTMLButtonElement>("wo-begin-set");
    bs.hidden = w.phase !== "ready";
    bs.disabled = !!w.paused;
    const ln = $<HTMLButtonElement>("wo-load-now");
    ln.hidden = !(s.allow_load && w.phase === "ready");
    ln.disabled = !s.connected || !!s.loaded || !!w.paused;

    const pauseB = $<HTMLButtonElement>("wo-pause");
    pauseB.hidden = !w.running;
    pauseB.disabled = !w.running;
    pauseB.textContent = w.paused ? "Resume" : "Pause";
    const ss = $<HTMLButtonElement>("wo-skip-set");
    ss.hidden = !(w.phase === "ready" || w.phase === "rest");
    ss.disabled = !!w.paused;
    const se = $<HTMLButtonElement>("wo-skip-ex");
    se.hidden = !w.running;
    se.disabled = !w.running;
    $("wo-dismiss").hidden = w.phase !== "completed";
    $("wo-stop").hidden = w.phase === "completed";

    $("wo-logged-count").textContent = String(resultsCount(w.results));
    const resSig = JSON.stringify(w.results || []);
    if (resSig !== lastWoResSig) {
      lastWoResSig = resSig;
      const tb = $("wo-results-body");
      tb.textContent = "";
      if (!(w.results || []).length) {
        const tr = document.createElement("tr");
        const td = document.createElement("td");
        td.colSpan = 5;
        td.textContent = "No completed sets yet.";
        tr.appendChild(td);
        tb.appendChild(tr);
      } else {
        w.results.forEach((r) => {
          const tr = document.createElement("tr");
          [r.exercise + " #" + r.set_number, String(r.weight_kg), `${r.reps_done} / ${r.target_reps}`, `${r.peak_force_kg_l} / ${r.peak_force_kg_r}`, r.target_met ? "✓" : "—"].forEach((v) => {
            const td = document.createElement("td");
            td.textContent = v;
            tr.appendChild(td);
          });
          tb.appendChild(tr);
        });
      }
    }
  }

  if (w.phase === "rest" && !w.paused) {
    const sec = Math.ceil(Number(w.rest_remaining_s) || 0);
    if (sec >= 1 && sec <= 3 && sec !== lastRestCountdownSec) {
      lastRestCountdownSec = sec;
      beep(sec === 1 ? 1046 : 784, 0.09);
    }
  }

  if (w.phase === "active" && w.target_reached && !lastWoTarget && lastWoPhase === "active") {
    beep(880, 0.12);
    beep(880, 0.12, 0.18);
    vibrate([80, 50, 80]);
    srSay(`Target reps reached, ${w.reps_done} reps`);
  }
  if (w.phase !== lastWoPhase) {
    if (w.phase === "active" && lastWoPhase === "ready") { beep(660, 0.1); srSay("Set started"); }
    if (w.phase === "ready" && lastWoPhase === "rest") { beep(784, 0.2); vibrate([120, 60, 120]); srSay("Rest over, ready for next set"); }
    if (w.phase === "completed") { beep(880, 0.15); beep(1046, 0.2, 0.2); vibrate([100, 60, 100, 60, 200]); srSay("Workout complete"); }
  }
  lastWoPhase = w.phase;
  lastWoTarget = !!w.target_reached;
}

function resultsCount(arr: unknown[]): number {
  return arr ? arr.length : 0;
}

// ---------------------------------------------------------------------------
// HUD / stream health
// ---------------------------------------------------------------------------
function updateStreamHealth(s: AppState | null): void {
  const hl = $("hud-link");
  const staleBar = $("stale-bar");
  if (!s || !s.connected) {
    staleBar.hidden = true;
    hl.className = "hud-chip";
    hl.textContent = "○ Offline";
    hl.title = "Not connected to a machine";
    return;
  }
  const age = s.telemetry_age_s;
  const stale = age == null || age > 5;
  staleBar.hidden = !stale;
  if (stale) {
    hl.className = "hud-chip err";
    hl.textContent = "⚠ Stale";
    hl.title = `No telemetry from machine for ${age != null ? age.toFixed(1) : "?"} s`;
    staleBar.textContent = "⚠ No fresh telemetry from the machine (>5 s) — check Bluetooth range and machine power. Displayed values may be stale.";
  } else {
    hl.className = "hud-chip ok";
    hl.textContent = "● Live";
    hl.title = `Receiving machine telemetry (${age != null ? age.toFixed(1) : "0.0"} s ago)`;
  }
}

// ---------------------------------------------------------------------------
// Main render
// ---------------------------------------------------------------------------
function render(s: AppState): void {
  lastState = s;
  const connected = !!s.connected;
  const t = s.telemetry;
  const info = s.info;
  const minKg = info && typeof info.min_kg === "number" ? info.min_kg : 3;
  const maxKg = info && typeof info.max_kg === "number" ? info.max_kg : 45;

  const ac = s.auto_connect;
  const ivSec = Number(ac.interval_s || 0);
  const ivTxt = ivSec <= 0 ? "off" : ivSec >= 60 && ivSec % 60 === 0 ? `${Math.round(ivSec / 60)} min` : `${Math.round(ivSec)} s`;

  // Header & connection badges:
  const cb = $("conn-badge");
  const csb = $("conn-summary-status");
  if (connected) {
    cb.className = "badge ok"; cb.textContent = "● Connected";
    csb.className = "badge ok"; csb.textContent = "● Connected";
  } else if (s.connecting) {
    cb.className = "badge warn"; cb.textContent = "◌ Connecting…";
    csb.className = "badge warn"; csb.textContent = "◌ Connecting…";
  } else {
    cb.className = "badge"; cb.textContent = "○ Disconnected";
    csb.className = ac.active ? "badge warn" : "badge"; csb.textContent = ac.active ? "◌ Auto-reconnect on" : "○ Disconnected";
  }

  if (prevPanelConnected === null) {
    prevPanelConnected = connected;
    connUserOverride = null;
  } else if (connected !== prevPanelConnected) {
    prevPanelConnected = connected;
    connUserOverride = null;
  }
  const targetConnOpen = connUserOverride !== null ? connUserOverride : !connected;
  if (connDetailsEl.open !== targetConnOpen) {
    expectedConnOpen = targetConnOpen;
    connDetailsEl.open = targetConnOpen;
  }

  const targetLabel = ac.name_hint || s.address || "saved machine";
  $("conn-summary-sub").textContent = connected
    ? `${s.address || s.model} · Auto-reconnect ${ac.enabled ? "on" : "OFF"}`
    : s.connecting
      ? `Connecting to ${targetLabel}…`
      : ac.address
        ? ac.enabled
          ? `Auto-reconnect ON · ${targetLabel} every ${ivTxt}`
          : `Auto-reconnect paused · ${targetLabel}`
        : "Not connected — choose machine below";
  $("conn-summary-sub").style.color = (connected && !ac.enabled) || (!connected && !ac.active) ? "var(--warn)" : "";

  const cCallout = $("conn-callout");
  const recBtn = $<HTMLButtonElement>("reconnect-now-btn");
  if (connected) {
    cCallout.hidden = true;
    recBtn.hidden = true;
  } else if (s.connecting) {
    cCallout.hidden = false;
    cCallout.className = "callout info";
    cCallout.textContent = s.status || "Connecting to machine…";
    recBtn.hidden = true;
  } else if (ac.address) {
    cCallout.hidden = false;
    cCallout.className = ac.enabled ? "callout info" : "callout";
    cCallout.textContent = ac.enabled
      ? `Auto-reconnect is ON — retries your saved machine automatically while this tab stays open (every ${ivTxt}). Tap Connect now to try immediately.`
      : "Auto-reconnect is OFF (manual Disconnect pauses it). Tap below to reconnect and turn auto-reconnect back on.";
    recBtn.hidden = false;
    recBtn.textContent = ac.enabled ? "Connect now" : "Connect & resume auto-connect";
    recBtn.disabled = s.connecting || inFlight.has(recBtn);
  } else {
    cCallout.hidden = false;
    cCallout.className = "callout info";
    cCallout.textContent = 'Not connected yet. Tap "Choose machine…" to open the browser Bluetooth picker and pair with your P1 gym.';
    recBtn.hidden = true;
  }
  $("disconnect-note").hidden = !connected;

  const pairBtn = $<HTMLButtonElement>("pair-btn");
  pairBtn.textContent = connected ? "Switch machine…" : "Choose machine…";
  pairBtn.disabled = s.connecting || inFlight.has(pairBtn);
  const discBtn = $<HTMLButtonElement>("disconnect-btn");
  discBtn.disabled = (!connected && !s.connecting) || inFlight.has(discBtn);

  const acChk = $<HTMLInputElement>("auto-conn-chk");
  if (document.activeElement !== acChk) acChk.checked = !!ac.enabled;
  $("auto-conn-iv").textContent = ivTxt === "off" ? "startup only" : ivTxt;
  $("auto-conn-info").textContent = ac.address
    ? `Saved machine: ${targetLabel}${ac.enabled ? " · remembered on this browser origin" : " · auto-reconnect paused"}`
    : "Saved machine: none yet — connect once and it is remembered on this browser.";

  $("device-subtitle").textContent = connected ? `${s.model} · direct Web Bluetooth · weights per cable` : "P1 series · direct Web Bluetooth · weights are per cable";
  const metaBits: string[] = [];
  if (connected && s.model) metaBits.push(`Model: ${s.model}`);
  if (info && info.min_kg != null && info.max_kg != null) metaBits.push(`Range: ${info.min_kg}–${info.max_kg} kg/cable`);
  if (info && info.protocol_version != null) metaBits.push(`Protocol v${info.protocol_version}`);
  if (s.radio_fw) metaBits.push(`Radio FW: ${s.radio_fw}`);
  $("device-meta").textContent = metaBits.length ? metaBits.join("  ·  ") : "Not connected — connect to read machine limits and telemetry.";

  // HUD load / kg:
  const hLoad = $("hud-load");
  if (!connected) { hLoad.className = "hud-chip"; hLoad.textContent = "○ Offline"; }
  else if (s.loaded) { hLoad.className = "hud-chip warn"; hLoad.textContent = "● LOADED"; }
  else { hLoad.className = "hud-chip ok"; hLoad.textContent = "○ IDLE"; }
  const woSnap = s.workout;
  const hudKgVal = woSnap.running && woSnap.target_weight_kg != null
    ? woSnap.target_weight_kg
    : typeof t.set_kg_l === "number" ? t.set_kg_l : null;
  $("hud-kg").textContent = hudKgVal != null ? `${hudKgVal} kg` : "— kg";
  $<HTMLButtonElement>("hud-unload").disabled = !connected || inFlight.has($("hud-unload"));
  updateStreamHealth(s);

  // Telemetry panel summary & badges:
  const lb = $("load-badge");
  if (!connected) { lb.className = "badge"; lb.textContent = "○ Disconnected"; }
  else if (s.loaded) { lb.className = "badge warn"; lb.textContent = "● LOADED — motor resistance active"; }
  else { lb.className = "badge ok"; lb.textContent = "○ IDLE — unloaded (no tension)"; }
  $("mode-badge").textContent = "Mode: " + (t.mode ? (MODE_LABELS[t.mode] || t.mode) : "—");
  $("freshness").textContent = connected && s.telemetry_age_s != null
    ? `Updated ${s.telemetry_age_s.toFixed(1)}s ago${s.poll_errors ? ` · ${s.poll_errors} timeout(s)` : ""}`
    : "No telemetry yet";

  const tsb = $("tel-summary-badge");
  if (!connected) { tsb.className = "badge"; tsb.textContent = "○ Offline"; }
  else if (s.loaded) { tsb.className = "badge warn"; tsb.textContent = "● LOADED"; }
  else { tsb.className = "badge ok"; tsb.textContent = "○ IDLE"; }
  const modeShort = t.mode ? (MODE_LABELS[t.mode] || t.mode).split(" ")[0] : "—";

  $("m-force-l").textContent = fmt(t.force_kg_l);
  $("m-force-r").textContent = fmt(t.force_kg_r);
  const hasSet = typeof t.set_kg_l === "number" || typeof t.set_kg_r === "number";
  const symSet = typeof t.set_kg_l === "number" && (t.set_kg_l === t.set_kg_r || typeof t.set_kg_r !== "number");
  const mSetTxt = hasSet ? (symSet ? fmt(t.set_kg_l) : `${fmt(t.set_kg_l)}/${fmt(t.set_kg_r)}`) : "—";
  $("m-set").textContent = mSetTxt;
  const hasReps = typeof t.reps_l === "number" || typeof t.reps_r === "number";
  $("m-reps").textContent = hasReps ? `${t.reps_l ?? "—"} / ${t.reps_r ?? "—"}` : "—";
  const hasPos = typeof t.pos_l === "number" || typeof t.pos_r === "number";
  $("m-pos").textContent = hasPos ? `${t.pos_l ?? "—"} / ${t.pos_r ?? "—"}` : "—";
  $("m-vel").textContent = t.vel_signed != null ? String(t.vel_signed) : "—";

  const setTxtForSub = typeof t.set_kg_l === "number" ? `${mSetTxt} kg` : "—";
  $("tel-summary-sub").textContent = connected
    ? `${modeShort} · Set ${setTxtForSub} · Force ${fmt(t.force_kg_l)}/${fmt(t.force_kg_r)} kg`
    : "Connect to view live force, chart and samples";

  const barL = $<HTMLProgressElement>("bar-force-l");
  const barR = $<HTMLProgressElement>("bar-force-r");
  barL.max = maxKg; barR.max = maxKg;
  barL.value = Math.min(maxKg, Math.max(0, t.force_kg_l || 0));
  barR.value = Math.min(maxKg, Math.max(0, t.force_kg_r || 0));

  // Weight controls:
  weightInput.min = String(minKg);
  weightInput.max = String(maxKg);
  weightSlider.min = String(minKg);
  weightSlider.max = String(maxKg);
  $("weight-hint").textContent = `Machine limit: ${minKg}–${maxKg} kg per cable (≈ ${2 * minKg}–${2 * maxKg} kg combined). Set only while unloaded.`;

  const wLockedByLoad = !!s.loaded;
  const woAutoOwnsWeight = !!(s.workout && s.workout.running && s.workout.auto_set_weight);
  const weightLocked = !connected || wLockedByLoad || woAutoOwnsWeight;
  const editingWeight = document.activeElement === weightInput || Date.now() - lastWeightEditTs < 8000;
  const rawW = typeof t.set_kg_l === "number" && t.set_kg_l > 0 ? t.set_kg_l : minKg;
  if (connected && !editingWeight) {
    const syncW = Math.min(maxKg, Math.max(minKg, rawW));
    weightInput.value = String(syncW);
    weightSlider.value = String(syncW);
    if (t.mode) {
      const radio = document.querySelector<HTMLInputElement>(`input[name="mode"][value="${t.mode}"]`);
      if (radio) radio.checked = true;
    }
  }
  weightInput.disabled = weightLocked;
  weightSlider.disabled = weightLocked;
  document.querySelectorAll<HTMLInputElement>('input[name="mode"]').forEach((r) => { r.disabled = weightLocked; });
  document.querySelectorAll<HTMLButtonElement>("[data-wstep]").forEach((b) => { b.disabled = weightLocked; });
  const wBtn = $<HTMLButtonElement>("weight-btn");
  wBtn.disabled = weightLocked || inFlight.has(wBtn);

  const lockMsg = $("weight-lock-reason");
  if (wLockedByLoad && connected) {
    lockMsg.hidden = false;
    lockMsg.textContent = "Unload first to change resistance — machine reports LOADED.";
  } else if (woAutoOwnsWeight && connected) {
    lockMsg.hidden = false;
    lockMsg.textContent = "Guided workout auto-weight is ON — target weight is managed between sets. Turn auto-weight off at workout start for manual control.";
  } else {
    lockMsg.hidden = true;
  }
  $<HTMLButtonElement>("unload-btn").disabled = !connected || inFlight.has($("unload-btn"));

  const allowChk = $<HTMLInputElement>("allow-load-chk");
  if (document.activeElement !== allowChk) allowChk.checked = !!s.allow_load;
  $("load-section").hidden = !s.allow_load;
  const loadB = $<HTMLButtonElement>("load-btn");
  loadB.disabled = !connected || !!s.loaded || inFlight.has(loadB);

  const wBadge = $("w-summary-badge");
  wBadge.textContent = connected ? `${mSetTxt} kg` : "Offline";
  wBadge.className = "badge num" + (connected && s.loaded ? " warn" : "");
  $("w-summary-sub").textContent = !connected
    ? "Connect to adjust weight & resistance mode"
    : s.loaded
      ? `Mode: ${modeShort} · LOADED — unload first to change`
      : woAutoOwnsWeight
        ? `Mode: ${modeShort} · Workout auto-weight ON`
        : `Mode: ${modeShort} · Unloaded — tap to adjust`;

  // Volume:
  $("vol-current").textContent = s.volume != null ? String(s.volume) : "—";
  $("vol-summary-badge").textContent = s.volume != null ? `Vol ${s.volume}` : "Vol —";
  $("vol-summary-sub").textContent = s.volume === 0
    ? "Currently muted (0/10) — tap to change"
    : s.volume != null
      ? `Buzzer level ${s.volume}/10 — tap to change`
      : "Buzzer level — connect to read";
  if (s.volume != null && document.activeElement !== volSlider) {
    volSlider.value = String(s.volume);
    volOut.value = String(s.volume);
  }
  const vBtn = $<HTMLButtonElement>("volume-btn");
  const vMute = $<HTMLButtonElement>("volume-mute");
  vBtn.disabled = !connected || inFlight.has(vBtn);
  vMute.disabled = !connected || inFlight.has(vMute);

  // Status & events:
  $("status-line").textContent = s.status || "";
  const evSig = JSON.stringify(s.events || []);
  if (evSig !== lastEventsSig) {
    lastEventsSig = evSig;
    const ol = $("event-log");
    ol.textContent = "";
    [...(s.events || [])].reverse().forEach((ev) => {
      const li = document.createElement("li");
      const tm = document.createElement("time");
      tm.textContent = ev.ts;
      li.append(tm, document.createTextNode(ev.text));
      ol.appendChild(li);
    });
    const evs = s.events || [];
    const lastEv = evs.length ? evs[evs.length - 1] : null;
    $("log-summary-badge").textContent = String(evs.length);
    $("log-summary-sub").textContent = lastEv ? `${lastEv.ts} ${lastEv.text}` : "No events yet";
    $("log-summary-sub").title = lastEv ? `${lastEv.ts} ${lastEv.text}` : "";
  }

  // Samples & chart:
  if (connected && typeof t.force_kg_l === "number") {
    const now = performance.now();
    if (now - lastSampleTs >= 80) {
      lastSampleTs = now;
      samples.push({ t: Date.now(), l: t.force_kg_l, r: t.force_kg_r ?? 0, setL: t.set_kg_l ?? 0, mode: t.mode || "" });
      if (samples.length > 1200) samples.splice(0, samples.length - 1200);
    }
  } else if (!connected && hadConnection) {
    samples = [];
  }
  hadConnection = connected;
  drawChart();
  renderWorkout(s);
  const nowPerf = performance.now();
  if (nowPerf - lastSummaryTs > 1500 || !lastSummaryTs) {
    lastSummaryTs = nowPerf;
    updateChartA11y();
  }
}

// ---------------------------------------------------------------------------
// Canvas chart & a11y table
// ---------------------------------------------------------------------------
function windowSamples(): Sample[] {
  const cutoff = Date.now() - 30000;
  return samples.filter((p) => p.t >= cutoff);
}

function drawChart(): void {
  const canvas = $<HTMLCanvasElement>("chart");
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 10) return;
  const dpr = window.devicePixelRatio || 1;
  const w = rect.width, h = rect.height;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const pts = windowSamples();
  const padL = 38, padR = 12, padT = 12, padB = 22;
  const plotW = w - padL - padR, plotH = h - padT - padB;
  let maxY = 10;
  for (const p of pts) maxY = Math.max(maxY, p.l, p.r, p.setL);
  maxY = Math.ceil(maxY / 5) * 5 || 10;
  const lastP = pts.length ? pts[pts.length - 1] : null;
  const x0 = lastP ? lastP.t - 30000 : Date.now() - 30000;
  const xOf = (t: number) => padL + ((t - x0) / 30000) * plotW;
  const yOf = (v: number) => padT + plotH - (Math.min(v, maxY) / maxY) * plotH;

  ctx.strokeStyle = "#263659";
  ctx.fillStyle = "#a8b8d0";
  ctx.lineWidth = 1;
  ctx.font = "11px system-ui, sans-serif";
  ctx.textAlign = "right";
  [0, maxY / 2, maxY].forEach((gv) => {
    const y = yOf(gv);
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
    ctx.fillText(`${gv}kg`, padL - 5, y + 4);
  });

  if (!pts.length) {
    ctx.fillStyle = "#a8b8d0";
    ctx.textAlign = "center";
    ctx.font = "13px system-ui, sans-serif";
    ctx.fillText(lastState && lastState.connected ? "Waiting for telemetry…" : "Connect to see live force curve", w / 2, h / 2);
    return;
  }

  ctx.save();
  ctx.setLineDash([5, 4]);
  ctx.strokeStyle = "#93c5fd";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  pts.forEach((p, i) => { const x = xOf(p.t), y = yOf(p.setL); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
  ctx.stroke();
  ctx.restore();

  const line = (key: "l" | "r", color: string) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    pts.forEach((p, i) => { const x = xOf(p.t), y = yOf(p[key]); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
    ctx.stroke();
  };
  line("l", "#60a5fa");
  line("r", "#fbbf24");
}

function updateChartA11y(): void {
  const pts = windowSamples();
  if (!pts.length) {
    $("chart-summary").textContent = lastState && lastState.connected
      ? "Connected; no force samples recorded yet."
      : "No samples recorded yet — connect and pull the cables to record force.";
  } else {
    const maxL = Math.max(...pts.map((p) => p.l));
    const maxR = Math.max(...pts.map((p) => p.r));
    const secs = pts.length < 5 ? "few" : Math.max(1, Math.round((pts[pts.length - 1].t - pts[0].t) / 1000));
    $("chart-summary").textContent = `Showing ${pts.length} samples over the last ${secs} s. Peak force in window: left ${maxL.toFixed(1)} kg, right ${maxR.toFixed(1)} kg.`;
  }
  if ($<HTMLDetailsElement>("samples-details").open) {
    const tbody = $("samples-tbody");
    tbody.textContent = "";
    const recent = pts.slice(-30).reverse();
    if (!recent.length) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 5; td.textContent = "No samples yet.";
      tr.appendChild(td); tbody.appendChild(tr);
      return;
    }
    recent.forEach((p) => {
      const tr = document.createElement("tr");
      [new Date(p.t).toLocaleTimeString(), p.l.toFixed(1), p.r.toFixed(1), p.setL.toFixed(1), MODE_LABELS[p.mode] || p.mode].forEach((v) => {
        const td = document.createElement("td"); td.textContent = v; tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
  }
}

// ---------------------------------------------------------------------------
// Event bindings
// ---------------------------------------------------------------------------
function wireEvents(builder: { open(plan: WorkoutPlan | null): void }): void {
  $("pair-btn").addEventListener("click", (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    void runAction(btn, async () => {
      ensureAudio();
      await bridge.pairAndConnect();
      announce(`Connected to ${bridge.snapshot().model}.`, "success");
    });
  });

  $("reconnect-now-btn").addEventListener("click", (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    void runAction(btn, async () => {
      await bridge.connectNow(true);
      announce("Connected to saved machine — auto-reconnect enabled.", "success");
    });
  });

  $("disconnect-btn").addEventListener("click", (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    void runAction(btn, async () => {
      await bridge.disconnect(true);
      announce("Disconnected (Unload sent) — auto-reconnect is paused until next manual Connect.", "success");
    });
  });

  $("auto-conn-chk").addEventListener("change", (e) => {
    const chk = e.currentTarget as HTMLInputElement;
    bridge.setAutoConnectEnabled(chk.checked);
    announce(chk.checked ? "Auto-connect & auto-reconnect enabled for this tab." : "Auto-connect disabled.", "success");
  });

  $("allow-load-chk").addEventListener("change", (e) => {
    const chk = e.currentTarget as HTMLInputElement;
    bridge.setAllowLoad(chk.checked);
    announce(chk.checked ? "Remote Load button enabled (confirmation still required)." : "Remote Load disabled.", "success");
  });

  const doUnload = (btn: HTMLButtonElement) =>
    void runAction(btn, async () => {
      await bridge.unload();
      announce("Unload sent — resistance off.", "success");
    });
  $("unload-btn").addEventListener("click", (e) => doUnload(e.currentTarget as HTMLButtonElement));
  $("hud-unload").addEventListener("click", (e) => doUnload(e.currentTarget as HTMLButtonElement));

  $("gym-view-btn").addEventListener("click", () => {
    const w = lastState?.workout || ({ phase: "idle" } as AppState["workout"]);
    if (isGymMode(w)) {
      if (w.phase && w.phase !== "idle") gymViewSnoozed = true;
      gymViewPref = false;
      lsSet("innodigym.gymView", "0");
    } else {
      gymViewSnoozed = false;
      gymViewPref = true;
      lsSet("innodigym.gymView", "1");
    }
    if (lastState) render(lastState);
  });

  // Manual weight:
  weightInput.addEventListener("input", () => {
    lastWeightEditTs = Date.now();
    weightInput.setCustomValidity("");
    weightInput.removeAttribute("aria-invalid");
    const v = parseFloat(weightInput.value);
    if (Number.isFinite(v)) weightSlider.value = String(v);
  });
  weightSlider.addEventListener("input", () => {
    lastWeightEditTs = Date.now();
    weightInput.value = weightSlider.value;
    weightInput.setCustomValidity("");
    weightInput.removeAttribute("aria-invalid");
  });
  document.querySelectorAll<HTMLInputElement>('input[name="mode"]').forEach((r) =>
    r.addEventListener("change", () => { lastWeightEditTs = Date.now(); })
  );
  document.querySelectorAll<HTMLButtonElement>("[data-wstep]").forEach((b) =>
    b.addEventListener("click", () => {
      const delta = parseFloat(b.dataset.wstep || "0");
      const minW = parseFloat(weightInput.min) || 3, maxW = parseFloat(weightInput.max) || 45;
      const cur = Number(weightInput.value) || minW;
      const next = Math.round(Math.min(maxW, Math.max(minW, cur + delta)) * 2) / 2;
      weightInput.value = String(next);
      weightSlider.value = String(next);
      weightInput.setCustomValidity("");
      weightInput.removeAttribute("aria-invalid");
      lastWeightEditTs = Date.now();
    })
  );

  $("weight-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const w = Number(weightInput.value);
    const minW = parseFloat(weightInput.min), maxW = parseFloat(weightInput.max);
    const validInput = Number.isFinite(w) && w >= minW && w <= maxW && weightInput.value.trim() !== "";
    weightInput.setCustomValidity(validInput ? "" : `Enter a weight between ${minW} and ${maxW} kg.`);
    if (!validInput || !weightInput.checkValidity()) {
      if (!validInput) weightInput.setAttribute("aria-invalid", "true");
      weightInput.reportValidity();
      weightInput.focus();
      return;
    }
    weightInput.setCustomValidity("");
    weightInput.removeAttribute("aria-invalid");
    const checked = document.querySelector<HTMLInputElement>('input[name="mode"]:checked');
    const mode = checked ? checked.value : "standard";
    void runAction($<HTMLButtonElement>("weight-btn"), async () => {
      await bridge.setWeight(w, mode);
      announce(`Set ${MODE_LABELS[mode] || mode} at ${w} kg per cable. Press the handle button to load.`, "success");
    });
  });

  $("load-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const confirmBox = $<HTMLInputElement>("confirm-load");
    if (!confirmBox.checked) {
      confirmBox.reportValidity();
      confirmBox.focus();
      return;
    }
    void runAction($<HTMLButtonElement>("load-btn"), async () => {
      await bridge.load(true);
      confirmBox.checked = false;
      announce("Remote Load sent — press Unload or release handle to stop resistance.", "success");
    });
  });

  volSlider.addEventListener("input", () => { volOut.value = volSlider.value; });
  const sendVolume = (v: number, btn: HTMLButtonElement) =>
    void runAction(btn, async () => {
      const actual = await bridge.setVolume(v);
      const shown = actual != null ? actual : v;
      volSlider.value = String(shown);
      volOut.value = String(shown);
      announce(`Volume set to ${shown} (0 = muted).`, "success");
    });
  $("volume-form").addEventListener("submit", (e) => {
    e.preventDefault();
    sendVolume(Number(volSlider.value), $<HTMLButtonElement>("volume-btn"));
  });
  $("volume-mute").addEventListener("click", () => sendVolume(0, $("volume-mute")));

  // Workout picker & plan CRUD:
  $("wo-select").addEventListener("change", () => {
    woSelectedPlanId = $<HTMLSelectElement>("wo-select").value;
    lsSet("innodigym.woPlanId", woSelectedPlanId);
    renderWoPreview();
    if (lastState) renderWorkout(lastState);
  });

  $("wo-start-btn").addEventListener("click", () => {
    ensureAudio();
    if (!woSelectedPlanId) { announce("Select a workout plan first.", "error"); return; }
    lsSet("innodigym.woPlanId", woSelectedPlanId);
    void runAction($<HTMLButtonElement>("wo-start-btn"), async () => {
      await bridge.startWorkout(woSelectedPlanId!, {
        auto_set_weight: $<HTMLInputElement>("wo-auto-weight").checked,
        auto_unload_on_target: $<HTMLInputElement>("wo-auto-unload").checked,
      });
      announce("Workout started — press handle to begin first set.", "success");
    });
  });

  $("wo-new-btn").addEventListener("click", () => builder.open(null));
  $("wo-edit-btn").addEventListener("click", () => {
    const p = allPlans().find((x) => x.id === woSelectedPlanId);
    if (!p) return;
    const isPreset = !!p.builtin || woOverview.presets.some((x) => x.id === p.id);
    const editPlan: WorkoutPlan = {
      id: isPreset ? "" : p.id,
      name: isPreset ? p.name.replace(/ \(.*\)$/, "") + " (copy)" : p.name,
      exercises: JSON.parse(JSON.stringify(p.exercises)) as WorkoutPlan["exercises"],
      ...(isPreset ? { builtin: true } : {}),
    };
    builder.open(editPlan);
  });

  $("wo-del-btn").addEventListener("click", () => {
    const p = allPlans().find((x) => x.id === woSelectedPlanId);
    const isPreset = woOverview.presets.some((x) => x.id === woSelectedPlanId);
    if (!p || isPreset) { announce("Starter plans cannot be deleted (use Edit plan to save a copy).", "error"); return; }
    if (!window.confirm(`Delete workout plan "${p.name}"? This cannot be undone (downloaded backups are unaffected).`)) return;
    bridge.deletePlan(p.id);
    woSelectedPlanId = null;
    lsSet("innodigym.woPlanId", "");
    syncWoOverview();
    announce("Plan deleted.", "success");
  });

  // Import / Export:
  $("wo-export-one").addEventListener("click", () => {
    void runAction($<HTMLButtonElement>("wo-export-one"), async () => {
      if (!woSelectedPlanId) { announce("Select a workout plan first.", "error"); return; }
      const z = await bridge.buildExportZip(woSelectedPlanId);
      downloadBlob(new Blob([z.bytes.slice().buffer], { type: "application/zip" }), z.filename);
      announce(`Exported selected plan + ${z.imagesCount} image/animation file(s) in a ZIP archive.`, "success");
    });
  });
  $("wo-export-all").addEventListener("click", () => {
    void runAction($<HTMLButtonElement>("wo-export-all"), async () => {
      const z = await bridge.buildExportZip(null);
      if (!z.plansCount) { announce("No saved custom plans to export yet. Use Export selected to export a specific plan (including starter plans).", "info"); return; }
      downloadBlob(new Blob([z.bytes.slice().buffer], { type: "application/zip" }), z.filename);
      announce(`Exported ${z.plansCount} saved plan(s) + ${z.imagesCount} image/animation file(s) in a ZIP archive.`, "success");
    });
  });
  $("wo-export-json").addEventListener("click", () => {
    const { data, filename } = bridge.buildExportJson(null);
    if (!data.plans.length) { announce("No saved custom plans to export yet.", "info"); return; }
    downloadBlob(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }), filename);
    announce(`Exported ${data.plans.length} saved workout plan(s) as JSON (without image files).`, "success");
  });

  $("wo-import-btn").addEventListener("click", () => $<HTMLInputElement>("wo-import-file").click());
  $("wo-import-file").addEventListener("change", (e) => {
    const inp = e.currentTarget as HTMLInputElement;
    const f = inp.files && inp.files[0];
    if (!f) return;
    void runAction($<HTMLButtonElement>("wo-import-btn"), async () => {
      try {
        const bytes = new Uint8Array(await f.arrayBuffer());
        const mode = $<HTMLSelectElement>("wo-import-mode").value as ImportConflictMode;
        const d = await bridge.importData(bytes, f.name, mode);
        if (d.plan_ids.length) {
          woSelectedPlanId = d.plan_ids[0];
          lsSet("innodigym.woPlanId", woSelectedPlanId);
        }
        syncWoOverview();
        const changed = d.imported + d.renamed + d.overwritten;
        let msg = `Import done: ${d.imported} added, ${d.renamed} renamed, ${d.overwritten} overwritten, ${d.skipped} skipped.`;
        if (d.images_imported + d.images_reused > 0) {
          msg += ` Images: ${d.images_imported} restored, ${d.images_reused} reused.`;
        }
        let kind: "success" | "info" = changed > 0 ? "success" : "info";
        if (d.missing_images.length) {
          msg += ` ⚠ ${d.missing_images.length} referenced image file(s) are missing — re-upload them in Edit plan.`;
          kind = "info";
        }
        announce(msg, kind);
      } finally {
        inp.value = "";
      }
    });
  });

  // Workout player actions:
  const woAction = (action: WorkoutAction, confirmText?: string) => {
    if (confirmText && !window.confirm(confirmText)) return;
    void runAction(null, async () => {
      await bridge.workoutAction(action);
    });
  };
  $("wo-finish-set").addEventListener("click", () => woAction("finish_set"));
  $("wo-skip-rest").addEventListener("click", () => woAction("skip_rest"));
  $("wo-begin-set").addEventListener("click", () => woAction("begin_set"));
  $("wo-pause").addEventListener("click", () => {
    const w = lastState?.workout;
    woAction(w && w.paused ? "resume" : "pause");
  });
  $("wo-skip-set").addEventListener("click", () => woAction("skip_set"));
  $("wo-skip-ex").addEventListener("click", () => woAction("skip_exercise"));
  $("wo-stop").addEventListener("click", () =>
    woAction("stop", "Stop this workout now? Sets completed so far are saved, remaining sets are discarded.")
  );
  $("wo-dismiss").addEventListener("click", () => woAction("dismiss"));

  $("wo-load-now").addEventListener("click", () => {
    if (!window.confirm("Apply motor resistance now? Hold the handle or stand clear of cables.")) return;
    void runAction($<HTMLButtonElement>("wo-load-now"), async () => {
      await bridge.load(true);
    });
  });

  $("samples-details").addEventListener("toggle", updateChartA11y);
  window.addEventListener("resize", drawChart);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") syncWakeLock(wakeLockWanted);
  });
  const unlockAudioGesture = () => { if (!audioCtx || audioCtx.state === "suspended") ensureAudio(); };
  document.addEventListener("pointerdown", unlockAudioGesture, { passive: true });
  document.addEventListener("keydown", unlockAudioGesture);
}

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------
async function main(): Promise<void> {
  initToast();
  initCollapsiblePanels();

  const builder = initBuilder(
    {
      getPickerImages: () => bridge.pickerImages(),
      resolveImageUrl: (u) => bridge.resolveImageUrl(u),
      uploadImage: (f) => bridge.uploadImage(f),
      savePlan: (p) => bridge.savePlan(p),
    },
    (planId) => {
      woSelectedPlanId = planId;
      lsSet("innodigym.woPlanId", planId);
      syncWoOverview();
    }
  );

  await bridge.init();
  bridge.onState((s) => render(s));
  syncWoOverview();
  wireEvents(builder);
  render(bridge.snapshot());

  setInterval(() => updateStreamHealth(lastState), 1000);

  // Service worker offline app-shell (HTTPS only, never blocks UI):
  if (location.protocol === "https:" && "serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }

  // Capability & context notices (non-fatal — user can still view/import plans):
  if (!window.isSecureContext) {
    announce("Web Bluetooth requires HTTPS (or localhost). Open this app over https:// to connect to your machine.", "error");
  } else if (!("bluetooth" in navigator)) {
    announce("Web Bluetooth is unavailable here. Use Chrome or Edge in a top-level tab (Linux: enable chrome://flags/#enable-experimental-web-platform-features).", "error");
  }
}

void main();
