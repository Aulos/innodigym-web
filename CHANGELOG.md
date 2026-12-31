# Changelog

## 0.4.6
Parity with the Innodigym bridge `0.4.6` rep-counting & set-boundary reliability fixes:
- **Release debounce (1.3 s continuous unload):** brief slack or a momentary load dip between reps no longer ends a set early.
- **Phantom-set guard:** a set that unloads with **0 counted reps in under 5 s** returns to `ready` without logging a set or advancing the set pointer.
- **Carry-over rep baseline + early start from rest:** each set starts from the previous set's final counter baseline (session start for set 1), and loading the handle during `rest` starts the next set immediately, so reps pulled between sets are counted instead of erased. `skip_set` / `skip_exercise` reset the baseline to the current counters.
- **Right load state parsed (`P[3]`):** `loaded` is true when **left OR right** motor reports loaded (`loadedAny`); recent `0C 09` handle-button push events get a **1.5 s grace window** against being clobbered by an already in-flight stale telemetry poll (fixes false "released" edges on right-cable exercises).
- **Workout ticks decoupled from telemetry timeouts:** the webapp keeps at most **one** telemetry request in flight (0.6 s, single attempt) while workout ticks run on a steady timer, so dropped replies near set end no longer stall ticks or delay auto-unload.
- **Per-set diagnostics** in results/history: `start_counter_l/r`, `end_counter_l/r`, `unload_held_s`, `ended_wall`.
- `rep_source` tip in the plan builder: machine left/right counters are per cable/motor, not body side.

Layout parity with bridge `0.4.4`/`0.4.5`: every dashboard panel is collapsible and panels stack vertically at full width.

## 0.1.0
Initial release: `innodigym-web` TypeScript library (protocol codec, Web Bluetooth client, guided workout engine, dependency-free ZIP helpers) plus the zero-backend Web Bluetooth webapp with Cloudflare 1-click deploy.
