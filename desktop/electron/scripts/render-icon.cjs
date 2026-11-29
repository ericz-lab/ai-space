// Run by Electron from package.ts: draws the app icons from the ai-space mark (docs/logo.svg) in an
// offscreen window and saves them as 1024 px PNGs, which electron-builder turns into .icns, and the
// Windows .ico itself (electron-builder's own converter, a toolset it downloads, was not found
// after its download on a Windows runner).
//   electron scripts/render-icon.cjs <logo.svg> <out dir>
//   icon.png      the mark on a transparent ground (Linux)
//   icon.ico      the same at 16 to 256 px, each a PNG in the .ico (Windows)
//   icon-mac.png  the mark on a white rounded tile inside Apple's icon grid (macOS)
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

const [svgPath, outDir] = process.argv.slice(-2);
const SIZE = 1024;
const ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256];

/** An .ico of PNG images (Windows Vista and later read PNG entries): the header, one 16-byte entry per image, then the images. */
function ico(pngs) {
  const head = Buffer.alloc(6 + 16 * pngs.length);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(pngs.length, 4);
  let offset = head.length;
  pngs.forEach(({ size, data }, i) => {
    const e = 6 + 16 * i;
    head.writeUInt8(size >= 256 ? 0 : size, e);
    head.writeUInt8(size >= 256 ? 0 : size, e + 1);
    head.writeUInt8(0, e + 2);
    head.writeUInt8(0, e + 3);
    head.writeUInt16LE(1, e + 4);
    head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(data.length, e + 8);
    head.writeUInt32LE(offset, e + 12);
    offset += data.length;
  });
  return Buffer.concat([head, ...pngs.map((p) => p.data)]);
}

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
    if (name === "icon.png") fs.writeFileSync(path.join(outDir, "icon.ico"), ico(ICO_SIZES.map((size) => ({ size, data: image.resize({ width: size, height: size, quality: "best" }).toPNG() }))));
  }
  app.exit(0);
}).catch((e) => {
  console.error(e);
  app.exit(1);
});
