import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

import { assertIsolated, axText, extraEnv, parseAt, chromeArgs, CliError, COMMANDS, dialogNext, dialogNote, formatAx, main, parseArgs, parseHoldMs, parseKey, parseTarget, parseViewport, readDialog, readState, realPlaces, removeState, roleNameMatches, serverEnv, statePath, summarizeNetwork, validSession, writeState, type State } from "./control-space.ts";

// Pure logic only. The end-to-end run (a real Server and Chrome) is opt-in: CONTROL_SPACE_E2E=1.

let base = "";
const prevDir = process.env.CONTROL_SPACE_DIR;
beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "control-space-test-"));
  process.env.CONTROL_SPACE_DIR = base;
});
afterAll(() => {
  if (prevDir === undefined) delete process.env.CONTROL_SPACE_DIR;
  else process.env.CONTROL_SPACE_DIR = prevDir;
  rmSync(base, { recursive: true, force: true });
});

describe("arguments", () => {
  test("command, positionals, value and boolean flags, --x=y, --", () => {
    expect(parseArgs(["type", "--session", "b", "textarea", "hi there", "--clear", "--json"])).toEqual({ command: "type", args: ["textarea", "hi there"], flags: { session: "b", clear: true, json: true } });
    expect(parseArgs(["wait-settle", "--timeout=5"])).toEqual({ command: "wait-settle", args: [], flags: { timeout: "5" } });
    expect(parseArgs(["eval", "--", "--x", "1 - -2"])).toEqual({ command: "eval", args: ["--x", "1 - -2"], flags: {} });
    expect(parseArgs(["-h"]).flags.help).toBe(true);
    expect(() => parseArgs(["up", "--session"])).toThrow(/--session needs a value/);
  });

  test("--at is a point inside an element as fractions of its box", () => {
    expect(parseAt(undefined)).toEqual([0.5, 0.5]);
    expect(parseAt("0.25, 0.8")).toEqual([0.25, 0.8]);
    expect(() => parseAt("1.5,0")).toThrow(/fractions/);
    expect(() => parseAt(true)).toThrow(/fractions/);
    expect(() => parseAt("10")).toThrow(/fractions/);
  });

  test("--env repeats and becomes the Server's extra variables; the isolation's own are refused", () => {
    const { flags } = parseArgs(["up", "--env", "SPACE_DESKTOP_ENABLED=1", "--env=SPACE_NAME=a=b"]);
    expect(flags.env).toEqual(["SPACE_DESKTOP_ENABLED=1", "SPACE_NAME=a=b"]);
    expect(extraEnv(flags.env)).toEqual({ SPACE_DESKTOP_ENABLED: "1", SPACE_NAME: "a=b" });
    expect(extraEnv(undefined)).toEqual({});
    expect(() => extraEnv(["SPACE_HOME=/x"])).toThrow(/cannot set SPACE_HOME/);
    expect(() => extraEnv(["SPACE_SUPERVISOR=space"])).toThrow(/cannot set SPACE_SUPERVISOR/);
    expect(() => extraEnv(["no-equals"])).toThrow(/KEY=VALUE/);
  });

  test("session names", () => {
    expect(validSession("default")).toBe("default");
    expect(validSession("proof-2")).toBe("proof-2");
    for (const bad of ["", "-x", "a/b", "../x", "x".repeat(33)]) expect(() => validSession(bad)).toThrow(CliError);
  });

  test("targets: css, text contains/exact, role with and without name", () => {
    expect(parseTarget('textarea[aria-label="Message"]')).toEqual({ kind: "css", selector: 'textarea[aria-label="Message"]' });
    expect(parseTarget("text=Inbox")).toEqual({ kind: "text", text: "Inbox", exact: false });
    expect(parseTarget('text="Inbox"')).toEqual({ kind: "text", text: "Inbox", exact: true });
    expect(parseTarget('role=button[name="Send"]')).toEqual({ kind: "role", role: "button", name: "Send" });
    expect(parseTarget("role=button[name='Say \\'hi\\'']")).toEqual({ kind: "role", role: "button", name: "Say 'hi'" });
    expect(parseTarget("role=dialog")).toEqual({ kind: "role", role: "dialog" });
    expect(() => parseTarget("role=button[label=x]")).toThrow(/role=<role>\[name=/);
    expect(() => parseTarget("  ")).toThrow(/empty target/);
  });

  test("role targets: name^= matches the start of the name, name= the whole of it", () => {
    const prefix = parseTarget('role=button[name^="Updates"]');
    expect(prefix).toEqual({ kind: "role", role: "button", name: "Updates", prefix: true });
    expect(roleNameMatches(prefix as { name: string; prefix: true }, "Updates 2")).toBe(true);
    expect(roleNameMatches(prefix as { name: string; prefix: true }, "Updates")).toBe(true);
    expect(roleNameMatches(prefix as { name: string; prefix: true }, "All updates")).toBe(false);
    const exact = parseTarget('role=button[name="Updates"]');
    expect(roleNameMatches(exact as { name: string }, "Updates 2")).toBe(false);
    expect(roleNameMatches(exact as { name: string }, "Updates")).toBe(true);
    expect(roleNameMatches({}, "anything")).toBe(true);
    expect(() => parseTarget('role=button[name*="x"]')).toThrow(/name\^=/);
  });

  test("hold --ms: whole milliseconds 50..10000, default 700", () => {
    expect(parseHoldMs(undefined)).toBe(700);
    expect(parseHoldMs("550")).toBe(550);
    for (const bad of ["20", "1.5", "abc", "20000", true] as const) expect(() => parseHoldMs(bad)).toThrow(CliError);
  });

  test("keys: modifiers, codes, characters, named keys", () => {
    expect(parseKey("Meta+KeyK")).toEqual({ key: "k", code: "KeyK", windowsVirtualKeyCode: 75, modifiers: 4 });
    expect(parseKey("Enter")).toEqual({ key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 0, text: "\r" });
    expect(parseKey("Escape")).toEqual({ key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, modifiers: 0 });
    expect(parseKey("Shift+Tab").modifiers).toBe(8);
    expect(parseKey("Shift+KeyA")).toMatchObject({ key: "A", text: "A" });
    expect(parseKey("a")).toMatchObject({ key: "a", code: "KeyA", text: "a" });
    expect(parseKey("Control+Alt+Digit1")).toMatchObject({ key: "1", code: "Digit1", modifiers: 3 });
    expect(parseKey("F5").windowsVirtualKeyCode).toBe(116);
    expect(parseKey("/")).toMatchObject({ key: "/", text: "/" });
    expect(() => parseKey("Hyper+KeyK")).toThrow(/unknown modifier/);
    expect(() => parseKey("Banana")).toThrow(/unknown key/);
  });

  test("viewports", () => {
    expect(parseViewport("375")).toEqual({ width: 375, height: 812, mobile: true, scale: 2 });
    expect(parseViewport("1440")).toEqual({ width: 1440, height: 900, mobile: false, scale: 1 });
    expect(parseViewport("390x844", true)).toEqual({ width: 390, height: 844, mobile: true, scale: 2 });
    expect(() => parseViewport("wide")).toThrow(CliError);
    expect(() => parseViewport("100x100")).toThrow(/outside/);
  });

  test("every command has a usage and a summary", () => {
    for (const [name, c] of Object.entries(COMMANDS)) expect(c.usage.startsWith(name)).toBe(true);
    for (const n of ["up", "doctor", "down", "goto", "snapshot", "screenshot", "click", "type", "press", "eval", "viewport", "lang", "theme", "wait-settle", "console", "network-log"]) expect(COMMANDS[n]).toBeDefined();
  });
});

describe("state file", () => {
  const state = (session: string): State => ({ version: 1, session, root: "/r", runDir: join(base, `${session}-x`), home: "/h", spaceHome: "/s", profile: "/p", evidence: "/e", url: "http://127.0.0.1:1", port: 1, packagePort: 2, pids: { server: { pid: 1, start: "t" } }, consoleCursor: 0, networkCursor: 0, shots: 0, viewport: parseViewport("1440"), createdAt: "now" });

  test("written under CONTROL_SPACE_DIR, read back, removed; one file per session", () => {
    expect(statePath("a")).toBe(join(base, "a.json"));
    expect(readState("a")).toBeNull();
    writeState(state("a"));
    writeState({ ...state("b"), port: 9 });
    expect(readState("a")?.pids.server?.pid).toBe(1);
    expect(readState("b")?.port).toBe(9);
    removeState("a");
    expect(readState("a")).toBeNull();
    expect(readState("b")).not.toBeNull();
    removeState("b");
  });

  test("a state file of another session name is refused", async () => {
    writeState(state("c"));
    await Bun.write(statePath("d"), JSON.stringify(state("c")));
    expect(() => readState("d")).toThrow(/not one this version wrote/);
    removeState("c");
    removeState("d");
  });
});

describe("isolation", () => {
  const run = () => {
    const d = mkdtempSync(join(base, "run-"));
    mkdirSync(join(d, "home"));
    mkdirSync(join(d, "space"));
    return d;
  };
  const env = (d: string) => serverEnv({ path: "/usr/bin", home: join(d, "home"), spaceHome: join(d, "space"), tmp: join(d, "tmp"), port: 4000, packagePort: 4001, session: "t" });

  test("the Server's environment is built from nothing, supervisor operator, router off", () => {
    const e = env("/x");
    expect(e.SPACE_SUPERVISOR).toBe("operator");
    expect(e.HOME).toBe(join("/x", "home"));
    expect(e.SPACE_HOME).toBe(join("/x", "space"));
    expect(e.SPACE_ROUTER).toBe("none");
    expect(e.SPACE_NAME).toBe("verify-t");
    expect(Object.keys(e).every((k) => ["PATH", "HOME", "TMPDIR", "LANG"].includes(k) || k.startsWith("XDG_") || k.startsWith("SPACE_"))).toBe(true);
  });

  test("accepts temp HOME and SPACE_HOME inside the run folder", () => {
    const d = run();
    expect(() => assertIsolated(env(d), d, ["/nowhere-real"])).not.toThrow();
  });

  test("refuses the real home or workspace, a folder outside the run, and supervisor space", () => {
    const d = run();
    const real = userInfo().homedir;
    expect(realPlaces({})).toContain(join(real, ".ai-space"));
    expect(() => assertIsolated({ ...env(d), HOME: real }, d)).toThrow(/HOME/);
    expect(() => assertIsolated({ ...env(d), SPACE_HOME: join(real, ".ai-space") }, d)).toThrow(/SPACE_HOME/);
    expect(() => assertIsolated({ ...env(d), SPACE_SUPERVISOR: "space" }, d, [])).toThrow(/operator/);
    expect(() => assertIsolated({ ...env(d), HOME: tmpdir() }, d, [])).toThrow(/not inside the run folder/);
    // A run folder that holds the real workspace is refused too.
    expect(() => assertIsolated(env(d), d, [join(d, "space", "ws")])).toThrow(/overlaps/);
  });

  test("Chrome: headless, mock keychain, own profile, DevTools on a free port", () => {
    const a = chromeArgs("/p", parseViewport("1440"));
    for (const f of ["--headless=new", "--use-mock-keychain", "--no-first-run", "--user-data-dir=/p", "--remote-debugging-port=0", "--disable-features=BackForwardCache"]) expect(a).toContain(f);
    // Without it Google Chrome runs GoogleUpdater --install in the real ~/Library (SKILL.md).
    expect(a).toContain("--disable-updater-scheduler");
  });
});

describe("native dialogs", () => {
  test("the keeper's record is read back; the note and next command fit the dialog's type", () => {
    const dir = mkdtempSync(join(base, "dialog-"));
    expect(readDialog(dir)).toBeNull();
    const d = { type: "confirm", message: "Remove Space Assistant from the team?", t: 1 };
    writeFileSync(join(dir, "dialog.json"), JSON.stringify(d));
    expect(readDialog(dir)).toEqual(d);
    expect(dialogNote(d)).toBe('the page shows a native confirm("Remove Space Assistant from the team?") and waits for an answer');
    expect(dialogNext(d)).toBe("bun run control-space dialog accept   (or dialog dismiss)");
    expect(dialogNext({ ...d, type: "alert" }, " --session b")).toBe("bun run control-space dialog accept --session b");
    expect(dialogNext({ ...d, type: "prompt" })).toContain("dialog accept --text '<answer>'");
    expect(dialogNote({ ...d, message: "x".repeat(300) })).toContain("…");
  });
});

describe("network and accessibility formatting", () => {
  test("requests in start order with outcome; failures and 4xx/5xx flagged, cancels not", () => {
    const n = summarizeNetwork([
      { e: "req", id: "1", t: 10, method: "GET", url: "/a", type: "Fetch" },
      { e: "req", id: "2", t: 11, method: "POST", url: "/b", type: "Fetch" },
      { e: "req", id: "3", t: 12, method: "GET", url: "/c", type: "Fetch" },
      { e: "req", id: "4", t: 13, method: "GET", url: "/d", type: "Fetch" },
      { e: "res", id: "1", status: 200, mime: "application/json" },
      { e: "end", id: "1", t: 20 },
      { e: "res", id: "2", status: 500 },
      { e: "end", id: "2", t: 30 },
      { e: "fail", id: "3", t: 31, error: "net::ERR_CONNECTION_REFUSED" },
      { e: "fail", id: "4", t: 32, error: "net::ERR_ABORTED", canceled: true },
      { e: "req", id: "5", t: 40, method: "GET", url: "/events", type: "EventSource" },
    ]);
    expect(n.map((x) => [x.url, x.state, x.flagged])).toEqual([
      ["/a", "done", false],
      ["/b", "done", true],
      ["/c", "failed", true],
      ["/d", "failed", false],
      ["/events", "pending", false],
    ]);
    expect(n[0]!.end! - n[0]!.start).toBe(10);
  });

  test("a request the old document left pending is abandoned at the next page load, not pending forever", () => {
    const n = summarizeNetwork([
      { e: "req", id: "1", t: 10, method: "POST", url: "/ping", type: "Ping" },
      { e: "req", id: "2", t: 11, method: "GET", url: "/", type: "Document" },
      { e: "res", id: "2", status: 200 },
      { e: "nav", id: "", t: 12 },
      { e: "req", id: "3", t: 13, method: "GET", url: "/api/x", type: "Fetch" },
    ]);
    expect(n.map((x) => [x.url, x.state, x.flagged])).toEqual([
      ["/ping", "abandoned", false],
      ["/", "pending", false],
      ["/api/x", "pending", false],
    ]);
  });

  test("tree: ignored and unnamed generic nodes flattened, repeated text dropped, states shown", () => {
    const nodes = [
      { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "ai-space" }, childIds: ["2"], backendDOMNodeId: 1 },
      { nodeId: "2", role: { value: "generic" }, name: { value: "" }, parentId: "1", childIds: ["3", "5", "6"], backendDOMNodeId: 2 },
      { nodeId: "3", role: { value: "button" }, name: { value: "Send" }, parentId: "2", childIds: ["4"], properties: [{ name: "disabled", value: { value: true } }], backendDOMNodeId: 3 },
      { nodeId: "4", role: { value: "StaticText" }, name: { value: "Send" }, parentId: "3", backendDOMNodeId: 4 },
      { nodeId: "5", ignored: true, role: { value: "none" }, parentId: "2", childIds: ["7"] },
      { nodeId: "6", role: { value: "textbox" }, name: { value: "Message" }, value: { value: "hi" }, parentId: "2", properties: [{ name: "focused", value: { value: true } }], backendDOMNodeId: 6 },
      { nodeId: "7", role: { value: "StaticText" }, name: { value: "No past sessions" }, parentId: "5", backendDOMNodeId: 7 },
    ];
    expect(axText(formatAx(nodes))).toBe(['RootWebArea "ai-space"', '  button "Send" [disabled]', '  text "No past sessions"', '  textbox "Message" [focused, value="hi"]'].join("\n"));
    expect(axText(formatAx(nodes, 3))).toBe('button "Send" [disabled]');
  });
});

describe("the CLI's own surface", () => {
  test("--help exits 0; an unknown command or flag exits 2 and names what to run", async () => {
    const out: string[] = [];
    const log = console.log, err = console.error;
    console.log = (s: string) => out.push(s);
    console.error = (s: string) => out.push(s);
    try {
      expect(await main(["--help"])).toBe(0);
      expect(await main(["click", "--help"])).toBe(0);
      expect(await main(["frob"])).toBe(2);
      expect(await main(["click", "--wat", "x"])).toBe(2);
      expect(await main(["doctor", "--json", "--session", "nobody-here"])).toBe(1);
    } finally {
      console.log = log;
      console.error = err;
    }
    expect(out.join("\n")).toContain("next: bun run control-space --help");
    expect(out.join("\n")).toContain("click has no --wat");
    const last = JSON.parse(out.at(-1)!);
    expect(last).toEqual({ ok: false, error: 'no instance for session "nobody-here"', next: "bun run control-space up --session nobody-here" });
  });
});

// A real Server and Chrome: CONTROL_SPACE_E2E=1 HOME=$(mktemp -d) bun test ./.claude/skills/verify-space/
test.skipIf(!process.env.CONTROL_SPACE_E2E)(
  "end to end: up, doctor, open the chat, type, down",
  async () => {
    const cli = (...a: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "control-space.ts"), ...a, "--session", "e2e", "--json"], { env: { ...process.env, CONTROL_SPACE_DIR: base }, stdout: "pipe", stderr: "pipe" });
    const json = (r: ReturnType<typeof cli>) => JSON.parse(r.stdout.toString());
    try {
      const up = json(cli("up"));
      expect(up.ok).toBe(true);
      expect(json(cli("doctor")).ok).toBe(true);
      expect(json(cli("goto", "#chat=space/assistant")).ok).toBe(true);
      expect(json(cli("type", 'role=textbox[name="Message"]', "draft")).value).toBe("draft");
    } finally {
      const down = json(cli("down"));
      expect(down.ok).toBe(true);
    }
  },
  240_000,
);
