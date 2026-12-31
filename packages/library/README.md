# innodigym-web (TypeScript library)

Zero-dependency, fully typed TypeScript library for controlling **Innodigym P1** smart gyms (P1 Max / Plus / Lite) from a browser via **Web Bluetooth** — or from Node with any custom `BleTransport`.

## Install

```bash
npm install innodigym-web
```

## Browser quick start (Web Bluetooth)

Call `connectWithPicker()` (or `navigator.bluetooth.requestDevice`) from a **user click handler** on an `https://` page (or `localhost`) in Chrome / Edge:

```ts
import {
  InnodigymClient,
  WebBluetoothTransport,
  requestP1Device,
  type BluetoothDeviceLike,
} from "innodigym-web";

let client: InnodigymClient | null = null;

async function connectFromButtonClick() {
  const device: BluetoothDeviceLike = await requestP1Device(); // native browser picker
  const transport = new WebBluetoothTransport(device);
  client = new InnodigymClient(transport, {
    allowLoad: false, // remote Load (05 04) stays OFF unless explicitly enabled
    onTelemetry: (_tel, dict) => {
      console.log("force L/R kg:", dict.force_kg_l, dict.force_kg_r, "reps L/R:", dict.reps_l, dict.reps_r);
    },
    onDisconnected: () => console.warn("Bluetooth link dropped"),
  });
  await client.connect();

  // Set target weight while unloaded (never turns resistance on):
  await client.setWeight(8.5, "standard");

  // Stop resistance immediately:
  // await client.unload();
}
```

Reconnect without a picker to a previously granted device:

```ts
import { getGrantedDevices, WebBluetoothTransport, InnodigymClient } from "innodigym-web";

const granted = await getGrantedDevices();
const dev = granted[0];
if (dev) {
  const client = new InnodigymClient(new WebBluetoothTransport(dev));
  await client.connect();
}
```

## Guided workout engine

`WorkoutEngine` is pure TypeScript with injected BLE callbacks and optional clock functions — runs in the browser or in Node tests.

```ts
import { WorkoutEngine, createLocalStorageStorage } from "innodigym-web";

const engine = new WorkoutEngine(createLocalStorageStorage("innodigym"), {
  isConnected: () => client?.isConnected ?? false,
  applyWeight: (kg, mode) => client!.setWeight(kg, mode),
  unload: () => client!.unload(),
  onChange: () => renderWorkout(engine.snapshot()),
});

const plan = engine.savePlan({
  name: "My Push",
  exercises: [
    { name: "Chest Press L", mode: "standard", rep_source: "left", sets: [{ weight_kg: 8, reps: 8, rest_s: 60 }] },
    { name: "Chest Press R", mode: "standard", rep_source: "right", image_mirror: true, sets: [{ weight_kg: 8, reps: 8, rest_s: 60 }] },
  ],
});

await engine.start(plan.id);
// Feed telemetry + loaded state on every poll / button event:
await engine.onTick({ reps_l: 10, reps_r: 12, force_kg_l: 8.2, force_kg_r: 8.0 }, false);
```

Set-boundary behavior (`0.4.6` parity with the Python bridge):
- Handle release must stay continuously unloaded for **1.3 s** (`RELEASE_DEBOUNCE_S`) before a set auto-ends.
- A **0-rep unload under 5 s** (`MIN_SET_DURATION_S`) is treated as an accidental touch: it returns to `ready` without logging or advancing the set.
- Each set's rep baseline **carries over** from the previous set's final counter, and loading during `rest` starts the next set immediately, so reps pulled between sets are never lost.
- `rep_source: left/right` filters to one **motor/cable** counter only (machine counters are per cable, not body side) — prefer `max` unless you verified which motor your cable setup drives.

Supported actions (`WorkoutAction` union): `"pause"`, `"resume"`, `"skip_rest"`, `"begin_set"`, `"finish_set"` (also works while paused — unloads first), `"skip_set"`, `"skip_exercise"`, `"stop"`, `"dismiss"`.

Each logged set in `results` carries diagnostics (`start_counter_l/r`, `end_counter_l/r`, `unload_held_s`, `ended_wall`) to tell machine counter misses apart from app-side filtering.

## JSON & ZIP backup helpers

`createZip` / `readZip` use built-in `CompressionStream` / `DecompressionStream` (zero dependencies) and read/write the **same `.zip` archive format** (`workouts.json` + `images/...`) as the Innodigym Home Assistant bridge and Python library — so backups interchange directly.

## Safety model

- `setWeight` refuses while `LOADED`, while load state is unknown, or outside machine limits (`forceLimits` never bypasses `hardMaxKg`, default 75 kg).
- `loadExplicitlyConfirmed(confirm)` requires client `allowLoad: true` AND `confirm === true` AND fresh telemetry (<5 s) AND unloaded state.
- `cmdOutage(true, ...)` refuses to build a Load frame without `confirmLoad === true`.
- The workout engine **never auto-loads** motor resistance; it only auto-unloads (safe direction) when explicitly opted in.

## Subpath exports

- `innodigym-web` (everything)
- `innodigym-web/protocol` (pure framing, CRC-16, command builders, decoders)
- `innodigym-web/client` (`InnodigymClient`, `BleTransport`)
- `innodigym-web/webbluetooth` (`WebBluetoothTransport`, picker helpers)
- `innodigym-web/workout` (`WorkoutEngine`, `validatePlan`, `STARTER_PLANS`, storage adapters)
- `innodigym-web/zip` (`createZip`, `readZip`, `crc32`)
