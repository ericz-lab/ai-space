// Run once by hand (the PNGs are checked in, assets/): the tray / menu bar icons from the ai-space
// mark (docs/logo.svg).
//   electron scripts/render-tray.cjs <logo.svg> <out dir>
//   trayTemplate.png, trayTemplate@2x.png  macOS: the mark in black on transparent (a template image,
//                                          which macOS tints for the light and dark menu bar), 18 pt
//                                          with the mark at 16 pt, as the bar's other icons
//   tray.png, tray@2x.png                  Windows, Linux: the mark in its colours
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

const [svgPath, outDir] = process.argv.slice(-2);
app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const svg = fs.readFileSync(svgPath, "utf8");
  // The template's mark is cut to its own bounds (the logo leaves a quarter of its box empty), so
  // it fills 16 of 18 points as the menu bar's other icons do; drawn whole it read a size smaller.
  const mono = svg.replace(/fill="#[0-9A-Fa-f]{6}"/g, 'fill="#000000"').replace(/width="512" height="512" viewBox="0 0 512 512"/, 'width="388" height="388" viewBox="62 62 388 388"');
  const src = (s) => `data:image/svg+xml;base64,${Buffer.from(s).toString("base64")}`;
  // The mark with a little air around it, as menu bar icons have.
  const jobs = [
    ["trayTemplate.png", mono, 18, 16],
    ["trayTemplate@2x.png", mono, 36, 32],
    ["tray.png", svg, 32, 30],
    ["tray@2x.png", svg, 64, 60],
  ];
  fs.mkdirSync(outDir, { recursive: true });
  const win = new BrowserWindow({ width: 64, height: 64, show: false, frame: false, transparent: true, useContentSize: true, webPreferences: { offscreen: true } });
  for (const [name, s, size, mark] of jobs) {
    const off = (size - mark) / 2;
    const html = `<!doctype html><html><body style="margin:0;background:transparent;overflow:hidden"><img src="${src(s)}" style="position:absolute;left:${off}px;top:${off}px;width:${mark}px;height:${mark}px"></body></html>`;
    win.setContentSize(size, size);
    await win.loadURL(`data:text/html;base64,${Buffer.from(html).toString("base64")}`);
    await new Promise((r) => setTimeout(r, 300));
    const image = await win.webContents.capturePage({ x: 0, y: 0, width: size, height: size });
    fs.writeFileSync(path.join(outDir, name), image.resize({ width: size, height: size, quality: "best" }).toPNG());
  }
  app.exit(0);
}).catch((e) => {
  console.error(e);
  app.exit(1);
});
