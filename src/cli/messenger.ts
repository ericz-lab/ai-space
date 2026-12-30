import type { ConnectionState, MessengerView, MessengersView } from "../space/messengers/types.ts";
import { need, noMore, parseArgs } from "./args.ts";
import { confirm } from "./common.ts";
import { ago } from "./output.ts";
import { type Ctx, type Noun, UsageError } from "./types.ts";

/** `space messenger`: agents talked to from a chat app, Feishu so far (docs/messengers.md). */

const PEOPLE = "/api/messengers/feishu/people";
const personAt = (name: string) => `${PEOPLE}/${encodeURIComponent(name)}`;
const STATE: Record<ConnectionState, string> = { off: "not set up (space messenger connect feishu)", connecting: "connecting", ready: "connected", refused: "refused", offline: "offline, trying again" };
const IGNORED = { stranger: "from people not bound", group: "in groups", bot: "from other bots" } as const;

const stateLine = (m: MessengerView) => `${m.platform}  ${STATE[m.connection.state]}${m.connection.problem ? `: ${m.connection.problem}` : ""}${m.appId ? `  (${m.appId})` : ""}`;

const ls = async (ctx: Ctx, argv: string[]) => {
  noMore(parseArgs(argv, {}).positional, 0);
  const c = await ctx.client();
  const res = await c.get<MessengersView>("/api/messengers");
  if (ctx.flags.json) return ctx.print.data(res), 0;
  const now = Date.now();
  for (const m of res.messengers) {
    ctx.print.line(stateLine(m));
    ctx.print.table(m.people, [
      { title: "person", get: (p) => p.name },
      { title: "agent", get: (p) => p.agent },
      { title: "approvals", get: (p) => (p.approve ? "on" : "off") },
      { title: "last message", get: (p) => (p.lastAt ? ago(p.lastAt, now) : "never") },
    ], "nobody is bound (space messenger bind NAME)");
    for (const w of m.waiting) ctx.print.line(`a code for ${w.name} waits`);
    for (const i of m.ignored) ctx.print.line(`ignored ${i.count} ${IGNORED[i.reason]}, the last ${ago(i.lastAt, now)}`);
  }
  return 0;
};

const feishu = (positional: string[]) => {
  const platform = need(positional, 0, "feishu");
  if (platform !== "feishu") throw new UsageError(`${platform}: only feishu is there`);
  noMore(positional, 1);
};

const connect = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { "app-id": { kind: "value" }, "secret-stdin": { kind: "bool" } });
  feishu(positional);
  const asks = ctx.io.isTTY && ctx.io.secret;
  if (!asks && (!flags["app-id"] || !flags["secret-stdin"])) throw new UsageError("no terminal to ask on: give --app-id and pipe the App Secret with --secret-stdin");
  const appId = flags["app-id"] ?? (await ctx.io.prompt("App ID (cli_…): ")).trim();
  // Never an argument: those show in the process list and the shell's history.
  const appSecret = (flags["secret-stdin"] ? await ctx.io.stdin() : await ctx.io.secret!("App Secret: ")).trim();
  const c = await ctx.client();
  const res = await c.post<MessengersView>("/api/messengers/feishu", { appId, appSecret });
  if (ctx.flags.json) return ctx.print.data(res), 0;
  ctx.print.line("saved; `space messenger ls` shows when it is connected");
  return 0;
};

const disconnect = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { yes: { kind: "bool", alias: "y" } });
  feishu(positional);
  if (!(await confirm(ctx, flags.yes, "Disconnect Feishu and forget the app's secret? The people stay."))) return 1;
  const c = await ctx.client();
  const res = await c.delete("/api/messengers/feishu");
  if (ctx.flags.json) return ctx.print.data(res), 0;
  ctx.print.line("disconnected");
  return 0;
};

function onOff(v: string | undefined): { approve?: boolean } {
  if (v === undefined) return {};
  if (v !== "on" && v !== "off") throw new UsageError("--approve is on or off");
  return { approve: v === "on" };
}

const PERSON = { agent: { kind: "value" as const }, approve: { kind: "value" as const } };

const bind = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { ...PERSON, id: { kind: "value" } });
  const name = need(positional, 0, "NAME");
  noMore(positional, 1);
  const body = { name, ...(flags.agent ? { agent: flags.agent } : {}), ...onOff(flags.approve), ...(flags.id ? { id: flags.id } : {}) };
  const c = await ctx.client();
  const res = await c.post<{ code?: string }>(PEOPLE, body);
  if (ctx.flags.json) return ctx.print.data(res), 0;
  if (!res.code) return ctx.print.line(`bound ${name}`), 0;
  ctx.print.line(`${name} sends this to the bot in Feishu, within 10 minutes:`);
  ctx.print.line(res.code);
  return 0;
};

const set = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, PERSON);
  const name = need(positional, 0, "NAME");
  noMore(positional, 1);
  const patch = { ...(flags.agent ? { agent: flags.agent } : {}), ...onOff(flags.approve) };
  if (!Object.keys(patch).length) throw new UsageError("give --agent or --approve on|off");
  const c = await ctx.client();
  const res = await c.patch(personAt(name), patch);
  if (ctx.flags.json) return ctx.print.data(res), 0;
  ctx.print.line(`changed ${name}`);
  return 0;
};

const unbind = async (ctx: Ctx, argv: string[]) => {
  const { flags, positional } = parseArgs(argv, { yes: { kind: "bool", alias: "y" } });
  const name = need(positional, 0, "NAME");
  noMore(positional, 1);
  if (!(await confirm(ctx, flags.yes, `Remove ${name}? What they have running is stopped; the conversations stay.`))) return 1;
  const c = await ctx.client();
  const res = await c.delete(personAt(name));
  if (ctx.flags.json) return ctx.print.data(res), 0;
  ctx.print.line(`removed ${name}`);
  return 0;
};

export const messengerNoun: Noun = {
  name: "messenger",
  summary: "talk to an agent from a chat app (Feishu)",
  verbs: {
    ls: { usage: "", summary: "the connection, who may write, and what was ignored", run: ls },
    connect: { usage: "feishu [--app-id ID] [--secret-stdin]", summary: "set the Feishu app; asks for its id and secret", run: connect },
    disconnect: { usage: "feishu [--yes]", summary: "end the connection and forget the app", run: disconnect },
    bind: { usage: "NAME [--id ou_…] [--agent APP/AGENT] [--approve on|off]", summary: "let a person write: prints the code they send to the bot", run: bind },
    set: { usage: "NAME [--agent APP/AGENT] [--approve on|off]", summary: "change a person's agent, or whether they may approve", run: set },
    unbind: { usage: "NAME [--yes]", summary: "remove a person at once", run: unbind },
  },
};
