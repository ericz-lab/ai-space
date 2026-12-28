import { homedir } from "node:os";
import type { ManagerGuard } from "../auth/manager.ts";
import { bodyFields } from "../decode.ts";
import { pathOf, withPath, withUserToolDirs } from "../host-tools.ts";
import { kindTraits } from "./kinds.ts";
import { spawnCollect } from "./process.ts";
import type { RuntimeKind } from "./types.ts";

/**
 * Signing in to an agent CLI from the panel (docs/runtimes.md#signing-in). ai-space runs the CLI's own
 * sign-in command on its own machine and passes on what that says: the page to open, a one-time code to
 * type there, or that it waits for a code from there. The account and its password are only ever entered at
 * the vendor's, and what the CLI prints is neither logged nor stored.
 *
 *   GET    /api/model/login               { logins: CliLogin[] }
 *   POST   /api/model/login {kind, here, instead?}  start one; one of that kind that still runs is answered instead,
 *                                         unless `instead` (the other way to sign in, picked in it)
 *   POST   /api/model/login/code {kind, code}  the code its page showed
 *   DELETE /api/model/login {kind}        give up
 *
 * All of them the Space's manager's, the reading too (auth/manager.ts). The commands are `KIND_TRAITS`' and the path is what the probes found:
 * nothing of either comes from a request.
 */

/**
 * Why a sign-in did not go on, as far as it can be told apart; `other` comes with the CLI's own words. `unsure`: the
 * CLI did not say in time whether it is signed in already, so nothing was started.
 */
export type LoginProblem = "code-incomplete" | "code-refused" | "expired" | "network" | "region" | "unsure" | "other";

export type CliLogin = {
  kind: RuntimeKind;
  /** `checking`: signed in, and ai-space is looking at what that changes. */
  state: "starting" | "waiting" | "checking" | "done" | "failed";
  /** The person is at this machine: the CLI opened the page itself, and hears from it when they are done. */
  here: boolean;
  /** The vendor's page. */
  url?: string;
  /** The one-time code to type there. */
  code?: string;
  /** The page may show a code that is to be given back to the CLI. */
  takesCode?: true;
  problem?: LoginProblem;
  said?: string;
};

type Entry = { login: CliLogin; stop: AbortController; write?: (text: string) => void; text: string };

export type CliLoginOptions = {
  /** The CLI's path on this machine, as the probes found it. */
  pathOf: (kind: RuntimeKind) => string | undefined;
  /** Whether it is signed in, asked of the CLI at that path now; undefined when it cannot be told in time. */
  signedIn: (kind: RuntimeKind, path: string) => Promise<boolean | undefined>;
  /** Someone signed in: look again, before the page is told. */
  onSignedIn: () => Promise<void>;
  env?: Record<string, string | undefined>;
  home?: string;
  timeoutMs?: number;
};

/** The vendors' codes last 15 minutes. */
const TIMEOUT_MS = 16 * 60_000;
/** Where a sign-in may lead: what a CLI prints becomes a link. */
const HOSTS = ["claude.ai", "claude.com", "anthropic.com", "openai.com", "chatgpt.com"];
/** One line of what a page shows to copy. */
const CODE = /^[\x21-\x7e]{4,2000}$/;

export class CliLogins {
  private readonly entries = new Map<RuntimeKind, Entry>();

  constructor(private readonly opts: CliLoginOptions) {}

  list(): CliLogin[] {
    return [...this.entries.values()].map((e) => ({ ...e.login }));
  }

  /**
   * Undefined when the kind has no such command or its CLI is not on this machine. One that still runs is answered as
   * it is: its page may be open on another device. `instead` begins anew, the other way. A CLI that is signed in
   * already is left alone and answered as `done`: its sign-in command would sign it out first.
   */
  async start(kind: RuntimeKind, here: boolean, instead = false): Promise<CliLogin | undefined> {
    const args = kindTraits(kind)?.cli?.loginArgs;
    const path = args && this.opts.pathOf(kind);
    if (!args || !path) return undefined;
    const running = this.entries.get(kind);
    if (running && running.login.state !== "done" && running.login.state !== "failed" && !(instead && running.login.here !== here && running.login.state !== "checking")) return { ...running.login };
    this.cancel(kind);
    const entry: Entry = { login: { kind, state: "starting", here }, stop: new AbortController(), text: "" };
    this.entries.set(kind, entry);
    const already = await this.opts.signedIn(kind, path).catch(() => undefined);
    // Given up meanwhile, or begun the other way.
    if (entry.stop.signal.aborted) return this.entries.has(kind) ? { ...this.entries.get(kind)!.login } : { ...entry.login, state: "failed" };
    if (already === undefined) Object.assign(entry.login, { state: "failed", problem: "unsure" });
    else if (already) await this.signedIn(entry.login);
    else void this.run(entry, [path, ...(here ? args.here : args.elsewhere)]);
    return { ...entry.login };
  }

  /** False when nothing waits for a code. */
  code(kind: RuntimeKind, code: string): boolean {
    const e = this.entries.get(kind);
    if (!e?.write || e.login.state !== "waiting" || !e.login.takesCode || !CODE.test(code)) return false;
    delete e.login.problem;
    // What it says from now on is about this code.
    e.text = "";
    e.write(`${code}\n`);
    return true;
  }

  cancel(kind: RuntimeKind): void {
    this.entries.get(kind)?.stop.abort();
    this.entries.delete(kind);
  }

  close(): void {
    for (const kind of [...this.entries.keys()]) this.cancel(kind);
  }

  private async signedIn(login: CliLogin): Promise<void> {
    login.state = "checking";
    await this.opts.onSignedIn().catch(() => {});
    login.state = "done";
  }

  private async run(entry: Entry, cmd: string[]): Promise<void> {
    const { login, stop } = entry;
    const env = this.opts.env ?? process.env;
    const home = this.opts.home ?? (env.HOME?.trim() || homedir());
    // Without ai-space's own settings and tokens. Away from this machine nobody would see a page opened on it.
    const own = Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith("SPACE_")));
    const fail = (problem: LoginProblem, said?: string) => Object.assign(login, { state: "failed", problem, ...(said ? { said } : {}) });
    try {
      const r = await spawnCollect(cmd, {
        cwd: home,
        env: { ...withPath(own, withUserToolDirs(pathOf(env) ?? "/usr/bin:/bin", home)), ...(login.here ? {} : { BROWSER: "true" }) },
        signal: stop.signal,
        timeoutMs: this.opts.timeoutMs ?? TIMEOUT_MS,
        onStdin: (write) => (entry.write = write),
        onOutput: (text) => this.heard(entry, text),
      });
      delete entry.write;
      // Spent, whatever came of it.
      for (const k of ["url", "code", "takesCode"] as const) delete login[k];
      if (r.aborted) return;
      if (r.timedOut) return void fail("expired");
      if (r.code !== 0) {
        const problem = problemOf(entry.text) ?? "other";
        return void fail(problem, problem === "other" ? lastLine(entry.text) : undefined);
      }
      await this.signedIn(login);
    } catch (e) {
      fail("other", lastLine((e as Error).message));
    }
  }

  private heard(entry: Entry, text: string): void {
    const { login } = entry;
    entry.text = (entry.text + Bun.stripANSI(text)).slice(-16_384);
    login.url ??= pageIn(entry.text);
    login.code ??= /^\s*([A-Z0-9]{4,8}-[A-Z0-9]{4,8})\s*$/m.exec(entry.text)?.[1];
    if (/paste code/i.test(entry.text)) login.takesCode = true;
    if (login.url && login.state === "starting") login.state = "waiting";
    if (problemOf(entry.text) === "code-incomplete") login.problem = "code-incomplete";
  }
}

/** The first whole address of a vendor's page. */
function pageIn(text: string): string | undefined {
  for (const [, at] of text.matchAll(/(https:\/\/\S+)(?=\s)/g)) {
    const host = URL.parse(at!)?.hostname;
    if (host && HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return at;
  }
  return undefined;
}

function problemOf(text: string): LoginProblem | undefined {
  if (/full code/i.test(text)) return "code-incomplete";
  if (/code wasn't accepted|invalid code/i.test(text)) return "code-refused";
  if (/unsupported_country|not (?:available|supported) in your (?:country|region)/i.test(text)) return "region";
  if (/timed out after|expired/i.test(text)) return "expired";
  if (/error sending request|fetch failed|ENOTFOUND|ECONN|ETIMEDOUT|network error|connection (?:refused|reset|timed out)/i.test(text)) return "network";
  return undefined;
}

/** The last thing it said, without addresses and anything that looks like a code or a token. */
function lastLine(text: string): string | undefined {
  const line = text.split("\n").map((l) => l.trim()).filter(Boolean).pop();
  return line?.replace(/https?:\/\/\S+/g, "…").replace(/[A-Za-z0-9_~+/=-]{20,}|\b[A-Z0-9]{4,8}-[A-Z0-9]{4,8}\b/g, "…").slice(0, 200) || undefined;
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

export function createCliLoginRoutes(opts: { logins: CliLogins; manager: ManagerGuard }) {
  const { logins, manager } = opts;
  const managers = (h: (body: Record<string, unknown>, kind: RuntimeKind) => Response | Promise<Response>) => async (req: Request) => {
    const no = await manager(req);
    if (no) return no;
    const body = (await bodyFields(req)) ?? {};
    const kind = body.kind;
    if (typeof kind !== "string" || !kindTraits(kind)?.cli?.loginArgs) return json({ ok: false, error: "kind must be one that has a sign-in command" }, 400);
    return h(body, kind as RuntimeKind);
  };
  return {
    "/api/model/login": {
      GET: async (req: Request) => (await manager(req)) ?? json({ ok: true, logins: logins.list() }),
      POST: managers(async (body, kind) => {
        const login = await logins.start(kind, body.here === true, body.instead === true);
        return login ? json({ ok: true, login }) : json({ ok: false, error: "it was not found on this machine; install it, then check again" }, 409);
      }),
      DELETE: managers((_, kind) => {
        logins.cancel(kind);
        return json({ ok: true });
      }),
    },
    "/api/model/login/code": {
      POST: managers((body, kind) => {
        const code = typeof body.code === "string" ? body.code.trim() : "";
        return logins.code(kind, code) ? json({ ok: true }) : json({ ok: false, error: "no sign-in waits for this code" }, 409);
      }),
    },
  };
}
