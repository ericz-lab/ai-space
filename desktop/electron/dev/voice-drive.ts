/**
 * `bun desktop/electron/dev/voice-drive.ts [--shots] [--only=<regex>]`: voice in any app driven in
 * hidden Electron runs against the fake Space (src/main/features/voice.ts, the developer drive):
 * each flow holds the key (fed to the client's own key rules, no native hook), plays a WAV file as
 * the microphone, and prints what the client would paste or send, then what the fake Space got
 * (the live socket's start, its Origin and cookie, the notes, the clips). Nothing is pasted, no
 * microphone is opened, no real Space or folder is touched: each run has its own `--user-data`.
 *
 * `--shots` instead saves the overlay in each of its states, light and dark, English and Chinese,
 * into dist/shots/voice (and Preferences › Voice through dev/screenshots.ts's own run).
 *
 * `--film` instead says one sentence with a correction, its words coming a second apart as a real recognizer's do,
 * and saves the card every 200 ms into dist/shots/voice-film: what the person sees while they speak (`--commands`: a
 * word spelled, a new line, a name put in and a sentence deleted).
 *
 * Quick Order's box (src/main/features/quick-order.ts `drive`) is driven here too, as it sends to
 * the same capture routes: opened on the stand-in screen (never the real one), words typed, Send
 * clicked on its page, once to another app picked in the box; each run checks what the fake Space's
 * targets got (`--only=order`).
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { wav } from "../src/core/voice.ts";
import { buildElectron } from "../build.ts";
import { pcm16FromFloat } from "../src/shared/audio.ts";
import { type FakeMode, startFakeSpace } from "./fake-space.ts";
import { captureTargets } from "./fake-voice.ts";

const HERE = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const only = argv.find((a) => a.startsWith("--only="))?.slice(7);
const electron = String(require(join(HERE, "node_modules", "electron", "index.js")));
const CONN = "5F0E8C2A-1B7D-4E2A-9C61-0D6A3B9E7F10";
await buildElectron();

const tmp = await mkdtemp(join(tmpdir(), "ai-space-voice-"));
// Two seconds of a voice-like tone at 48 kHz stereo: the drive brings it to 16 kHz mono as a microphone would.
const wavFile = join(tmp, "speech.wav");
const seconds = argv.includes("--film") ? 15 : 2;
{
  const rate = 48_000;
  const f = new Float32Array(rate * 2 * seconds);
  for (let i = 0; i < f.length / 2; i++) {
    const s = 0.25 * Math.sin((2 * Math.PI * 180 * i) / rate) * (0.6 + 0.4 * Math.sin((2 * Math.PI * 3 * i) / rate));
    f[i * 2] = s;
    f[i * 2 + 1] = s;
  }
  const file = wav(pcm16FromFloat(f), rate);
  new DataView(file.buffer).setUint16(22, 2, true); // stereo
  new DataView(file.buffer).setUint32(28, rate * 4, true);
  new DataView(file.buffer).setUint16(32, 4, true);
  await Bun.write(wavFile, file);
}

type Note = { route: string; to: string; via: string; fileType?: string };
type Run = { quickOrder?: string; expect?: Note[]; mode?: FakeMode; speech?: "live" | "clip" | "none"; flow?: string; voice?: Record<string, unknown>; cookie?: string; lang?: string; theme?: string; shots?: string; captureFail?: number[]; noTargets?: boolean; targets?: number; noOrders?: boolean; heard?: string[]; clicks?: string; results?: string[][]; hold?: number; film?: string };

async function run(name: string, r: Run): Promise<boolean> {
  if (only && !new RegExp(only).test(name)) return true;
  const fake = startFakeSpace({ mode: r.mode ?? "ready" });
  fake.voice.speech = r.speech ?? "live";
  fake.voice.captureFail = r.captureFail ?? [];
  fake.voice.noTargets = !!r.noTargets;
  if (r.heard) Object.assign(fake.voice, { heard: r.heard, corrections: true });
  if (r.results) Object.assign(fake.voice, { results: r.results, framesPerPartial: 10, corrections: true });
  if (r.targets) fake.voice.targets = captureTargets(r.targets).filter((t) => !r.noOrders || t.id !== "space/order");
  const userData = await mkdtemp(join(tmpdir(), "ai-space-voice-run-"));
  try {
    await Bun.write(join(userData, "config", "connections.json"), JSON.stringify([{ id: CONN, name: "Studio", url: fake.url, isDefault: true }]));
    await Bun.write(join(userData, "config", "desktop-settings.json"), JSON.stringify({ menuBar: false, features: { voice: r.voice ?? {} } }));
    const p = Bun.spawn(
      [
        electron,
        HERE,
        `--screenshot=${join(userData, "window.png")}`,
        "--shot-wait=60000",
        `--user-data=${userData}`,
        `--lang=${r.lang ?? "en"}`,
        `--theme=${r.theme ?? "light"}`,
        ...(r.flow ? [`--voice-drive=${r.flow}`, `--voice-wav=${wavFile}`] : []),
        ...(r.clicks ? [`--voice-click=${r.clicks}`] : []),
        ...(r.hold ? [`--voice-hold=${r.hold}`] : []),
        ...(r.film ? [`--voice-film=${r.film}`] : []),
        ...(r.cookie ? [`--voice-cookie=${r.cookie}`] : []),
        ...(r.shots ? [`--voice-shots=${r.shots}`] : []),
        ...(r.quickOrder ? [`--quick-order-drive=${r.quickOrder}`] : []),
      ],
      { stdout: "pipe", stderr: "pipe", env: { ...process.env, AI_SPACE_DEV_DRIVE: "1", AI_SPACE_LOGIN_DRY: "1" } },
    );
    const timer = setTimeout(() => p.kill(), 90_000);
    const [stdout, stderr, code] = [await new Response(p.stdout).text(), await new Response(p.stderr).text(), await p.exited];
    clearTimeout(timer);
    console.log(`\n=== ${name} (exit ${code})`);
    for (const l of stdout.split("\n")) if (l.startsWith("[voice]") || l.startsWith("[quick-order]")) console.log(`  ${l}`);
    if (code !== 0) console.log(stderr.slice(-1500));
    if (!r.shots) {
      for (const l of fake.voice.live) console.log(`  [fake] live socket: start ${JSON.stringify(l.start)}, ${l.audioBytes} bytes, stopped ${l.stopped}, Origin ${l.origin}, cookie ${l.cookie}, UA ${/AISpaceDesktop\/\S+/.exec(l.ua)?.[0] ?? l.ua}`);
      for (const c of fake.voice.clips) console.log(`  [fake] clip: ${c.bytes} bytes, language ${c.language}`);
      for (const n of fake.voice.notes) console.log(`  [fake] note ${n.route} to ${n.to}: "${n.text}" via ${n.via}${n.file ? `, ${n.file} bytes ${n.fileType}` : ""}`);
    }
    if (r.expect) {
      const got = fake.voice.notes.map((n) => ({ route: n.route, to: n.to, via: n.via, ...(n.fileType ? { fileType: n.fileType } : {}) }));
      const same = JSON.stringify(got) === JSON.stringify(r.expect);
      console.log(`  [check] ${same ? "ok" : "fail"}: the fake Space got ${JSON.stringify(got)}${same ? "" : `, expected ${JSON.stringify(r.expect)}`}`);
      return code === 0 && same;
    }
    return code === 0;
  } finally {
    fake.stop();
    await rm(userData, { recursive: true, force: true });
  }
}

let ok = true;
if (argv.includes("--shots")) {
  const out = join(HERE, "dist", "shots", "voice");
  await mkdir(out, { recursive: true });
  for (const theme of ["light", "dark"]) ok = (await run(`overlay shots ${theme}`, { theme, shots: out })) && ok;
  ok = (await run("overlay shots zh", { lang: "zh", shots: out })) && ok;
} else if (argv.includes("--film")) {
  const film = join(HERE, "dist", "shots", "voice-film");
  await rm(film, { recursive: true, force: true });
  await mkdir(film, { recursive: true });
  // As Qwen3-ASR sent them for one recording.
  const results = [
    ["嗯，明", "嗯，明天早上八", "嗯，明天早上八点开", "嗯，明天早上八点开个会", "嗯，明天早上八点开个会。"],
    ["不对，是", "不对，是九点", "不对，是九点，然后呢？", "不对，是九点。然后呢？呃，那个", "不对，是九点。然后呢？呃，那个叫上", "不对，是九点。然后呢？呃，那个叫上小王。"],
  ];
  const commands = [
    ["第一点", "第一点，用 cloud code 改标题", "第一点，用 cloud code 改标题，拼写是 C L A U D E", "第一点，用 cloud code 改标题，拼写是 C L A U D E。"],
    ["换行", "换行。"],
    ["第二点", "第二点，叫上小王", "第二点，叫上小王。"],
    ["在小王后面加上小李", "在小王后面加上小李。"],
    ["顺便把上个月的周报也整理好发给大家看一下", "顺便把上个月的周报也整理好发给大家看一下。"],
    ["把最后这一句", "把最后这一句删掉", "把最后这一句删掉。"],
  ];
  ok = await run("said and corrected, word by word", { flow: "field", lang: "zh", voice: { language: "zh" }, results: argv.includes("--commands") ? commands : results, hold: 12_500, film });
} else {
  ok = (await run("hold, talk, let go (live)", { flow: "field" })) && ok;
  ok = (await run("a correction said on the way", { flow: "field", voice: { language: "zh" }, heard: ["明天下午3点开个会，不对，是4点。"] })) && ok;
  ok = (await run("a correction taken back with a click", { flow: "field", voice: { language: "zh" }, heard: ["明天下午3点开个会，不对，是4点。"], clicks: ".vo-struck s" })) && ok;
  ok = (await run("a correction taken back, and made after all", { flow: "field", voice: { language: "zh" }, heard: ["明天下午3点开个会，不对，是4点。"], clicks: ".vo-struck s,.vo-off button" })) && ok;
  ok = (await run("a tap does nothing", { flow: "tap" })) && ok;
  ok = (await run("no live socket: the clip", { flow: "field", speech: "clip" })) && ok;
  ok = (await run("speech not set up on the Space", { flow: "field", speech: "none" })) && ok;
  ok = (await run("Chinese, behind the access layer with its cookie", { flow: "field", mode: "access", cookie: "fake_access=ok", voice: { language: "zh" } })) && ok;
  ok = (await run("a note with a screenshot", { flow: "note" })) && ok;
  ok = (await run("a note to the chosen app, no screenshot", { flow: "note", voice: { notesTargets: { [CONN]: "notes/keep" }, screenshot: false } })) && ok;
  ok = (await run("a note refused: the clipboard", { flow: "note", captureFail: [500], voice: { screenshot: false } })) && ok;
  ok = (await run("no app takes notes", { flow: "note", noTargets: true })) && ok;
  ok = (await run("--dictate toggles", { flow: "toggle" })) && ok;
  ok = (await run("Try it", { flow: "try" })) && ok;
  const order = (route: string, via: string, fileType?: string): Note[] => [{ route, to: "space/order", via, ...(fileType ? { fileType } : {}) }];
  ok = (await run("screenshot order: picture and words", { quickOrder: "image", expect: order("image", "screenshot", "image/jpeg") })) && ok;
  ok = (await run("screenshot order: the picture removed", { quickOrder: "text", expect: order("text", "type") })) && ok;
  ok = (await run("screenshot order: the picture refused (413), the words alone", { quickOrder: "fallback", captureFail: [413], expect: order("text", "type") })) && ok;
  ok = (await run("screenshot order: a Space without Orders, to the app it has", { quickOrder: "image", targets: 2, noOrders: true, expect: [{ route: "image", to: "digest/look-into", via: "screenshot", fileType: "image/jpeg" }] })) && ok;
  ok = (await run("screenshot order: another app's target, a refused try, Open", { quickOrder: "other", targets: 2, captureFail: [500], expect: [{ route: "image", to: "digest/look-into", via: "screenshot", fileType: "image/jpeg" }] })) && ok;
}
await rm(tmp, { recursive: true, force: true });
process.exit(ok ? 0 : 1);
