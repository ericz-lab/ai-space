/**
 * The desktop ornaments' rules (src/shared/floating-ball.ts, desk-pet.ts, overlay.ts) without
 * Electron, and against the fake Space (dev/fake-space.ts): what each system allows, the ball's
 * windows, places and drags, the sections a Space's catalogue gives, the Quick Chat requests, the
 * pet's window, the mood and what a click on the pet opens. Core's own rules (the dial's geometry,
 * the slots, PetMotion) are covered by core's tests (src/core/*.test.ts).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { decodeCatalogue } from "../core/catalogue.ts";
import { DIAL_WINDOW, dialCenter, resolveDial, sectionAt, setting } from "../core/floating-ball.ts";
import { BUBBLE_ROOM, decodeMood, shownMood } from "../core/pet.ts";
import { type FakeMood, type FakeSpace, startFakeSpace } from "../../dev/fake-space.ts";
import { panelPetHidden, parsePetSettings, petClick, petRuns, petShown, petWindow, spotChanged } from "./desk-pet.ts";
import {
  BALL_PAD,
  BALL_WINDOW,
  ballCenter,
  ballWindow,
  checkPicture,
  CLOSE_TICKS,
  DIAMETER,
  decodeImage,
  dialItems,
  dialWindow,
  displayAt,
  dragged,
  hubLabel,
  hubRequest,
  isDrag,
  isSlotValue,
  MAX_PICTURE,
  onShape,
  outsideDial,
  parseBallSettings,
  placeBall,
  sectionRequest,
  slotChoices,
  slotValue,
  ticksAway,
} from "./floating-ball.ts";
import { t } from "./i18n.ts";
import { BALL, circleStrips, isOverlayChannel, overlaySupport, overlayUsable, overlayWindowKind, parseOrnamentShot, passThroughBy, PET } from "./overlay.ts";
import { parseOpen } from "./quick-chat.ts";

const MAC = { workArea: { x: 0, y: 25, width: 1440, height: 850 } };
const SIDE = { workArea: { x: 1440, y: 0, width: 1920, height: 1040 } };

describe("what each system gives the ornaments", () => {
  test("macOS and Windows always; Linux on X11, through XWayland when asked, never natively on Wayland", () => {
    expect(overlaySupport("darwin", {}, [])).toBe("full");
    expect(overlaySupport("win32", {}, [])).toBe("full");
    expect(overlaySupport("linux", { DISPLAY: ":0" }, [])).toBe("full");
    expect(overlaySupport("linux", { WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" }, [])).toBe("wayland");
    expect(overlaySupport("linux", { XDG_SESSION_TYPE: "wayland", DISPLAY: ":0" }, ["--ozone-platform=x11"])).toBe("xwayland");
    // Electron 38+ ignores ELECTRON_OZONE_PLATFORM_HINT: only the command line counts.
    expect(overlaySupport("linux", { WAYLAND_DISPLAY: "w", DISPLAY: ":1", ELECTRON_OZONE_PLATFORM_HINT: "x11" }, [])).toBe("wayland");
    // XWayland asked for, but no X server to reach.
    expect(overlaySupport("linux", { WAYLAND_DISPLAY: "w" }, ["--ozone-platform=x11"])).toBe("wayland");
    expect(overlaySupport("linux", {}, [])).toBe("none");
    expect(["full", "xwayland"].map((s) => overlayUsable(s as "full"))).toEqual([true, true]);
    expect(overlayUsable("wayland")).toBe(false);
  });

  test("a panel on macOS, a tool window on Windows, never focusable nor in the taskbar; clicks through by forwarding, or by shape on Linux", () => {
    expect(overlayWindowKind("darwin")).toEqual({ type: "panel", skipTaskbar: true, focusable: false });
    expect(overlayWindowKind("win32")).toEqual({ type: "toolbar", skipTaskbar: true, focusable: false });
    expect(overlayWindowKind("linux")).toEqual({ skipTaskbar: true, focusable: false });
    expect([passThroughBy("darwin"), passThroughBy("win32"), passThroughBy("linux")]).toEqual(["forward", "forward", "shape"]);
  });

  test("a circle as input-shape strips covers the circle and stays inside its square", () => {
    const strips = circleStrips(36, 36, 26);
    for (const r of strips) {
      expect(r.x).toBeGreaterThanOrEqual(36 - 27);
      expect(r.x + r.width).toBeLessThanOrEqual(36 + 27);
    }
    // Every point of the circle is in a strip.
    for (let a = 0; a < 360; a += 15) {
      const x = 36 + Math.cos((a * Math.PI) / 180) * 25.5, y = 36 + Math.sin((a * Math.PI) / 180) * 25.5;
      expect(strips.some((r) => x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height)).toBe(true);
    }
    // The widest strip is the middle one, the narrowest at the top.
    expect(Math.max(...strips.map((r) => r.width))).toBeGreaterThan(strips[0]!.width);
  });

  test("the overlay pages may call ball.* and pet.* only; a screenshot is asked with --screenshot only", () => {
    expect(isOverlayChannel("ball.press")).toBe(true);
    expect(isOverlayChannel("pet.open")).toBe(true);
    for (const bad of ["settings.set", "ball.", "ball.x.y", "connections.remove", "", 3]) expect(isOverlayChannel(bad)).toBe(false);
    // Every channel the ball's and the pet's pages use passes the overlay preload, under its own name.
    for (const [name, channel] of Object.entries(BALL)) expect(channel as string).toBe(`ball.${name}`);
    for (const [name, channel] of Object.entries(PET)) expect(channel as string).toBe(`pet.${name}`);
    for (const channel of [...Object.values(BALL), ...Object.values(PET)]) expect(isOverlayChannel(channel)).toBe(true);
    expect(parseOrnamentShot(["--ornament-shot=ball:dial", "--ornament-out=/tmp/a.png", "--screenshot=/tmp/m.png"])).toEqual({ kind: "ball", state: "dial", out: "/tmp/a.png" });
    expect(parseOrnamentShot(["--ornament-shot=ball:dial", "--ornament-out=/tmp/a.png"])).toBeUndefined();
    expect(parseOrnamentShot(["--ornament-shot=quick:dial", "--ornament-out=/x", "--screenshot=/y"])).toBeUndefined();
  });
});

describe("the floating ball's settings and place", () => {
  test("off with no place until set; a wrong field falls back alone", () => {
    expect(parseBallSettings(undefined)).toEqual({ enabled: false, slots: {} });
    expect(parseBallSettings({ enabled: true, origin: { x: 10.4, y: 20.6 }, slots: { "AB-12": ["", "-", "app:notes", 4, "agent:x/y"] } })).toEqual({
      enabled: true,
      origin: { x: 10, y: 21 },
      slots: { "AB-12": ["", "-", "app:notes", ""] },
    });
    expect(parseBallSettings({ enabled: "yes", origin: { x: "1" }, slots: { "bad id!": ["x"] } })).toEqual({ enabled: false, slots: {} });
    expect(["", "-", "app:keep", "agent:space/assistant", "agent:mac/keep/keeper"].every(isSlotValue)).toBe(true);
    for (const bad of ["widget:notes/recent", "app:", "keep", "app:a b", 1]) expect(isSlotValue(bad)).toBe(false);
  });

  test("with no saved place: the right edge of the primary display, a third of the way down", () => {
    const o = placeBall(undefined, [MAC, SIDE], MAC);
    expect(o.x).toBe(1440 - DIAMETER - 12);
    expect(o.y).toBe(Math.round(25 + 850 / 3 - DIAMETER / 2));
    // Whole pixels, always: Electron centres a window whose x or y is not an integer (found on Linux, a 1000 px work area).
    const l = placeBall(undefined, [{ workArea: { x: 0, y: 0, width: 1600, height: 1000 } }], { workArea: { x: 0, y: 0, width: 1600, height: 1000 } });
    expect([Number.isInteger(l.x), Number.isInteger(l.y), Number.isInteger(ballWindow(l).y), Number.isInteger(ballWindow({ x: 1.5, y: 2.25 }).x)]).toEqual([true, true, true, true]);
  });

  test("a saved place is kept on its display, clamped into its work area; a place off every display comes to the nearest", () => {
    expect(placeBall({ x: 2000, y: 300 }, [MAC, SIDE], MAC)).toEqual({ x: 2000, y: 300 });
    // Too close to the second display's right edge.
    expect(placeBall({ x: 3355, y: 300 }, [MAC, SIDE], MAC)).toEqual({ x: 1440 + 1920 - DIAMETER - 12, y: 300 });
    // The second display was unplugged: the ball comes back to the first one's right edge.
    expect(placeBall({ x: 2000, y: 300 }, [MAC], MAC)).toEqual({ x: 1440 - DIAMETER - 12, y: 300 });
    // Under the menu bar: below it.
    expect(placeBall({ x: 100, y: 0 }, [MAC], MAC)).toEqual({ x: 100, y: 25 + 12 });
    expect(displayAt({ x: 5000, y: 10 }, [MAC, SIDE], MAC)).toBe(SIDE);
  });

  test("the windows: the ball with room for its shadow, the dial centred on its centre", () => {
    expect(ballWindow({ x: 100, y: 200 })).toEqual({ x: 100 - BALL_PAD, y: 200 - BALL_PAD, width: BALL_WINDOW, height: BALL_WINDOW });
    expect(ballCenter({ x: 100, y: 200 })).toEqual({ x: 126, y: 226 });
    expect(dialWindow({ x: 500, y: 400 })).toEqual({ x: 500 - DIAL_WINDOW / 2, y: 400 - DIAL_WINDOW / 2, width: DIAL_WINDOW, height: DIAL_WINDOW });
    // At the right edge the dial moves in to stay whole: its window then stays on the screen.
    const o = placeBall(undefined, [MAC], MAC);
    const c = dialCenter(ballCenter(o), MAC.workArea);
    const w = dialWindow(c);
    expect(c.x).toBeLessThan(ballCenter(o).x);
    expect(w.x + w.width).toBeLessThanOrEqual(1440 + (DIAL_WINDOW - 168) / 2);
  });

  test("a press that moves more than 3 px drags the ball by the pointer's way", () => {
    expect(isDrag({ x: 10, y: 10 }, { x: 12, y: 11 })).toBe(false);
    expect(isDrag({ x: 10, y: 10 }, { x: 12, y: 12 })).toBe(true);
    expect(dragged({ x: 100, y: 100 }, { x: 500, y: 500 }, { x: 540.4, y: 470 })).toEqual({ x: 140, y: 70 });
  });

  test("only the ball and the dial's disc take the pointer; the dial closes once the pointer is past its rim", () => {
    const c = { x: BALL_WINDOW / 2, y: BALL_WINDOW / 2 };
    expect(onShape(c, false, c)).toBe(true);
    expect(onShape({ x: 2, y: 2 }, false, c)).toBe(false);
    const d = { x: 116, y: 116 };
    expect(onShape({ x: 116 + 80, y: 116 }, true, d)).toBe(true);
    expect(onShape({ x: 116 + 90, y: 116 }, true, d)).toBe(false);
    expect(onShape({ x: 10, y: 10 }, true, d)).toBe(false);
    expect(outsideDial({ x: 500 + 88, y: 500 }, { x: 500, y: 500 })).toBe(false);
    expect(outsideDial({ x: 500 + 91, y: 500 }, { x: 500, y: 500 })).toBe(true);
  });

  test("the close delay counts only while the dial is on the screen: a page slow to hide the ball does not close it unseen", () => {
    // Waiting for the page (longer than the close delay): the pointer away counts nothing.
    let ticks = 0;
    for (let i = 0; i < CLOSE_TICKS + 2; i++) ticks = ticksAway(ticks, true, false);
    expect(ticks).toBe(0);
    // Once shown, it closes after CLOSE_TICKS looks away; a look on the dial starts again.
    for (let i = 0; i < CLOSE_TICKS - 1; i++) ticks = ticksAway(ticks, true, true);
    expect(ticks).toBe(CLOSE_TICKS - 1);
    expect(ticksAway(ticks, false, true)).toBe(0);
    expect(ticksAway(ticks, true, true)).toBe(CLOSE_TICKS);
  });
});

let fake: FakeSpace;
beforeAll(() => {
  fake = startFakeSpace();
});
afterAll(() => fake.stop());

async function catalogue() {
  const [apps, agents] = await Promise.all([fetch(`${fake.url}/api/apps`).then((r) => r.json()), fetch(`${fake.url}/api/agents`).then((r) => r.json())]);
  return decodeCatalogue({ apps, agents, widgets: { widgets: [] } });
}

describe("the dial of the fake Space", () => {
  test("the default sections: Keep and Todo with their own agents, Space Assistant, Design Studio through Space Assistant", async () => {
    const r = resolveDial(await catalogue(), undefined);
    expect(r.keep).toMatchObject({ agent: "keep/keeper", borrowed: false, hidden: false });
    expect(r.assistant).toMatchObject({ agent: "space/assistant", borrowed: false });
    expect(r.todo).toMatchObject({ agent: "ai-todo/planner", borrowed: false });
    expect(r.design).toMatchObject({ agent: "space/assistant", borrowed: true });
    const items = dialItems(r, "en", (icon) => `pic:${icon}`);
    expect(items.keep).toEqual({ title: "Keep", icon: "📌", round: false, usable: true, hidden: false });
    expect(items.assistant).toMatchObject({ title: "Space Assistant", icon: "🤖", round: true });
    expect(items.design.title).toBe("Design Studio");
  });

  test("an empty slot is drawn empty and does nothing; a slot set to an agent takes the work itself", async () => {
    const cat = await catalogue();
    let slots = setting("design", "-", undefined);
    slots = setting("todo", "agent:notes/writer", slots);
    const r = resolveDial(cat, slots);
    expect(r.design).toEqual({ borrowed: false, hidden: true });
    expect(r.todo).toMatchObject({ agent: "notes/writer", borrowed: false });
    const items = dialItems(r, "en", (i) => i);
    expect(items.design).toEqual({ title: "Design Studio", round: false, usable: false, hidden: true });
    expect(sectionRequest("S", r.design, "lead", { x: 0, y: 0, width: 52, height: 52 })).toBeUndefined();
    expect(slotValue("design", slots)).toBe("-");
    expect(slotValue("keep", slots)).toBe("");
  });

  test("with no catalogue every section shows its fallback name and takes nothing", () => {
    const items = dialItems(resolveDial(undefined, undefined), "en", (i) => i);
    expect(Object.values(items).map((i) => [i.title, i.usable])).toEqual([
      ["Keep", false],
      ["Space Assistant", false],
      ["Todo", false],
      ["Design Studio", false],
    ]);
  });

  test("the hub names the section under the pointer, Send to … during a drag, Add in Settings… for an empty one", async () => {
    const items = dialItems(resolveDial(await catalogue(), setting("design", "-", undefined)), "en", (i) => i);
    const words = { addInSettings: t("en", "ballAddInSettings"), sendTo: (name: string) => t("en", "ballSendTo", { name }) };
    expect(hubLabel(items, undefined, false, words)).toBeUndefined();
    expect(hubLabel(items, "keep", false, words)).toBe("Keep");
    expect(hubLabel(items, "keep", true, words)).toBe("Send to Keep");
    expect(hubLabel(items, "design", true, words)).toBe("Add in Settings…");
    // The pointer to a section: the dial's top is Keep, its right Space Assistant (core's sectionAt).
    expect(sectionAt({ x: 116, y: 116 - 57 }, { x: 116, y: 116 })).toBe("keep");
    expect(sectionAt({ x: 116 + 57, y: 116 }, { x: 116, y: 116 })).toBe("assistant");
    expect(sectionAt({ x: 116, y: 116 }, { x: 116, y: 116 })).toBeUndefined();
  });

  test("Preferences lists the default (naming its app), none, every app and every agent", async () => {
    const words = { byDefault: (name: string) => t("en", "ballDefault", { name }), none: t("en", "ballNone") };
    const c = slotChoices(await catalogue(), "assistant", "en", words);
    expect(c[0]).toEqual({ value: "", label: "Default (Space Assistant)" });
    expect(c[1]).toEqual({ value: "-", label: "None" });
    expect(c.map((x) => x.value)).toContain("app:keep");
    expect(c.map((x) => x.value)).toContain("agent:keep/keeper");
    expect(slotChoices(undefined, "todo", "zh", { byDefault: (n) => t("zh", "ballDefault", { name: n }), none: t("zh", "ballNone") })[0]!.label).toBe("默认（Todo）");
  });
});

describe("Quick Chat from the ball", () => {
  const anchor = { x: 1376, y: 300, width: 52, height: 52 };
  const png = "data:image/png;base64,iVBORw0KGgo=";

  test("a section opens its agent beside the ball; an app without an agent goes to Space Assistant with a lead", async () => {
    const r = resolveDial(await catalogue(), undefined);
    expect(sectionRequest("S1", r.keep, "Save this to Keep:", anchor)).toEqual({ spaceId: "S1", agent: "keep/keeper", anchor });
    expect(sectionRequest("S1", r.design, t("en", "ballSaveTo", { name: "Design Studio" }), anchor)).toEqual({ spaceId: "S1", agent: "space/assistant", text: "Save this to Design Studio:\n", anchor });
    const image = { name: "shot.png", type: "image/png", dataUrl: png };
    expect(sectionRequest("S1", r.todo, "x", anchor, image)).toEqual({ spaceId: "S1", agent: "ai-todo/planner", images: [{ name: "shot.png", mediaType: "image/png", data: "iVBORw0KGgo=" }], anchor });
  });

  test("Quick Chat takes the ball's requests as they are: agent, lead, picture and anchor", async () => {
    const r = resolveDial(await catalogue(), undefined);
    const image = { name: "shot.png", type: "image/png", dataUrl: png };
    for (const req of [sectionRequest("S1", r.keep, "x", anchor), sectionRequest("S1", r.design, "Save this to Design Studio:", anchor, image), hubRequest("S1", "space/assistant", anchor, image)])
      expect(parseOpen(req)).toEqual(req!);
    expect(parseOpen(hubRequest("S1", "space/assistant", anchor, image)).images).toEqual([{ name: "shot.png", mediaType: "image/png", data: "iVBORw0KGgo=" }]);
  });

  test("a picture on the hub goes to Space Assistant", () => {
    const image = { name: "a.png", type: "image/png", dataUrl: png };
    const taken = { name: "a.png", mediaType: "image/png", data: "iVBORw0KGgo=" };
    expect(hubRequest("S1", "space/assistant", anchor, image)).toEqual({ spaceId: "S1", agent: "space/assistant", images: [taken], anchor });
    expect(hubRequest("S1", undefined, anchor, image)).toEqual({ spaceId: "S1", images: [taken], anchor });
  });

  test("a dropped picture is checked: one file, a picture, at most 5 MB; the page's data URL is checked again", () => {
    const isPic = (t: string) => t.startsWith("image/");
    expect(checkPicture([{ type: "image/png", size: 100 }], isPic)).toBe("ok");
    expect(checkPicture([{ type: "image/png", size: 1 }, { type: "image/png", size: 1 }], isPic)).toBe("several");
    expect(checkPicture([{ type: "application/pdf", size: 1 }], isPic)).toBe("not-a-picture");
    expect(checkPicture([{ type: "image/jpeg", size: MAX_PICTURE + 1 }], isPic)).toBe("too-large");
    expect(decodeImage({ name: "a/b\\c.png", dataUrl: png })).toEqual({ name: "abc.png", type: "image/png", dataUrl: png });
    expect(decodeImage({ name: "x", dataUrl: "data:text/html;base64,PGI+" })).toBeUndefined();
    expect(decodeImage({ name: "x", dataUrl: "javascript:alert(1)" })).toBeUndefined();
    // Only the types a Space's chat takes: Quick Chat would drop another.
    expect(decodeImage({ name: "x.heic", dataUrl: "data:image/heic;base64,AA==" })).toBeUndefined();
    expect(decodeImage({ name: "x", dataUrl: `data:image/png;base64,${"A".repeat(Math.ceil((MAX_PICTURE * 4) / 3) + 100)}` })).toBeUndefined();
    expect(decodeImage("data:image/png;base64,AA==")).toBeUndefined();
  });
});

describe("the desk pet", () => {
  test("in the window, medium, by default; a wrong field falls back alone", () => {
    expect(parsePetSettings(undefined)).toEqual({ place: "window", size: "medium" });
    expect(parsePetSettings({ place: "desktop", size: "large", spot: 1.7 })).toEqual({ place: "desktop", size: "large", spot: 1 });
    expect(parsePetSettings({ place: "roof", size: "huge", spot: "x" })).toEqual({ place: "window", size: "medium" });
  });

  test("its window: the work area's whole bottom, as high as the pet and its bubble, above the Dock", () => {
    expect(petWindow(MAC.workArea, "medium")).toEqual({ x: 0, y: 25 + 850 - (80 + BUBBLE_ROOM), width: 1440, height: 80 + BUBBLE_ROOM });
    expect(petWindow(SIDE.workArea, "small").height).toBe(60 + BUBBLE_ROOM);
    expect(petWindow(SIDE.workArea, "large").y + petWindow(SIDE.workArea, "large").height).toBe(1040);
  });

  test("it runs only on the desktop, with a Space, while the screen is neither locked nor asleep", () => {
    const on = { place: "desktop" as const, usable: true, hasSpace: true, locked: false, asleep: false };
    expect(petRuns(on)).toBe(true);
    expect(petRuns({ ...on, locked: true })).toBe(false);
    expect(petRuns({ ...on, asleep: true })).toBe(false);
    expect(petRuns({ ...on, place: "window" })).toBe(false);
    expect(petRuns({ ...on, usable: false })).toBe(false);
    // Locked, its window stays (paused); in the window or off, there is none.
    expect(petShown({ ...on })).toBe(true);
    expect(petShown({ ...on, place: "off" })).toBe(false);
    expect(petShown({ ...on, hasSpace: false })).toBe(false);
  });

  test("the panel's own pet is drawn only while the pet is in the window", () => {
    expect(panelPetHidden("window")).toBe(false);
    expect(panelPetHidden("desktop")).toBe(true);
    expect(panelPetHidden("off")).toBe(true);
    expect(spotChanged(undefined, 0.5)).toBe(true);
    expect(spotChanged(0.5, 0.501)).toBe(false);
    expect(spotChanged(0.5, 0.6)).toBe(true);
  });

  const cases: [FakeMood, { rest: string; stay: boolean; once?: string } | undefined, { hash: string } | undefined][] = [
    ["idle", undefined, undefined],
    ["working", { rest: "look", stay: false }, { hash: "chat=notes%2Fwriter" }],
    ["waiting", { rest: "hop", stay: true }, { hash: "chat=ai-todo%2Fplanner" }],
    ["error", { rest: "look", stay: true }, { hash: "chat=ledger%2Fbookkeeper" }],
    ["done", { rest: "look", stay: false, once: "jump" }, { hash: "chat=keep%2Fkeeper" }],
    ["sleep", { rest: "sleep", stay: true }, undefined],
  ];
  for (const [state, shown, click] of cases)
    test(`the fake Space ${state}: the pet ${shown ? `rests in ${shown.rest}${shown.stay ? " in its corner" : ""}` : "walks as without a mood"}, a click ${click ? `opens #${click.hash}` : "plays the jump"}`, async () => {
      fake.mood = state;
      const m = shownMood(decodeMood(await fetch(`${fake.url}/api/pets/mood`).then((r) => r.json())));
      if (shown) expect(m).toMatchObject(shown);
      else expect(m).toBeUndefined();
      expect(petClick(m?.open)).toEqual(click);
    });

  test("a click on a mood that points at the inbox opens the inbox", () => {
    expect(petClick({ kind: "inbox" })).toEqual({ hash: "inbox" });
  });
});
