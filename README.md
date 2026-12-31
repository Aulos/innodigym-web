# Innodigym Web — TypeScript Library & Zero-Backend Web App

[![npm version](https://img.shields.io/npm/v/innodigym-web.svg)](https://www.npmjs.com/package/innodigym-web)
[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Aulos/innodigym-web)

Control an **Innodigym P1** smart gym (P1 Max / Plus / Lite) **directly from a browser over Web Bluetooth** — no backend server, no cloud account, no Docker container.

This is a monorepo containing:
- **`packages/library`** — [`innodigym-web`](./packages/library/README.md), a zero-dependency, fully typed TypeScript library published to **npm** (protocol codec, GATT client, Web Bluetooth transport, guided workout engine, dependency-free ZIP helpers).
- **`packages/webapp`** — a static web app (native ES modules + import map, compiled with `tsc`, no bundler) with a live force chart, Gym view, exercise-card plan builder, and `.zip` backup import/export **compatible with the Innodigym Home Assistant bridge**.

---

## 1-click deploy to Cloudflare

Click the **Deploy to Cloudflare** button above. Cloudflare will:
1. Clone this repository into your GitHub/GitLab account.
2. Preconfigure the build (`npm run build`) and deploy command (`npx wrangler deploy` using `wrangler.jsonc` Workers Static Assets — **no Worker script, no KV/D1/R2 resources**).
3. Give you an HTTPS URL `https://innodigym-web.<your-subdomain>.workers.dev`.

Every `git push` to your clone auto-redeploys. Static asset requests on Workers are free.

> **Bookmark only your production `workers.dev` URL (or a custom domain), not preview deployment URLs.** Web Bluetooth permissions, saved plans, and IndexedDB images are all scoped per origin (`localStorage` / IndexedDB / browser device permissions).

---

## Important: browser & Web Bluetooth requirements

Web Bluetooth talks to **the browser device's own Bluetooth radio**. Your phone/laptop running the web app must be within Bluetooth range of the gym.

| Platform / browser | Status |
|---|---|
| **Chrome / Edge on Android (HTTPS)** | Supported out of the box |
| **Chrome / Edge on Windows 10+ / macOS (HTTPS)** | Supported out of the box |
| **Chrome on Linux (HTTPS or localhost)** | Requires `chrome://flags/#enable-experimental-web-platform-features` on tested Chrome 159 builds |
| **Firefox** | Not supported (no implementation plans) |
| **Safari on macOS / iOS (and Chrome iOS)** | Not supported by WebKit — iOS requires a dedicated Web Bluetooth wrapper browser such as **Bluefy** |
| **Inside Home Assistant Ingress iframe** | **Won't work** — open in a separate top-level browser tab or install as a PWA |

Other essentials:
- **HTTPS (or `localhost`) is required:** plain `http://192.168.x.x` pages do not expose `navigator.bluetooth`.
- **First pairing needs one click:** browsers require a user gesture + native picker (`requestDevice()`). After permission is granted, reconnection uses `getDevices()` (`Connect now` button or automatic retry while the tab is open).
- **Keep the tab visible and awake during workouts:** P1 telemetry is **polled** (~3 Hz), not pushed when idle. Background tabs get browser timer throttling and can pause rep counting/rest beeps. The app requests **Screen Wake Lock** and keeps timers deadline-based, but for reliable reps keep the web app in the foreground.
- **One Bluetooth connection at a time:** P1 handles one BLE client cleanly. If you also run a Home Assistant bridge, **disconnect/pause that bridge** before pairing this web app (and vice versa) so they don't fight over the gym.
- **Page refresh ends the session:** the workout engine and BLE link live in the page. Reloading or closing the tab disconnects Bluetooth and ends the active session (on link loss the machine auto-unloads on link supervision, and explicit Unload is sent best-effort on disconnect).
- **Nothing on a server:** plans, history, and uploaded images live in this browser's storage for the deployed origin. Use **Workouts → Import / Export plans → Export selected/all (.zip)** to back up or move them to another browser or to the Python/Home Assistant bridge.

---

## Monorepo layout

```
packages/
  library/    # npm package "innodigym-web" (TypeScript -> dist/ ESM + .d.ts + declaration maps)
    src/
      protocol.ts       # CRC-16, F5..FA escaping framing, command builders, telemetry/info parsers
      client.ts         # InnodigymClient + transport-agnostic BleTransport (strict safety guards)
      webbluetooth.ts   # WebBluetoothTransport + requestDevice/getDevices helpers
      workout.ts        # WorkoutEngine, validatePlan, import/export conflict modes, storage adapters
      zip.ts            # CompressionStream-based ZIP reader/writer (Python zipfile compatible)
    test/               # node:test unit tests (wire vectors, fake transport, fake-clock engine, ZIP)
  webapp/     # private package "innodigym-webapp" (static site -> packages/webapp/dist)
    src/                # WebBridge (in-process state), exercise-card builder, UI controller, IndexedDB images
    static/             # index.html, styles.css, manifest.webmanifest, sw.js, _headers, images/
wrangler.jsonc          # Workers Static Assets (assets-only, no script) -> ./packages/webapp/dist
```

## Local development & tests

Requires Node.js **22+** (24 recommended).

```bash
npm ci
npm run build       # builds packages/library/dist and packages/webapp/dist
npm test            # builds + runs library unit tests (node --test)
npm run dev         # serves web app at http://127.0.0.1:4173/ (localhost = secure context)
```

### Local deploy to your own Cloudflare account

```bash
npm run build
npx wrangler login
npx wrangler deploy
```

### Publishing the npm library

From the repo root (requires npm login with publish rights for `innodigym-web`):

```bash
npm publish --workspace=innodigym-web --access public
```

Or publish automatically via GitHub Actions (**npm Trusted Publishing (OIDC)**, no stored npm token):

1. **Publish the first version manually once** (`npm publish` above — npm only allows attaching Trusted Publishers to packages that already exist on npm).
2. On npmjs.com open `innodigym-web` → **Settings → Trusted Publisher** → **GitHub Actions** and enter:
   - Organization or user: `Aulos`
   - Repository: `innodigym-web`
   - Workflow filename: `publish-npm.yml` (filename only, not path)
   - Environment name: *leave blank*
   - **Allowed actions:** tick **`npm publish`** (new configs default to `npm stage publish` only).
3. Run that workflow via **Release published** (create a GitHub Release after bumping `packages/library/package.json` version) or **workflow_dispatch** within **2 days** of adding the Trusted Publisher so its first OIDC publish validates it before expiry. Afterward you can set **Publishing access → Require two-factor authentication and disallow tokens**.

## Using the npm library directly

```bash
npm install innodigym-web
```

See [`packages/library/README.md`](./packages/library/README.md) for API examples and subpath exports (`innodigym-web/protocol`, `/client`, `/webbluetooth`, `/workout`, `/zip`).

## Safety

- Workouts **never auto-load** resistance. Starting resistance is via the physical handle button (or an explicitly enabled + confirmed Remote Load).
- Weight/mode changes are refused while loaded or outside machine limits.
- **Unload is always one tap with no confirmation** in the sticky top HUD and manual controls.
- Plan deletion and stopping a workout ask for confirmation.

## License

MIT
