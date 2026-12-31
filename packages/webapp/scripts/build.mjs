import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(webDir, "..", "..");
const buildDir = path.join(webDir, ".build");
const distDir = path.join(webDir, "dist");

const require = createRequire(path.join(repoRoot, "package.json"));
const tscBin = require.resolve("typescript/bin/tsc");

fs.rmSync(buildDir, { recursive: true, force: true });
fs.rmSync(distDir, { recursive: true, force: true });

const res = spawnSync(process.execPath, [tscBin, "-p", path.join(webDir, "tsconfig.json")], {
  cwd: webDir,
  stdio: "inherit",
});
if (res.status !== 0) {
  process.exit(res.status ?? 1);
}

// 1. Static shell, images, icons, manifest, service worker, headers:
fs.cpSync(path.join(webDir, "static"), distDir, { recursive: true });

// 2. Compiled webapp modules -> dist/app:
fs.cpSync(buildDir, path.join(distDir, "app"), { recursive: true });

// 3. Compiled library ESM modules -> dist/lib (resolved via import map):
const libDist = path.join(repoRoot, "packages", "library", "dist");
const libOut = path.join(distDir, "lib");
fs.mkdirSync(libOut, { recursive: true });
for (const name of fs.readdirSync(libDist)) {
  if (name.endsWith(".js") || name.endsWith(".js.map")) {
    fs.copyFileSync(path.join(libDist, name), path.join(libOut, name));
  }
}

console.log(`Webapp built -> ${path.relative(repoRoot, distDir)}`);
