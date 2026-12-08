import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Recorded } from "../space/notify/testing.ts";
import { WINDOWS } from "../space/testing.ts";
import { runCli, type TestRun, type testIo } from "./testing.ts";
import type { Io } from "./types.ts";

/**
 * Test helper: golden transcripts of `space` commands. A test file opens one golden file,
 * `__golden__/<test file's name>.txt` beside it, and each case runs the real command (the verb's
 * whole body, through `run`) against a scripted Server and compares what the user and the Server
 * see with that case's section of the file:
 *
 *     ## router show: two routes, the last sync written
 *     $ space router show
 *     > GET /api/router
 *     stdout:
 *       router     caddy
 *     exit 0
 *
 * Sections are matched by title, in any order; a section no case produced fails the file. The
 * clock stands at `NOW` for the whole file and the workspace path reads `<home>`, so the
 * transcripts are the same on every machine. To write the files again after a deliberate change:
 *
 *     SPACE_TEST_UPDATE_GOLDEN=1 bun test src/cli
 *
 * then read the diff: it is what a user would see change.
 */

/** The clock of every golden case: Date.now() and new Date() read this. */
export const NOW = Date.parse("2026-03-01T12:00:00.000Z");
/** An ISO time `ms` before NOW (negative: after). */
export const before = (ms: number): string => new Date(NOW - ms).toISOString();

const UPDATE = process.env.SPACE_TEST_UPDATE_GOLDEN === "1";

type Setup = (t: ReturnType<typeof testIo>) => void;

export function goldenFile(testFile: string): {
  /** Run `space <argv>` and compare its transcript with the section `title`. */
  run: (title: string, argv: string[], setup?: Setup, overrides?: Partial<Io>) => Promise<TestRun>;
  /** A test of its own that runs one command: `run` under the same title. */
  case: (title: string, argv: string[], setup?: Setup, overrides?: Partial<Io>) => void;
  /** What varies between runs (a temporary home, a duration) and the placeholder it reads as. */
  mask: (what: string | RegExp, as: string) => void;
} {
  const file = join(dirname(testFile), "__golden__", `${basename(testFile).replace(/\.test\.ts$/, "")}.txt`);
  const expected = existsSync(file) ? parse(readFileSync(file, "utf8")) : new Map<string, string>();
  const actual = new Map<string, string>();
  const masks: [string | RegExp, string][] = [];
  beforeAll(() => void setSystemTime(new Date(NOW)));
  const cases: string[] = [];
  afterAll(async () => {
    // Only some cases ran (`bun test -t`, or Windows, where a case may skip itself): the others' sections stay.
    const partial = WINDOWS || cases.some((c) => !actual.has(c));
    setSystemTime();
    if (UPDATE) {
      // A partial run rewrites its own sections and keeps the others.
      const sections = partial ? new Map([...expected, ...actual]) : actual;
      mkdirSync(dirname(file), { recursive: true });
      await Bun.write(file, `${[...sections].map(([title, body]) => `## ${title}\n${body}`).join("\n\n")}\n`);
      return;
    }
    // A section left in the file that no case produced is a case someone removed: say so.
    if (!partial) expect([...expected.keys()].filter((k) => !actual.has(k))).toEqual([]);
  });
  const run = async (title: string, argv: string[], setup?: Setup, overrides?: Partial<Io>): Promise<TestRun> => {
    if (actual.has(title)) throw new Error(`golden case "${title}" twice`);
    const r = await runCli(
      argv,
      (t) => {
        // A question asked with no terminal to answer it shows, answered with nothing.
        t.io.prompt = async (q) => (t.err.push(`${q}<no answer>`), "");
        setup?.(t);
      },
      { cwd: "/nonexistent/space-cli-cwd", ...overrides },
    );
    // Windows paths read with forward slashes and no drive, so one file serves every system.
    const slash = (v: string) => (WINDOWS ? v.replace(/\\\\/g, "/").replace(/\\/g, "/").replace(/\b[A-Z]:\//g, "/") : v);
    const clean = (v: string) => {
      let text = slash(v);
      for (const [what, as] of masks) text = typeof what === "string" ? text.split(slash(what)).join(as) : text.replace(what, as);
      return text;
    };
    const text = clean(transcript(argv.map(clean), r));
    actual.set(title, text);
    if (!UPDATE) {
      if (!expected.has(title)) throw new Error(`no golden section "## ${title}" in ${file}; write it with SPACE_TEST_UPDATE_GOLDEN=1`);
      expect(text).toBe(expected.get(title)!);
    }
    return r;
  };
  return {
    run,
    case: (title, argv, setup, overrides) => {
      cases.push(title);
      test(title, async () => void (await run(title, argv, setup, overrides)));
    },
    mask: (what, as) => void masks.push([what, as]),
  };
}

function parse(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of text.split(/^## /m).slice(1)) {
    const nl = part.indexOf("\n");
    out.set(part.slice(0, nl), part.slice(nl + 1).replace(/\n+$/, ""));
  }
  return out;
}

/** What the command was, what it asked the Server, what it printed and how it ended. */
export function transcript(argv: string[], r: TestRun): string {
  const lines = [`$ space ${argv.map((a) => (/^[\w./:=@,+<>-]+$/.test(a) ? a : JSON.stringify(a))).join(" ")}`];
  for (const c of r.calls) lines.push(request(c));
  const indent = (out: string[]) => out.flatMap((l) => l.split("\n")).map((l) => `  ${l}`.trimEnd());
  if (r.out.length) lines.push("stdout:", ...indent(r.out));
  if (r.err.length) lines.push("stderr:", ...indent(r.err));
  lines.push(`exit ${r.code}`);
  return lines.join("\n");
}

function request(c: Recorded): string {
  const u = new URL(c.url);
  const origin = u.origin === "http://127.0.0.1:8700" ? "" : u.origin;
  const auth = c.headers.authorization;
  const who = auth && auth !== "Bearer op-token" ? ` [${auth}]` : !auth ? " [no token]" : "";
  const body = c.body === undefined ? "" : ` ${JSON.stringify(c.body)}`;
  return `> ${c.method} ${origin}${u.pathname}${u.search}${who}${body}`;
}

/** A terminal that answers every question with `reply`; the question and the answer show on stderr, as on a terminal. */
export function answers(t: ReturnType<typeof testIo>, reply: string): void {
  t.io.isTTY = true;
  t.io.prompt = async (q) => {
    t.err.push(`${q}${reply}`);
    return reply;
  };
}
