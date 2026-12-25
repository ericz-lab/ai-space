import { SCHEMES, type Scheme } from "../space/interface/palette.ts";
import { THEME_IDS } from "../space/interface/themes.ts";
import { DEFAULT_INTERFACE, DENSITIES, type InterfacePatch, type InterfaceView, PARTS_A_PLACE, PLACES, type Palette, type Place, RAIL_PARTS, SHORTCUTS, type Shortcut, TEXT_SIZES } from "../space/interface/types.ts";
import { need, noMore, parseArgs } from "./args.ts";
import type { Client } from "./client.ts";
import { turnClient } from "./common.ts";
import { ago } from "./output.ts";
import { ApiError, type Ctx, type Noun, UsageError } from "./types.ts";

/**
 * `space interface` (docs/interface.md#commands): how the shell looks and what stands where, read and
 * changed through the Server. A turn uses its run token, so the person sees which agent changed it.
 */

const PATH = "/api/interface";

const WHERE: Record<Place, string> = {
  "rail-top": "in the rail, under New",
  "rail-bottom": "in the rail, above All, Inbox and Settings",
  start: "on the start page, under its message box",
  talk: "in every conversation, above its message box",
};

type Change = { before: InterfaceView; after: InterfaceView };

/** Reads, then changes; when someone else changed it meanwhile, the change is made again on the newer one. */
async function edit(c: Client, fn: (v: InterfaceView) => InterfacePatch): Promise<Change> {
  for (let tries = 0; ; tries++) {
    const before = await c.get<InterfaceView>(PATH);
    try {
      return { before, after: await c.json<InterfaceView>("PATCH", PATH, { ...fn(before), base: before.rev }) };
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 409 || tries >= 4) throw e;
    }
  }
}

function changed(ctx: Ctx, { before, after }: Change): boolean {
  if (ctx.flags.json) return ctx.print.data(after), false;
  ctx.print.line(after.rev === before.rev ? "Nothing changed: it was like this already." : `Changed: ${after.changes[0]?.what.join(", ")}. space interface undo takes it back.`);
  return true;
}

// ---------------------------------------------------------------- what is set

const colours = (p: Palette | null) => (p ? `ground=${p.ground},sheet=${p.sheet},text=${p.text},accent=${p.accent}` : "the theme's");
const shortcutText = (s: Shortcut) => (typeof s === "string" ? s : `${s.label}=${s.text}`);

function printRail(ctx: Ctx, v: InterfaceView): void {
  if (!v.rail.length) return ctx.print.line("Nothing is pinned.");
  ctx.print.table(v.rail.map((ref, i) => ({ ref, n: i + 1 })), [{ title: "#", get: (r) => r.n, align: "right" }, { title: "pinned", get: (r) => r.ref }]);
}

function printParts(ctx: Ctx, v: InterfaceView): void {
  if (!v.interface.parts.length) return ctx.print.line("No parts.");
  ctx.print.table(v.interface.parts.map((p, i) => ({ ...p, n: i + 1 })), [
    { title: "#", get: (p) => p.n, align: "right" },
    { title: "part", get: (p) => p.ref },
    { title: "place", get: (p) => p.place },
    { title: "height", get: (p) => p.h, align: "right" },
    { title: "id", get: (p) => p.id },
  ]);
}

const show = async (ctx: Ctx, argv: string[]) => {
  noMore(parseArgs(argv, {}).positional, 0);
  const v = await (await turnClient(ctx)).get<InterfaceView>(PATH);
  if (ctx.flags.json) return ctx.print.data(v), 0;
  const { look, layout } = v.interface;
  // Each line is named as its flag of `set`.
  ctx.print.kv([
    ["theme", look.theme ?? "what each browser chose for itself"],
    ["light", colours(look.light)],
    ["dark", colours(look.dark)],
    ["text", look.text],
    ["density", look.density],
    ["radius", look.radius === null ? "the theme's" : `${look.radius} px`],
    ["rail-side", layout.railSide],
    ["rail-width", `${layout.railWidth} px`],
    ["recent", `${layout.recent} conversations`],
    ["hide", layout.hide.join(",") || "nothing"],
    ["open", layout.open],
    ["title", layout.title ?? "the shell's own question"],
    ["shortcuts", layout.shortcuts.map(shortcutText).join(",") || "none"],
  ]);
  ctx.print.line("");
  printRail(ctx, v);
  ctx.print.line("");
  printParts(ctx, v);
  ctx.print.line("");
  ctx.print.kv([["themes", THEME_IDS.join(", ")], ...PLACES.map((p): [string, string] => [p, WHERE[p]])]);
  ctx.print.line("");
  const last = v.changes[0];
  ctx.print.line(last ? `${v.changes.length} ${v.changes.length === 1 ? "change" : "changes"} can be undone; the last, by ${last.by ?? "the person"} ${ago(new Date(last.at).toISOString())}: ${last.what.join(", ")}` : "No change to undo.");
  return 0;
};

// ---------------------------------------------------------------- set

const FLAGS = {
  theme: { kind: "value" }, light: { kind: "value" }, dark: { kind: "value" }, text: { kind: "value" }, density: { kind: "value" }, radius: { kind: "value" },
  "rail-side": { kind: "value" }, "rail-width": { kind: "value" }, recent: { kind: "value" }, hide: { kind: "value" }, open: { kind: "value" }, title: { kind: "value" }, shortcuts: { kind: "value" },
} as const;

function pick<const T extends string>(flag: string, raw: string, values: readonly T[]): T {
  const v = values.find((x) => x === raw);
  if (v === undefined) throw new UsageError(`--${flag} is ${values.join(", ")} or default, not ${raw}`);
  return v;
}

function whole(flag: string, raw: string): number {
  if (!/^\d+$/.test(raw)) throw new UsageError(`--${flag} is a whole number, not ${raw}`);
  return Number(raw);
}

const pieces = (raw: string) => (raw === "none" ? [] : raw.split(",").map((s) => s.trim()).filter(Boolean));

/** `ground=#..,accent=#..` over the scheme's own colours; without any yet, all four are needed. */
function palette(scheme: Scheme, raw: string, now: Palette | null): Palette {
  const p: Partial<Palette> = { ...now };
  for (const piece of pieces(raw)) {
    const [name, value = ""] = piece.split("=").map((s) => s.trim());
    if (name !== "ground" && name !== "sheet" && name !== "text" && name !== "accent") throw new UsageError(`--${scheme} is ground=#..,sheet=#..,text=#..,accent=#.. or default, not ${piece}`);
    p[name] = /^[0-9a-f]{6}$/i.test(value) ? `#${value}` : value;
  }
  const { ground, sheet, text, accent } = p;
  if (!ground || !sheet || !text || !accent) throw new UsageError(`${scheme} has no colours of its own yet: give all four, --${scheme} "ground=#..,sheet=#..,text=#..,accent=#.."`);
  return { ground, sheet, text, accent };
}

/** `app,project,Label=text`; a comma inside the text of a label stays in it. */
function shortcuts(raw: string): Shortcut[] {
  const out: Shortcut[] = [];
  for (const piece of raw === "none" ? [] : raw.split(",")) {
    const own = SHORTCUTS.find((s) => s === piece.trim());
    const eq = piece.indexOf("=");
    const last = out.at(-1);
    if (own) out.push(own);
    else if (eq > 0) out.push({ label: piece.slice(0, eq).trim(), text: piece.slice(eq + 1).trim() });
    else if (typeof last === "object") last.text += `,${piece}`;
    else throw new UsageError(`--shortcuts is a list of ${SHORTCUTS.join(", ")} and "Label=text that goes into the box", not ${piece}`);
  }
  return out;
}

const set = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, FLAGS);
  noMore(positional, 0);
  if (!Object.keys(flags).length) throw new UsageError("say what to set, like --text large; space interface show lists every field with its value");
  /** A flag's value; `default` puts the field back. */
  const given = <T>(flag: keyof typeof FLAGS, back: T, read: (raw: string) => T): T | undefined => (flags[flag] === undefined ? undefined : flags[flag] === "default" ? back : read(flags[flag]));
  const { look, layout } = DEFAULT_INTERFACE;
  const patch = (v: InterfaceView): InterfacePatch => ({
    look: {
      theme: given("theme", look.theme, (r) => pick("theme", r, THEME_IDS)),
      light: given("light", look.light, (r) => palette("light", r, v.interface.look.light)),
      dark: given("dark", look.dark, (r) => palette("dark", r, v.interface.look.dark)),
      text: given("text", look.text, (r) => pick("text", r, TEXT_SIZES)),
      density: given("density", look.density, (r) => pick("density", r, DENSITIES)),
      radius: given("radius", look.radius, (r) => whole("radius", r)),
    },
    layout: {
      railSide: given("rail-side", layout.railSide, (r) => pick("rail-side", r, ["left", "right"])),
      railWidth: given("rail-width", layout.railWidth, (r) => whole("rail-width", r)),
      recent: given("recent", layout.recent, (r) => whole("recent", r)),
      hide: given("hide", layout.hide, (r) => pieces(r).map((x) => pick("hide", x, RAIL_PARTS))),
      open: given("open", layout.open, (r) => r),
      title: given("title", layout.title, (r) => r),
      shortcuts: given("shortcuts", layout.shortcuts, shortcuts),
    },
  });
  const c = await turnClient(ctx);
  const r = await edit(c, patch);
  await unseen(ctx, c, [r.after.interface.layout.open]);
  if (!changed(ctx, r)) return 0;
  const covered = flags.theme ? SCHEMES.filter((s) => r.after.interface.look[s]) : [];
  if (covered.length) ctx.print.line(`The ${covered.join(" and ")} scheme keeps colours of its own over any theme; ${covered.map((s) => `--${s} default`).join(" ")} takes them off.`);
  return 0;
};

/** An app that is not here is taken, for a machine that is away, but a mistyped one should not pass unnoticed. */
async function unseen(ctx: Ctx, c: Client, refs: string[]): Promise<void> {
  const apps = refs.filter((r) => r.startsWith("app:"));
  if (!apps.length) return;
  const { apps: offered } = await c.get<{ apps: string[] }>("/api/dashboards/cards");
  for (const ref of apps) if (!offered.includes(ref.slice("app:".length))) ctx.io.err(`${ref} is not among the apps here now, so nothing shows for it; space dashboard cards lists them`);
}

// ---------------------------------------------------------------- the rail

function indexIn(list: { names: string[] }[], name: string, what: string): number {
  const i = /^\d{1,2}$/.test(name) ? Number(name) - 1 : list.findIndex((x) => x.names.includes(name));
  if (!list[i]) throw new UsageError(`no ${what} ${name}; space interface show lists them`);
  return i;
}

function position(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new UsageError(`a position is a number from 1, not ${raw}`);
  return n - 1;
}

const rail = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { at: { kind: "value" } });
  const [verb = "show", ...names] = positional;
  const at = flags.at === undefined ? undefined : position(flags.at);
  const c = await turnClient(ctx);
  const refOf = (now: string[], name: string) => now[indexIn(now.map((r) => ({ names: [r] })), name, "pinned entry")]!;
  let added: string[] = [];
  let change: (now: string[]) => string[];
  if (verb === "show") {
    noMore(names, 0);
    const v = await c.get<InterfaceView>(PATH);
    if (ctx.flags.json) return ctx.print.data(v), 0;
    return printRail(ctx, v), 0;
  } else if (verb === "set" || verb === "add") {
    need(names, 0, "REF");
    added = names;
    change = (now) => {
      if (verb === "set") return names;
      const next = now.filter((r) => at === undefined || !names.includes(r));
      next.splice(at ?? next.length, 0, ...names.filter((r) => !next.includes(r)));
      return next;
    };
  } else if (verb === "remove") {
    need(names, 0, "ENTRY");
    const now = (await c.get<InterfaceView>(PATH)).rail;
    const gone = names.map((n) => refOf(now, n));
    change = (r) => r.filter((x) => !gone.includes(x));
  } else if (verb === "move") {
    const to = position(need(names, 1, "POSITION"));
    noMore(names, 2);
    const ref = refOf((await c.get<InterfaceView>(PATH)).rail, names[0]!);
    change = (now) => {
      const next = now.filter((x) => x !== ref);
      if (next.length < now.length) next.splice(to, 0, ref);
      return next;
    };
  } else throw new UsageError(`rail takes show, set, add, remove or move, not ${verb}`);
  const r = await edit(c, (v) => ({ rail: change(v.rail) }));
  await unseen(ctx, c, added);
  if (changed(ctx, r)) printRail(ctx, r.after);
  const missing = added.filter((ref) => !r.after.rail.includes(ref));
  if (!missing.length) return 0;
  ctx.io.err(`not pinned, there is no such dashboard: ${missing.join(", ")}; space dashboard list shows them`);
  return 1;
};

// ---------------------------------------------------------------- parts

const add = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { height: { kind: "value" } });
  const where = need(positional, 0, "PLACE");
  const ref = need(positional, 1, "REF");
  noMore(positional, 2);
  const place = PLACES.find((p) => p === where);
  if (!place) throw new UsageError(`${where} is not a place: ${PLACES.map((p) => `${p} (${WHERE[p]})`).join("; ")}`);
  if (!/^(widget|component):\S+$/.test(ref)) throw new UsageError(`${ref} is not a part: component:ID (space component create makes one and prints its id) or widget:APP/NAME (space dashboard cards lists them)`);
  const h = flags.height === undefined ? undefined : whole("height", flags.height);
  const r = await edit(await turnClient(ctx), ({ interface: { parts } }) => {
    const there = parts.some((p) => p.place === place && p.ref === ref);
    return { parts: there ? parts.map((p) => (p.place === place && p.ref === ref ? { ...p, h: h ?? p.h } : p)) : [...parts, { place, ref, h: h ?? 160 }] };
  });
  if (changed(ctx, r)) printParts(ctx, r.after);
  return 0;
};

const remove = async (ctx: Ctx, argv: string[]) => {
  const { positional } = parseArgs(argv, {});
  const name = need(positional, 0, "PART");
  noMore(positional, 1);
  const c = await turnClient(ctx);
  const { parts } = (await c.get<InterfaceView>(PATH)).interface;
  if (parts.filter((p) => p.ref === name).length > 1) throw new UsageError(`${name} stands in more than one place; use its number or id in space interface show`);
  const { id } = parts[indexIn(parts.map((p) => ({ names: [p.id, p.ref] })), name, "part")]!;
  const r = await edit(c, (v) => ({ parts: v.interface.parts.filter((p) => p.id !== id) }));
  if (changed(ctx, r)) printParts(ctx, r.after);
  return 0;
};

// ---------------------------------------------------------------- the way back

const undo = async (ctx: Ctx, argv: string[]) => {
  noMore(parseArgs(argv, {}).positional, 0);
  const c = await turnClient(ctx);
  const before = await c.get<InterfaceView>(PATH);
  const after = await c.json<InterfaceView>("POST", `${PATH}/undo`, { base: before.rev });
  if (ctx.flags.json) return ctx.print.data(after), 0;
  // The Server passes over a change that has nothing left to take back.
  const last = before.changes[before.changes.length - after.changes.length - 1];
  ctx.print.line(`Undone: ${last?.what.join(", ")}, changed by ${last?.by ?? "the person"}. ${after.changes.length} more can be undone.`);
  return 0;
};

const reset = async (ctx: Ctx, argv: string[]) => {
  noMore(parseArgs(argv, {}).positional, 0);
  const c = await turnClient(ctx);
  const before = await c.get<InterfaceView>(PATH);
  if (changed(ctx, { before, after: await c.delete<InterfaceView>(PATH) })) ctx.print.line("Look, layout and parts are the defaults. The rail's pinned entries stay; space interface rail changes them.");
  return 0;
};

export const interfaceNoun: Noun = {
  name: "interface",
  summary: "how the shell looks and what stands where: theme, colours, rail, start page, parts (docs/interface.md)",
  verbs: {
    show: { usage: "", summary: "what is set, by the names `set` takes, with the pinned entries and the parts numbered", example: "space interface show", run: show },
    set: {
      usage: '[--theme T] [--light "ground=#..,sheet=#..,text=#..,accent=#.."] [--dark ...] [--text S] [--density D] [--radius PX] [--rail-side left|right] [--rail-width PX] [--recent N] [--hide recent,all,inbox|none] [--open start|REF] [--title WORDS] [--shortcuts LIST|none]',
      summary: "change only the fields named; the value `default` puts one back",
      example: 'space interface set --theme plain --light "ground=#f3f7f4,sheet=#ffffff,text=#16211b,accent=#1f7a4d"\n  space interface set --density compact --hide inbox,all --shortcuts "app,Plan my day=Plan my day, please"',
      run: set,
    },
    rail: { usage: "[set REF... | add REF... [--at N] | remove ENTRY... | move ENTRY N]", summary: "the rail's pinned entries, by number or ref; alone it lists them", example: "space interface rail add app:calendar --at 1", run: rail },
    add: { usage: "PLACE REF [--height PX]", summary: "put a part in a place (160 px high unless given, 40 to 480); again with another height resizes it", example: "space interface add rail-bottom component:3f9a --height 200", run: add },
    remove: { usage: "PART", summary: "take a part off, by its number, id or ref; the component itself stays", example: "space interface remove 1", run: remove },
    undo: { usage: "", summary: "take the last change back, whoever made it; again for the one before, 20 in all. All of one turn's changes go together, so mend your own last step with set", example: "space interface undo", run: undo },
    reset: { usage: "", summary: "the defaults again, except the pinned entries; undo takes this back too", example: "space interface reset", run: reset },
  },
  notes: [
    "Fields:",
    `  theme        ${THEME_IDS.join(", ")}`,
    "  light, dark  four colours for that scheme, the rest is derived. Refused when they cannot be read: text under",
    "               7:1 on ground or sheet, accent under 4.5:1 on the sheet, a dark sheet for light or a light one for dark.",
    "               Set both schemes when asked for a colour: the person's browser may show either.",
    `  text         ${TEXT_SIZES.join(", ")};  density: ${DENSITIES.join(", ")};  radius: corners, 0 to 28 px`,
    "  rail-width   200 to 420 px;  recent: conversations listed, 3 to 50;  hide: New, Search and Settings always stay",
    "  open         what the shell opens first: start, app:APP, agent:APP/NAME, dashboard:ID or builtin:NAME (store, orders,",
    "               develop, pages, shortcuts, terminal, desktop, tasks, inbox, settings); the rail pins the same, without start",
    `  shortcuts    under the start box: ${SHORTCUTS.join(", ")}, or "Label=text" whose text goes into the box, unsent`,
    "",
    `Places for parts, ${PARTS_A_PLACE} in each:`,
    ...PLACES.map((p) => `  ${p.padEnd(11)}  ${WHERE[p]}`),
    "A part is component:ID, which you make first with space component create, or an app's widget:APP/NAME.",
    "",
    "Every open browser changes at once, and the person sees a notice with Undo. Change only what was asked.",
  ],
};
