import test from "node:test";
import assert from "node:assert/strict";
import { WorkoutEngine, MemoryStorage, validatePlan, STARTER_PLANS } from "../dist/index.js";

function makeHarness() {
  let t = 1000.0;
  let w = 1_700_000_000.0;
  const state = {
    connected: true,
    loaded: false,
    tel: { reps_l: 100, reps_r: 50, force_kg_l: 0, force_kg_r: 0 },
    weightsSent: [],
    unloads: 0,
  };
  const storage = new MemoryStorage();
  const engine = new WorkoutEngine(storage, {
    isConnected: () => state.connected,
    mono: () => t,
    wall: () => w,
    applyWeight: async (kg, mode) => {
      if (state.loaded) throw new Error("LOADED");
      state.weightsSent.push([kg, mode]);
    },
    unload: async () => {
      state.unloads++;
      state.loaded = false;
    },
  });
  return {
    engine,
    state,
    storage,
    advance(sec) { t += sec; w += sec; },
    async tick(over = {}) {
      Object.assign(state.tel, over);
      await engine.onTick({ ...state.tel }, state.loaded);
    },
  };
}

const PLAN = {
  name: "Test Push",
  exercises: [
    { name: "Bench", mode: "standard", weight_kg: 10, reps: 3, sets: 2, rest_s: 30, image: "a.gif", image_mirror: true },
    { name: "Row", mode: "eccentric", weight_kg: 12.5, reps: 4, sets: 1, rest_s: 20 },
  ],
};

test("validatePlan expands integer sets and validates bounds/modes", () => {
  const p = validatePlan(PLAN);
  assert.equal(p.exercises.length, 2);
  assert.equal(p.exercises[0].sets.length, 2);
  assert.deepEqual(p.exercises[0].sets[1], { weight_kg: 10, reps: 3, rest_s: 30 });
  assert.equal(p.exercises[0].image_mirror, true);
  assert.equal(p.exercises[0].rep_source, "max");

  assert.throws(() => validatePlan({ name: "", exercises: PLAN.exercises }));
  assert.throws(() => validatePlan({ name: "X", exercises: [{ name: "A", mode: "bad", sets: 1, weight_kg: 5, reps: 5 }] }));
  assert.throws(() => validatePlan({ name: "X", exercises: [{ name: "A", sets: [{ weight_kg: 5, reps: 0 }] }] }));
  assert.throws(() => validatePlan({ name: "X", exercises: [{ name: "A", sets: [{ weight_kg: 0.1, reps: 5 }] }] }));
});

test("start auto-sets weight while unloaded, counts reps by rep_source, and never applies while loaded", async () => {
  const h = makeHarness();
  const e = h.engine;
  const plan = validatePlan({
    name: "L/R",
    exercises: [
      { name: "Lunge L", mode: "standard", weight_kg: 6, reps: 4, sets: 1, rest_s: 15, rep_source: "left" },
    ],
  });
  await e.start(plan, { auto_set_weight: true });
  assert.equal(e.phase, "ready");
  assert.deepEqual(h.state.weightsSent, [[6, "standard"]]);
  assert.equal(h.state.weightsSent.some(([kg]) => e.phase === "active" && kg === 6), false);

  h.state.loaded = true;
  await h.tick();
  assert.equal(e.phase, "active");
  const countBefore = h.state.weightsSent.length;
  await h.tick({ reps_l: 103, reps_r: 51, force_kg_l: 8.2 });
  assert.equal(e.snapshot().reps_done, 3);
  assert.equal(e.snapshot().reps_l, 3);
  assert.equal(e.snapshot().reps_r, 1);
  assert.equal(h.state.weightsSent.length, countBefore, "must not apply weight while LOADED");

  // target reached at 4 left reps:
  await h.tick({ reps_l: 104 });
  assert.equal(e.snapshot().target_reached, true);
  assert.equal(e.snapshot().message.includes("Target reps reached"), true);
});

test("finish_set unloads, logs result, enters rest, applies next weight unloaded, and advances after rest", async () => {
  const h = makeHarness();
  const e = h.engine;
  await e.start(validatePlan(PLAN));
  h.state.loaded = true;
  await h.tick();
  await h.tick({ reps_l: 103, reps_r: 52 });
  const unloadsBefore = h.state.unloads;

  await e.action("finish_set");
  assert.equal(h.state.unloads, unloadsBefore + 1);
  assert.equal(e.phase, "rest");
  assert.equal(e.results.length, 1);
  assert.equal(e.results[0].reps_done, 3);
  assert.equal(e.results[0].target_met, true);
  assert.deepEqual(h.state.weightsSent[h.state.weightsSent.length - 1], [10, "standard"]);

  const rem1 = e.snapshot().rest_remaining_s;
  h.advance(10);
  await h.tick();
  assert.ok(e.snapshot().rest_remaining_s < rem1 - 9);

  // pause freezes rest timer:
  await e.action("pause");
  const remPaused = e.snapshot().rest_remaining_s;
  h.advance(20);
  await h.tick();
  assert.equal(e.snapshot().rest_remaining_s, remPaused);
  await e.action("resume");

  h.advance(30);
  await h.tick();
  assert.equal(e.phase, "ready");
  assert.equal(e.exIdx, 0);
  assert.equal(e.setIdx, 1);
});

test("finish_set while paused unloads and completes; skip_set skips without logging", async () => {
  const h = makeHarness();
  const e = h.engine;
  await e.start(validatePlan(PLAN));
  h.state.loaded = true;
  await h.tick();
  await e.action("pause");
  assert.equal(e.paused, true);
  const ub = h.state.unloads;
  await e.action("finish_set");
  assert.equal(h.state.unloads, ub + 1);
  assert.equal(e.paused, false);
  assert.equal(e.phase, "rest");
  assert.equal(e.results.length, 1);

  // skip_set in rest while not paused -> advances without logging:
  await e.action("skip_set");
  assert.equal(e.phase, "ready");
  assert.equal(e.results.length, 1);
  assert.equal(e.exIdx, 1);
  assert.equal(e.setIdx, 0);
});

test("skip_exercise unloads if loaded and skips remaining sets of that exercise", async () => {
  const h = makeHarness();
  const e = h.engine;
  await e.start(validatePlan(PLAN));
  h.state.loaded = true;
  await h.tick();
  await e.action("skip_exercise");
  assert.equal(h.state.loaded, false);
  assert.equal(e.phase, "ready");
  assert.equal(e.exIdx, 1);
  assert.equal(e.setIdx, 0);
});

test("release grace & completion history details", async () => {
  const h = makeHarness();
  const e = h.engine;
  await e.start({ name: "Single", exercises: [{ name: "Squat", mode: "standard", weight_kg: 8, reps: 2, sets: 1, rest_s: 0 }] });
  h.state.loaded = true;
  await h.tick();
  h.advance(1);
  h.state.loaded = false;
  await h.tick({ reps_l: 102 });
  // Release now requires 1.3s continuous unload (0.4.6 debounce) before auto-completing:
  assert.equal(e.phase, "active");
  h.advance(1.4);
  await h.tick();
  assert.equal(e.phase, "completed");
  assert.equal(e.results.length, 1);
  const snap = e.snapshot();
  assert.ok(snap.elapsed_s >= 2);
  const hist = e.history(5);
  assert.equal(hist.length, 1);
  assert.equal(hist[0].status, "completed");
  assert.equal(hist[0].total_reps, 2);
  assert.equal(hist[0].per_exercise["Squat"].sets, 1);

  await e.action("dismiss");
  assert.equal(e.phase, "idle");

  // stop mid-workout saves partial history & resets:
  await e.start({ name: "S2", exercises: [{ name: "Press", weight_kg: 5, reps: 5, sets: 2, rest_s: 10 }] });
  await e.action("begin_set");
  await e.action("finish_set");
  await e.action("stop");
  assert.equal(e.phase, "idle");
  assert.equal(e.plan, null);
  assert.equal(e.history(5)[0].status, "stopped");
});

test("release debounce (1.3s continuous unload) ignores brief slack and resets on reload", async () => {
  const h = makeHarness();
  const e = h.engine;
  await e.start(validatePlan(PLAN)); // target 3 reps, rest 30s
  await h.tick(); // session baseline (reps 100/50)
  h.state.loaded = true;
  await h.tick({ reps_l: 100 });
  assert.equal(e.phase, "active");

  h.advance(3.0);
  h.state.loaded = false;
  await h.tick({ reps_l: 102 });
  h.advance(0.5);
  await h.tick();
  assert.equal(e.phase, "active");
  assert.equal(e.results.length, 0, "0.5s slack must not end the set");

  h.state.loaded = true;
  await h.tick();
  h.state.loaded = false;
  await h.tick();
  h.advance(1.0);
  await h.tick();
  assert.equal(e.phase, "active", "unload timer resets after a reload edge");

  h.advance(0.4);
  await h.tick();
  assert.equal(e.phase, "rest");
  assert.equal(e.results.length, 1);
  assert.equal(e.results[0].reps_done, 2);
  assert.equal(e.results[0].start_counter_l, 100);
  assert.equal(e.results[0].end_counter_l, 102);
  assert.ok(e.results[0].unload_held_s >= 1.3);
  assert.equal(typeof e.results[0].ended_wall, "number");
});

test("short zero-rep touch returns to ready without consuming a set", async () => {
  const h = makeHarness();
  const e = h.engine;
  await e.start(validatePlan(PLAN));
  const weightsBefore = h.state.weightsSent.length;
  await h.tick();
  h.state.loaded = true;
  await h.tick();
  h.advance(1.0);
  h.state.loaded = false;
  await h.tick();
  h.advance(1.4);
  await h.tick();
  assert.equal(e.phase, "ready");
  assert.equal(e.results.length, 0);
  assert.equal(e.setIdx, 0);
  assert.equal(e.exIdx, 0);
  assert.equal(h.state.weightsSent.length, weightsBefore);

  // A real set afterwards still advances normally:
  h.state.loaded = true;
  await h.tick();
  h.advance(6.0);
  h.state.loaded = false;
  await h.tick({ reps_l: 103 });
  h.advance(1.4);
  await h.tick();
  assert.equal(e.phase, "rest");
  assert.equal(e.results[0].reps_done, 3);
});

test("carry-over baseline counts reps pulled during rest and rest+" + "load starts next set early", async () => {
  const h = makeHarness();
  const e = h.engine;
  const plan = { name: "Carry", exercises: [{ name: "Row", mode: "standard", rep_source: "max", weight_kg: 5, reps: 5, sets: 2, rest_s: 30 }] };
  await e.start(plan);
  await h.tick({ reps_l: 100, reps_r: 50 });
  h.state.loaded = true;
  await h.tick({ reps_l: 100 });
  h.advance(8.0);
  h.state.loaded = false;
  await h.tick({ reps_l: 105, reps_r: 50 });
  h.advance(1.4);
  await h.tick();
  assert.equal(e.phase, "rest");
  assert.equal(e.results[0].reps_done, 5);

  h.advance(4.0);
  await h.tick({ reps_l: 106 });
  assert.equal(e.phase, "rest");
  h.state.loaded = true;
  await h.tick({ reps_l: 108 });
  assert.equal(e.phase, "active");
  assert.equal(e.snapshot().reps_done, 3);

  h.advance(8.0);
  h.state.loaded = false;
  await h.tick({ reps_l: 110 });
  h.advance(1.4);
  await h.tick();
  assert.equal(e.phase, "completed");
  assert.equal(e.results.length, 2);
  assert.equal(e.results.reduce((n, r) => n + r.reps_done, 0), 10);
});

test("plan & history persistence and import/export conflict modes", async () => {
  const h = makeHarness();
  const saved = h.engine.savePlan(validatePlan(PLAN));
  assert.ok(saved.id);
  await h.engine.start(saved.id);
  await h.engine.action("begin_set");
  await h.engine.action("finish_set");
  await h.engine.action("stop");

  const e2 = new WorkoutEngine(h.storage, {
    isConnected: () => true,
    applyWeight: () => {},
    unload: () => {},
  });
  assert.ok(e2.findPlan(saved.id));
  assert.equal(e2.history(5).length, 1);

  // Export strips builtin:
  const exported = e2.exportPlans(saved.id, false);
  assert.equal(exported.format, "innodigym-workouts");
  assert.equal(exported.plans[0].builtin, undefined);

  // Import conflict modes on non-builtin:
  const payload = { name: "Other Name", id: saved.id, exercises: PLAN.exercises };
  const rRename = e2.importPlans([payload], "rename");
  assert.equal(rRename.renamed, 1);
  assert.equal(rRename.plan_ids[0] !== saved.id, true);
  const rSkip = e2.importPlans([payload], "skip");
  assert.equal(rSkip.skipped, 1);
  const rOver = e2.importPlans([payload], "overwrite");
  assert.equal(rOver.overwritten, 1);

  // Builtin IDs are never overwritten:
  const rBuiltin = e2.importPlans([{ name: "Fake Starter", id: "starter_push", exercises: PLAN.exercises }], "overwrite");
  assert.equal(rBuiltin.renamed, 1);
  assert.equal(e2.findPlan("starter_push").name, STARTER_PLANS[0].name);

  // Atomic validation failure: invalid second plan rejects whole import without saving first:
  assert.throws(() => e2.importPlans([{ name: "ValidNew", id: "brandnew1", exercises: PLAN.exercises }, { bad: true }], "rename"));
  assert.throws(() => e2.findPlan("brandnew1"));
});

test("auto-unload on target is opt-in and unloads after 1.5s grace", async () => {
  const h = makeHarness();
  const e = h.engine;
  await e.start({ name: "AU", exercises: [{ name: "Row", weight_kg: 5, reps: 2, sets: 1, rest_s: 10 }] }, { auto_unload_on_target: true });
  h.state.loaded = true;
  await h.tick({ reps_l: 100 });
  await h.tick({ reps_l: 102 });
  assert.equal(h.state.loaded, true, "no immediate unload before grace period");
  h.advance(1.6);
  await h.tick();
  assert.equal(h.state.loaded, false);
  assert.equal(e.phase, "completed");
  assert.equal(e.results[0].reason, "auto_unload");
});
