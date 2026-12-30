import { renderUnicodeCompact } from "uqr";
import type { PairingView } from "../space/remote/pairing.ts";
import type { RemoteView } from "../space/remote/service.ts";
import { type RemoteTrouble, troubleOf } from "../space/remote/trouble.ts";
import { need, noMore, parseArgs } from "./args.ts";
import { type Client, isLoopback } from "./client.ts";
import { confirm, progress } from "./common.ts";
import { ago } from "./output.ts";
import { ApiError, type Ctx, type Noun, UsageError } from "./types.ts";

/**
 * `space remote`: Settings › Connect a device for a machine without a screen (docs/remote.md#in-a-terminal). What lets a
 * device in is a person's yes at a terminal of the machine the Space runs on, so turning it on and pairing ask there and
 * have no flag that answers for them.
 */

const ROUTE = "/api/remote";
const AGAIN = "AI Space keeps trying by itself; `space remote` shows how it stands.";
const TROUBLE: Record<RemoteTrouble, (v: RemoteView) => string> = {
  offline: () => "This machine seems to be offline: it can't look up the relay's address. Check its network connection.",
  blocked: (v) => `The relay ${v.relay} doesn't answer. Networks at work or school often close that port: try another network, or have outgoing connections to it allowed.`,
  "not-allowed": (v) => `The relay ${v.relay} doesn't let this Space in yet. Send this name to whoever runs the relay: ${v.label ?? ""}`,
  barred: (v) => `The relay ${v.relay} no longer takes this Space. If you think that is a mistake, ask whoever runs the relay.`,
  address: () => "Too many new Spaces joined the relay from your network today. There is nothing to repair here; tomorrow it can.",
  wait: (v) => `New Spaces are let in a few at a time, and this one is waiting for its turn${v.refusalAt ? `, which comes about ${new Date(v.refusalAt).toLocaleString()}` : ""}. There is nothing to repair here.`,
  full: () => "The relay has no free place right now. There is nothing to repair here.",
  refused: (v) => `The relay ${v.relay} refused this Space (${v.refusal}), a reason this version doesn't know. Run \`space upgrade\`, and if it stays, ask whoever runs the relay.`,
  "rate-limit": (v) => `Let's Encrypt gives out no more certificates for now. There is nothing to repair here; it can take from hours to a few days. The answer was: ${v.problem}`,
  "none-left": (v) => `The relay ${v.relay} has given out all the certificates it may this week. There is nothing to repair here; one comes free within days.`,
  authority: (v) => `Let's Encrypt can't be reached, so there is no certificate yet. Check whether a firewall or proxy blocks acme-v02.api.letsencrypt.org. The answer was: ${v.problem}`,
  certificate: (v) => `Let's Encrypt gave no certificate. The answer was: ${v.problem}`,
};
const STATE: Record<RemoteView["state"], string> = { off: "off (space remote pair turns it on)", connecting: "connecting to the relay", certificate: "getting a certificate, about a minute the first time", ready: "ready", refused: "refused by the relay" };

/** Refuses what is the owner's alone to a turn, a task and an app, to a pipe, and for a Space on another machine. */
function ownerHere(ctx: Ctx, c: Client): void {
  const { env, isTTY, stdoutTTY } = ctx.io;
  if (env.SPACE_RUN_TOKEN?.trim() || env.SPACE_AGENT_ID?.trim() || env.SPACE_APP?.trim() || env.SPACE_APP_TOKEN?.trim()) throw new Error("only the Space's owner connects devices: an agent, a task or an app can't. Run it yourself in a terminal on this machine, or open Settings › Connect a device");
  if (!isTTY || !stdoutTTY) throw new UsageError("this asks the Space's owner, so it needs a terminal: run it yourself on this machine (over SSH: ssh -t)");
  if (!isLoopback(c.url) && (ctx.flags.url || env.SPACE_API_URL)) throw new UsageError(`devices are let in on the machine the Space runs on, not from here (${c.url})`);
}

/** Turns remote access on after a yes; false for a no. */
async function turnOn(ctx: Ctx, c: Client, v: RemoteView): Promise<boolean> {
  if (v.enabled) return true;
  ctx.print.lines([
    "This opens the Space on your phone or another computer, wherever you are. No account and no domain are needed.",
    `It goes through the relay ${v.relay}, which can't read what passes. Only devices you let in here can open the Space.`,
    "Turning it on gets a certificate from Let's Encrypt under its Subscriber Agreement: https://letsencrypt.org/repository/",
  ]);
  if (!(await confirm(ctx, false, "Turn it on?"))) return false;
  await c.json("PUT", ROUTE, { enabled: true });
  return true;
}

/** Waits until a device can connect, telling each step; undefined when something keeps it, which is told. */
async function untilReady(ctx: Ctx, c: Client): Promise<RemoteView | undefined> {
  for (let told = ""; ; await Bun.sleep(ctx.io.pollMs ?? 1000)) {
    const v = await c.get<RemoteView>(ROUTE);
    if (v.state === "ready") return v;
    const trouble = troubleOf(v);
    if (trouble) return ctx.io.err(TROUBLE[trouble](v)), ctx.io.err(AGAIN), undefined;
    if (!v.enabled) return ctx.io.err("remote access was turned off"), undefined;
    if (told !== v.state) progress(ctx, `${STATE[(told = v.state) as RemoteView["state"]]}…`);
  }
}

/** The code in black on white whatever the terminal's colours are, or none where it would not fit on a line. */
export function codeLines(url: string, columns: number): string[] {
  const rows = renderUnicodeCompact(url, { border: 2, ecc: "L" }).split("\n");
  return rows[0]!.length > columns ? [] : rows.map((r) => `\x1b[38;5;231;48;5;16m${r}\x1b[0m`);
}

/** A yes or a no: an Enter pressed while the device was awaited is neither. */
async function allows(ctx: Ctx, question: string): Promise<boolean> {
  for (let i = 0; i < 5; i++) {
    const a = (await ctx.io.prompt(`${question} [y/n] `)).trim().toLowerCase();
    if (a === "y" || a === "yes") return true;
    if (a === "n" || a === "no") return false;
  }
  return false;
}

const pair = async (ctx: Ctx, argv: string[]) => {
  noMore(parseArgs(argv, {}).positional, 0);
  const c = await ctx.client();
  ownerHere(ctx, c);
  const before = await c.get<RemoteView>(ROUTE);
  if (!(await turnOn(ctx, c, before)) || !(await untilReady(ctx, c))) return 1;
  const made = await c.post<{ id: string; url: string }>(`${ROUTE}/pairings`);
  const at = `${ROUTE}/pairings/${encodeURIComponent(made.id)}`;
  const code = codeLines(made.url, ctx.io.columns ?? 80);
  ctx.print.lines([
    "", ...code, ...(code.length ? ["", "Phone or tablet: scan the code with the camera, or in the AI Space app under Add a Space."] : ["(This window is too narrow for the QR code: make it wider and run this again, or use the link.)"]),
    "Another computer: open this link there in a browser, or add it in the AI Space app:", "", made.url, "",
    "It works once, for five minutes. Waiting for the device… (Ctrl-C ends this)",
  ]);
  const look = () => c.get<PairingView>(at);
  let p = await look();
  while (p.state === "waiting") { await Bun.sleep(ctx.io.pollMs ?? 1000); p = await look(); }
  if (p.state !== "claimed") return ctx.io.err("The code has run out. Run `space remote pair` again for a new one."), 1;
  ctx.print.lines(["", `"${p.device}" wants to connect. It shows this number:`, "", `    ${p.number}`, ""]);
  const allow = await allows(ctx, "Allow it? Only if the device shows the same number.");
  try { await c.post(at, { allow }); }
  catch (e) {
    if (!(e instanceof ApiError) || e.status !== 409) throw e;
    return ctx.io.err("That took too long, and the code has run out. Run `space remote pair` again for a new one."), 1;
  }
  ctx.print.line(allow ? "Connected. The device opens this Space by itself now. Another one: space remote pair" : "Refused. That device was not let in.");
  return allow ? 0 : 1;
};

const status = async (ctx: Ctx, argv: string[]) => {
  noMore(parseArgs(argv, {}).positional, 0);
  const v = await (await ctx.client()).get<RemoteView>(ROUTE);
  if (ctx.flags.json) return ctx.print.data(v), 0;
  ctx.print.kv([["remote access", STATE[v.state]], ["address", v.url], ["relay", v.enabled ? v.relay : ""], ["terminal", v.enabled ? (v.terminal ? "open to connected devices" : "closed to connected devices") : ""]]);
  const trouble = troubleOf(v);
  if (trouble) ctx.print.line(TROUBLE[trouble](v));
  if (v.slowUntil) ctx.print.line(`This month's traffic through the relay is used up, so connected devices are slow until ${new Date(v.slowUntil).toLocaleDateString()}.`);
  const now = Date.now();
  ctx.print.table(v.devices, [{ title: "id", get: (d) => d.id }, { title: "device", get: (d) => d.name }, { title: "last used", get: (d) => (d.lastSeenAt ? ago(d.lastSeenAt, now) : "never") }], "no device is connected (space remote pair)");
  return 0;
};

const on = async (ctx: Ctx, argv: string[]) => {
  noMore(parseArgs(argv, {}).positional, 0);
  const c = await ctx.client();
  ownerHere(ctx, c);
  const before = await c.get<RemoteView>(ROUTE);
  if (!(await turnOn(ctx, c, before))) return 1;
  const v = await untilReady(ctx, c);
  if (v) ctx.print.line(`Ready at ${v.url}. Connect a device: space remote pair`);
  return v ? 0 : 1;
};

const YES = { yes: { kind: "bool" as const, alias: "y" } };

const off = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, YES);
  noMore(positional, 0);
  const c = await ctx.client();
  if (!(await confirm(ctx, flags.yes, "Turn remote access off? Connected devices can't open this Space until it is on again; they stay paired."))) return 1;
  const v = await c.json<RemoteView>("PUT", ROUTE, { enabled: false });
  if (ctx.flags.json) return ctx.print.data(v), 0;
  ctx.print.line("remote access is off");
  return 0;
};

const remove = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, YES);
  const id = Number(need(positional, 0, "ID (space remote lists the devices)"));
  noMore(positional, 1);
  const c = await ctx.client();
  const device = (await c.get<RemoteView>(ROUTE)).devices.find((d) => d.id === id);
  if (!device) return ctx.io.err(`error: no connected device ${positional[0]} (space remote lists them)`), 1;
  if (!(await confirm(ctx, flags.yes, `Remove "${device.name}"? It is signed out at once.`))) return 1;
  await c.delete(`${ROUTE}/devices/${id}`);
  if (ctx.flags.json) return ctx.print.data({ id, name: device.name, removed: true }), 0;
  ctx.print.line(`removed "${device.name}"`);
  return 0;
};

export const remoteNoun: Noun = {
  name: "remote",
  summary: "open this Space on a phone or another computer, without a domain",
  verbs: {
    status: { usage: "", summary: "whether devices can connect, what keeps them, and the devices let in", run: status },
    pair: { usage: "", summary: "connect a device: shows a QR code and a link, then asks to let it in", run: pair },
    on: { usage: "", summary: "turn remote access on without connecting a device yet", run: on },
    off: { usage: "[--yes]", summary: "turn it off; the devices stay paired", run: off },
    remove: { usage: "ID [--yes]", summary: "sign a device out at once", run: remove },
  },
  defaultVerb: "status",
  notes: ["pair and on ask the Space's owner in a terminal on this machine; an agent, a task or an app can't answer for them (docs/remote.md#in-a-terminal)."],
};
