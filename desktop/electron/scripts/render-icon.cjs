// Run by Electron from package.ts: draws the app icons from the ai-space mark (docs/logo.svg) in an
// offscreen window and saves them as 1024 px PNGs, which electron-builder turns into .icns / .ico.
//   electron scripts/render-icon.cjs <logo.svg> <out dir>
//   icon.png      the mark on a transparent ground (Windows, Linux)
//   icon-mac.png  the mark on a white rounded tile inside Apple's icon grid (macOS)
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

const [svgPath, outDir] = process.argv.slice(-2);
const SIZE = 1024;

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const svg = fs.readFileSync(svgPath, "utf8");
  const src = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
  const pages = {
    "icon.png": `<img src="${src}" style="position:absolute;left:0;top:0;width:${SIZE}px;height:${SIZE}px">`,
    // Apple's grid: an 824 px tile at 100 px, corner 185 px; the mark at 72% of the tile.
    "icon-mac.png": `<div style="position:absolute;left:100px;top:100px;width:824px;height:824px;border-radius:185px;background:#fff;box-shadow:inset 0 0 0 1px rgba(0,0,0,.06)"></div><img src="${src}" style="position:absolute;left:144px;top:144px;width:736px;height:736px">`,
  };
  fs.mkdirSync(outDir, { recursive: true });
  const win = new BrowserWindow({ width: SIZE, height: SIZE, show: false, frame: false, transparent: true, useContentSize: true, webPreferences: { offscreen: true } });
  for (const [name, body] of Object.entries(pages)) {
    const html = `<!doctype html><html><body style="margin:0;background:transparent;overflow:hidden">${body}</body></html>`;
    await win.loadURL(`data:text/html;base64,${Buffer.from(html).toString("base64")}`);
    await new Promise((r) => setTimeout(r, 300));
    const image = await win.webContents.capturePage({ x: 0, y: 0, width: SIZE, height: SIZE });
    fs.writeFileSync(path.join(outDir, name), image.resize({ width: SIZE, height: SIZE, quality: "best" }).toPNG());
  }
  app.exit(0);
}).catch((e) => {
  console.error(e);
  app.exit(1);
});
