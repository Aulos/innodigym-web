// Regression: workout ticks stay unblocked by slow telemetry polls (max 1 request in flight).
import test from "node:test";
import assert from "node:assert/strict";
import { WebBridge } from "../dist/app/bridge.js";

test("loop ticks are not blocked by slow telemetry and never pile up concurrent polls", async () => {
  const bridge = new WebBridge();
  // No init(): ImageStore needs browser IndexedDB; only the poll loop is under test.

  let activePolls = 0;
  let maxActive = 0;
  let tickCalls = 0;

  const client = {
    isConnected: true,
    isLoaded: false,
    pollTelemetry: async () => {
      activePolls++;
      maxActive = Math.max(maxActive, activePolls);
      try {
        await new Promise((r) => setTimeout(r, 400));
        throw new Error("simulated dropped telemetry");
      } finally {
        activePolls--;
      }
    },
  };
  const engine = {
    running: false,
    onTick: async () => {
      tickCalls++;
    },
    action: async () => ({}),
    snapshot: () => ({}),
  };
  const priv = bridge;
  priv.emitSoon = () => {};
  priv.client = client;
  priv.engine = engine;
  priv.pollIntervalMs = 20;
  priv.loopTimerMs = 20;
  priv.startLoop();

  try {
    await new Promise((r) => setTimeout(r, 350));
  } finally {
    bridge.close();
    await new Promise((r) => setTimeout(r, 50));
  }

  assert.ok(tickCalls >= 5, `expected unblocked ticks, got ${tickCalls}`);
  assert.equal(maxActive, 1, "must never pile up concurrent telemetry requests");
});
