// Run by Electron as Node (ELECTRON_RUN_AS_NODE=1) from package.ts: electron-builder's build() with
// the configuration package.ts wrote, for a system where electron-builder must not run on Bun.
// Bun 1.3.0 on Linux stalls in node:zlib's inflate stream now and then (a 200 MB inflate had not
// ended after 5 minutes in two runs on arm64, a 50 MB one ended), and electron-builder's own streams
// stalled with it: the v0.4.0 release's Linux arm64 job hung after the node_modules traversal, and a
// Linux x64 release run of 2026-11-30 after the AppImage tools' download, each until its time limit.
// Bun 1.4.5 stalls on macOS every time, at the node_modules traversal. So every build runs electron-builder
// here. Electron's own Node runs the same electron-builder from the same node_modules.
//   ELECTRON_RUN_AS_NODE=1 ELECTRON_NO_ASAR=1 electron scripts/builder.cjs <config.json> <linux|mac|win>
// Prints what electron-builder made, one path a line, as package.ts does.
const path = require("node:path");
const fs = require("node:fs");

const [configPath, os] = process.argv.slice(-2);
const { build, Platform } = require(path.join(__dirname, "..", "node_modules", "electron-builder"));
const platform = { linux: Platform.LINUX, mac: Platform.MAC, win: Platform.WINDOWS }[os];
if (!platform) {
  console.error(`builder.cjs: no system ${os}`);
  process.exit(2);
}
const config = JSON.parse(fs.readFileSync(configPath, "utf8"));

build({ projectDir: path.join(__dirname, ".."), targets: platform.createTarget(), config, publish: "never" }).then(
  (out) => {
    console.log(out.join("\n") || path.join(__dirname, "..", "release"));
    process.exit(0);
  },
  (e) => {
    console.error(e && e.stack ? e.stack : String(e));
    process.exit(1);
  },
);
