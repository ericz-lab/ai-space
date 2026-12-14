import { describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { previewHandler, PREVIEW_CSP } from "../../api.ts";
import { cleanChips } from "../../chat.ts";
import type { PageError } from "../../errors.ts";
import { describeChips, editorMessage } from "../../prompt.ts";
import { siteHandler } from "../../sites.ts";
import { normalize } from "../../store.ts";
import { enc, memoryStore as setup } from "../../testing.ts";
import { captionsAt, clock, parseFilm, sceneAt, scenesAt, timeline, transitionLook } from "./format.ts";
import { motion } from "./index.ts";
import { injectHead, RUNTIME_JS, sceneHtml } from "./runtime.ts";

const film = (o: unknown) => JSON.stringify(o);
const scene = (id: string, duration = 4, extra: Record<string, unknown> = {}) => ({ id, file: `${id}.html`, duration, ...extra });
const has = (...files: string[]) => (p: string) => files.includes(p);
const code = (o: unknown, files = has("a.html", "b.html", "c.html")) => {
  try {
    parseFilm(typeof o === "string" ? o : film(o), files);
    return "ok";
  } catch (e) {
    return (e as PageError).code;
  }
};

/** The example film in the repository, as an upload. */
async function example() {
  const root = Bun.fileURLToPath(new URL("../../../../../skills/publish-page/examples/motion/", import.meta.url));
  const out: { path: string; bytes: Uint8Array }[] = [];
  const walk = async (dir: string) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else out.push({ path: relative(root, p).split(sep).join("/"), bytes: new Uint8Array(await Bun.file(p).arrayBuffer()) });
    }
  };
  await walk(root);
  return out;
}

describe("film.json", () => {
  test("defaults, and every mistake has its code", () => {
    const f = parseFilm(film({ scenes: [scene("a"), scene("b", 3, { title: "Bee", transition: "fade" })] }), has("a.html", "b.html"));
    expect(f).toMatchObject({ title: "", width: 1920, height: 1080, fps: 30, background: "#000000", captions: [] });
    expect(f.scenes[0]).toEqual({ id: "a", title: "a", file: "a.html", duration: 4, transition: { type: "cut", duration: 0 }, captions: [] });
    // The last scene has nothing to go into.
    expect(f.scenes[1]!.transition).toEqual({ type: "cut", duration: 0 });
    expect(code("{nope")).toBe("motion_invalid");
    expect(code({ scenes: [] })).toBe("motion_invalid");
    expect(code({ scenes: [scene("a"), scene("a")] })).toBe("motion_duplicate_scene");
    expect(code({ scenes: [scene("x")] })).toBe("motion_file_missing");
    expect(code({ scenes: [{ ...scene("a"), file: "../a.html" }] })).toBe("motion_invalid");
    expect(code({ scenes: [{ ...scene("a"), file: "a.png" }] })).toBe("motion_invalid");
    expect(code({ width: 100, scenes: [scene("a")] })).toBe("motion_bad_size");
    expect(code({ height: "tall", scenes: [scene("a")] })).toBe("motion_bad_size");
    expect(code({ width: 1080, height: 1920, scenes: [scene("a")] })).toBe("ok");
    expect(code({ fps: 0, scenes: [scene("a")] })).toBe("motion_invalid");
    expect(code({ background: "red; x: y", scenes: [scene("a")] })).toBe("motion_invalid");
    expect(code({ background: "rgb(10, 20, 30)", scenes: [scene("a")] })).toBe("ok");
    expect(code({ scenes: [scene("a", 0)] })).toBe("motion_bad_time");
    expect(code({ scenes: [scene("a", 4, { transition: "spin" }), scene("b")] })).toBe("motion_invalid");
    expect(code({ scenes: [scene("a", 4, { transition: { type: "fade", duration: 9 } }), scene("b")] })).toBe("motion_bad_time");
    // A scene must hold its way in and its way out.
    expect(code({ scenes: [scene("a", 4, { transition: { type: "fade", duration: 1 } }), scene("b", 1.5, { transition: { type: "fade", duration: 1 } }), scene("c")] })).toBe("motion_bad_time");
    expect(code({ scenes: [scene("a", 4, { captions: [{ start: 1, end: 5, text: "late" }] })] })).toBe("motion_bad_time");
    expect(code({ scenes: [scene("a", 4, { captions: [{ start: 2, end: 1, text: "backwards" }] })] })).toBe("motion_bad_time");
    expect(code({ scenes: [scene("a", 4, { captions: [{ start: 1, end: 2 }] })] })).toBe("motion_invalid");
    expect(code({ captions: [{ start: 1, end: 9, text: "past the end" }], scenes: [scene("a")] })).toBe("motion_bad_time");
    expect(code({ poster: 9, scenes: [scene("a")] })).toBe("motion_bad_time");
  });

  test("the clock: a transition overlaps two scenes; what is on screen at a time", () => {
    const f = timeline(parseFilm(film({
      captions: [{ start: 0, end: 1, text: "film" }],
      scenes: [
        scene("a", 4, { transition: { type: "fade", duration: 1 }, captions: [{ start: 3.5, end: 4, text: "end of a" }] }),
        scene("b", 3, { captions: [{ start: 0, end: 1, text: "start of b" }] }),
        scene("c", 2),
      ],
    }), () => true));
    expect(f.scenes.map((s) => [s.start, s.end])).toEqual([[0, 4], [3, 6], [6, 8]]);
    expect(f.duration).toBe(8);
    expect(f.poster).toBe(2);
    expect(sceneAt(f, 2.9).id).toBe("a");
    expect(sceneAt(f, 3).id).toBe("b");
    expect(scenesAt(f, 3.5).map((s) => s.id)).toEqual(["a", "b"]);
    expect(scenesAt(f, 6).map((s) => s.id)).toEqual(["c"]);
    expect(scenesAt(f, 8).map((s) => s.id)).toEqual(["c"]);
    expect(captionsAt(f, 0.5)).toEqual(["film"]);
    expect(captionsAt(f, 3.6)).toEqual(["end of a", "start of b"]);
    expect(captionsAt(f, 5)).toEqual([]);
    expect(transitionLook("fade", 0.25)).toEqual({ out: { opacity: 1, x: 0, clipRight: 0 }, in: { opacity: 0.25, x: 0, clipRight: 0 } });
    expect(transitionLook("dip", 0.25).out.opacity).toBe(0.5);
    expect(transitionLook("dip", 0.25).in.opacity).toBe(0);
    expect(transitionLook("slide", 1)).toEqual({ out: { opacity: 1, x: -1, clipRight: 0 }, in: { opacity: 1, x: 0, clipRight: 0 } });
    expect(transitionLook("wipe", 0).in.clipRight).toBe(1);
    expect(clock(12.44)).toBe("0:12.4");
    expect(clock(59.96)).toBe("1:00.0");
    expect(clock(3723, 0)).toBe("1:02:03");
  });

  test("the example film is valid and runs 15 to 30 seconds", async () => {
    const files = new Map((await example()).map((f) => [f.path, f.bytes]));
    const f = timeline(parseFilm(new TextDecoder().decode(files.get("film.json")!), (p) => files.has(p)));
    expect(f.duration).toBeGreaterThanOrEqual(15);
    expect(f.duration).toBeLessThanOrEqual(30);
    expect(f.scenes.length).toBeGreaterThan(2);
    expect(new Set(f.scenes.map((s) => s.transition.type)).size).toBeGreaterThan(2);
  });
});

describe("the scene's clock (runtime)", () => {
  type Anim = { playState: string; currentTime: number | null; pause(): void; finish?(): void };
  /** Runs the runtime against a fake document with a few animations; returns what it can see. */
  function run(opts: { embedded?: boolean; hash?: string } = {}) {
    const anims: Anim[] = [0, 1, 2].map(() => ({ playState: "running", currentTime: null, pause() { this.playState = "paused"; } }));
    const props: Record<string, string> = {};
    const listeners: Record<string, ((e: unknown) => void)[]> = {};
    const posted: unknown[] = [];
    const parent = { postMessage: (m: unknown) => posted.push(m) };
    const win: Record<string, unknown> = {
      __wpFilmScene: { id: "intro", duration: 5 },
      innerWidth: 800, innerHeight: 600,
      addEventListener: (type: string, fn: (e: unknown) => void) => (listeners[type] ??= []).push(fn),
    };
    win.parent = opts.embedded ? parent : win;
    const doc = {
      readyState: "complete",
      documentElement: { style: { setProperty: (k: string, v: string) => (props[k] = v) } },
      getAnimations: () => anims,
      getElementsByTagName: () => [],
      addEventListener: () => {},
    };
    const location = { search: opts.embedded ? "?player" : "", hash: opts.hash ?? "" };
    new Function("window", "document", "location", "requestAnimationFrame", "cancelAnimationFrame", "console", RUNTIME_JS)(win, doc, location, () => 1, () => {}, console);
    const film = win.film as { t: number; duration: number; on(fn: (t: number, d: number) => void): void; seek(t: number): void };
    const send = (data: unknown, source: unknown = parent) => listeners.message?.forEach((fn) => fn({ source, data }));
    return { anims, props, posted, film, send };
  }

  test("every animation is paused and set to the film's time, forwards and backwards", () => {
    const { anims, props, film } = run({ hash: "#t=1" });
    // Opened alone with #t=1: that moment, held.
    expect(anims.every((a) => a.playState === "paused" && a.currentTime === 1000)).toBe(true);
    const seen: number[] = [];
    film.on((t, d) => seen.push(t, d));
    expect(seen).toEqual([1, 5]);
    for (const t of [3.2, 0.5, 4.75, 0.5, 3.2]) {
      film.seek(t);
      expect(anims.map((a) => a.currentTime)).toEqual([t * 1000, t * 1000, t * 1000]);
      expect(props["--t"]).toBe(t.toFixed(4));
      expect(film.t).toBe(t);
    }
    expect(props["--p"]).toBe((3.2 / 5).toFixed(5));
    expect(seen.slice(-2)).toEqual([3.2, 5]);
    // Clamped to the scene.
    film.seek(99);
    expect(anims[0]!.currentTime).toBe(5000);
    film.seek(-3);
    expect(anims[0]!.currentTime).toBe(0);
  });

  test("in the player the parent drives the clock, and only the parent", () => {
    const { anims, posted, send } = run({ embedded: true });
    expect(posted).toEqual([{ wpfilm: 1, type: "ready", scene: "intro" }]);
    send({ wpfilm: 1, type: "seek", t: 2.5 });
    expect(anims[2]!.currentTime).toBe(2500);
    send({ wpfilm: 1, type: "seek", t: 4 }, {});
    expect(anims[2]!.currentTime).toBe(2500);
    send({ wpfilm: 1, type: "seek", t: 0.25 });
    expect(anims[2]!.currentTime).toBe(250);
  });

  test("the runtime goes first in <head>, with a <base> back to the scene's folder", () => {
    expect(injectHead("<!doctype html><html><head><title>x</title></head></html>", "<X>")).toBe("<!doctype html><html><head><X><title>x</title></head></html>");
    expect(injectHead("<!doctype html><p>hi", "<X>")).toBe("<!doctype html><X><p>hi");
    expect(injectHead("<p>hi", "<X>")).toBe("<X><p>hi");
    const html = sceneHtml("<html><head></head><body></body></html>", "scenes/a b.html", { id: "a", duration: 3 });
    expect(html).toContain('<head><base href="../../scenes/">');
    expect(html).toContain('window.__wpFilmScene={"id":"a","duration":3}');
    expect(sceneHtml("<p>x</p>", "a.html", { id: "a", duration: 3 })).toStartWith('<base href="../../">');
  });
});

describe("motion pages", () => {
  test("publish: film.json makes a motion page and is checked", async () => {
    const { store } = setup();
    const up = (await example()).map((f) => ({ ...f, path: `film/${f.path}` }));
    expect(normalize(up).map((f) => f.path)).toContain("film.json");
    const s = await store.publish({ name: "brew", uploads: up });
    expect(s.kind).toBe("motion");
    expect(store.versions("brew")[0]!.kind).toBe("motion");
    await expect(store.publish({ name: "brew", uploads: [{ path: "film.json", bytes: enc(film({ scenes: [scene("a")] })) }] })).rejects.toMatchObject({ code: "motion_file_missing" });
  });

  test("the pages port shows the player at the root and each scene alone on the film's clock", async () => {
    const { store } = setup();
    await store.publish({ name: "brew", uploads: await example() });
    const h = siteHandler(store, { domain: "" });
    const root = await h(new Request("http://x/p/brew/"));
    expect(root.status).toBe(200);
    const html = await root.text();
    expect(html).toContain("<title>Pour-over in four steps</title>");
    expect(html).toContain('"file":"scenes/open.html"');
    expect(html).toContain('"still":false');
    expect(html).not.toContain("overlay");
    const alone = await h(new Request("http://x/p/brew/_k/scene/grind"));
    expect(alone.status).toBe(200);
    expect(alone.headers.get("content-type")).toContain("text/html");
    const body = await alone.text();
    expect(body).toContain('<base href="../../scenes/">');
    expect(body).toContain('"id":"grind","duration":5,"width":1920,"height":1080');
    expect(body).toContain("film.on(");
    expect(body).not.toContain("/pages/overlay.js");
    expect((await h(new Request("http://x/p/brew/_k/scene/nope"))).status).toBe(404);
    expect((await h(new Request("http://x/p/brew/scenes/grind.html"))).status).toBe(200);
    // The app's preview: the root is a still (a home card); scenes get the overlay, sandboxed.
    const admin = previewHandler(store);
    const pre = await admin(new Request("http://x/pages/preview/brew@1/"));
    expect(pre.headers.get("content-security-policy")).toBe(PREVIEW_CSP);
    expect(await pre.text()).toContain('"still":true');
    const sc = await admin(new Request("http://x/pages/preview/brew@1/_k/scene/pour?player"));
    expect(sc.headers.get("content-security-policy")).toBe(PREVIEW_CSP);
    expect(await sc.text()).toContain("/pages/overlay.js");
  });

  test("a moment comment names the scene, its file and the time to the agent", () => {
    const [moment, whole] = cleanChips([
      {
        kind: "item", path: "/scenes/pour.html", part: "pour", partTitle: "Pour", key: "pour@2.40 #grams", label: "0:15.0 · <span> 180",
        detail: 'At 2.40 s into the scene "Pour" (id `pour`, file scenes/pour.html, 6 s long), 15.00 s into the film (0:15.00): the element `#grams`.',
        data: { scene: "pour", t: 2.4, film: 15, selector: "#grams", tag: "span", box: { x: 1260, y: 880, w: 200, h: 120 } }, x: 0.5, y: 0.5,
      },
      { kind: "part", path: "/scenes/bloom.html", part: "bloom", partTitle: "Bloom" },
    ]);
    const d = describeChips([moment!, whole!], motion.partNoun);
    expect(d).toContain('on the scene "Pour" (id `pour`, file scenes/pour.html)');
    expect(d).toContain("2.40 s into the scene");
    expect(d).toContain("15.00 s into the film");
    expect(d).toContain('The whole scene "Bloom" (id `bloom`, file scenes/bloom.html)');
    const m = editorMessage({ name: "brew", version: 2, url: "u", kind: motion }, "slower", [moment!], { workDir: "/w", publish: "space pages publish", first: true });
    expect(m).toContain("film.json and the scene files");
    expect(m).toContain("This page is a motion film");
  });
});
