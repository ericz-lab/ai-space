import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isCodeFlag, langOf } from "./code.ts";
import { FakeSession, FakeSpace, TERMINAL, resumable, runCode } from "./code/testing-command.ts";
import { help } from "./main.ts";
import { runCli } from "./testing.ts";
import { EXIT, Unreachable } from "./types.ts";

const usage = "usage: space code [PATH] [-c | -r [ID]] [--on MACHINE] [--model M] [--permission ask|edit|plan|full] [--effort E] [-p WORDS|- [--deny]]";
let dir = "";
beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "space-code-")));
  mkdirSync(join(dir, "work"));
  writeFileSync(join(dir, "file"), "");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Run in a terminal in `dir`. */
const at = (argv: string[], space = new FakeSpace(), script: Parameters<typeof runCode>[2] = {}) => runCode(argv, space, { ...script, io: { ...TERMINAL, cwd: dir, ...script.io } });
/** What was opened, or the error. */
const opened = async (argv: string[], space = new FakeSpace(), script: Parameters<typeof runCode>[2] = {}) => {
  const r = await at(argv, space, script);
  return r.err.length ? r.err : space.log;
};

describe("space alone", () => {
  test("in a terminal opens a conversation in the current directory", async () => {
    for (const argv of [[], [""], ["code"]]) {
      const space = new FakeSpace();
      const r = await at(argv, space);
      expect([r.code, r.out, r.err, space.log]).toEqual([EXIT.ok, [], [], [`start here ${dir}`]]);
      expect(r.screens).toHaveLength(1);
      expect(r.screens[0]!.opts).toEqual({ lang: "en", space });
      expect(space.sessions[0]!.log).toEqual(["close"]);
    }
  });

  test("without a terminal, or with --json or --help, is the help", async () => {
    for (const io of [{}, { isTTY: true }, { stdoutTTY: true }]) {
      for (const argv of [[], [""], ["-q"]]) {
        const space = new FakeSpace();
        const r = await runCode(argv, space, { io });
        expect([r.code, r.out, r.err, r.screens, space.log]).toEqual([EXIT.ok, help(), [], [], []]);
      }
    }
    for (const argv of [["--json"], ["--help"], ["help"]]) expect((await at(argv)).out).toEqual(help());
  });

  test("with the Space down names the next step and the help", async () => {
    const space = new FakeSpace();
    space.startError = new Unreachable("http://127.0.0.1:8700", "refused");
    const r = await at([], space);
    expect(r.code).toBe(EXIT.unreachable);
    expect(r.err).toEqual(["space: ai-space not reachable at http://127.0.0.1:8700: refused", "space: is it running? `space service status` shows it, `space service start` starts it", "space: `space help` lists the commands"]);
    expect((await at(["code"], space)).err).toHaveLength(2);
  });

  test("the Space's own words are passed on as they are, and the screen's code is the command's", async () => {
    const space = new FakeSpace();
    space.startError = new Error("no runtime is signed in");
    expect([(await at([], space)).code, await opened([], space)]).toEqual([EXIT.failed, ["space: no runtime is signed in"]]);
    expect((await at([], undefined, { leaves: [{ code: 1 }] })).code).toBe(1);
  });
});

describe("dispatch", () => {
  test("a first word that is a flag of the command goes to it; no noun changes its meaning", async () => {
    expect(await opened(["--model", "claude/advanced", "--permission", "plan", "--effort=high"])).toEqual([`start here ${dir} {"model":"claude/advanced","permission":"plan","effort":"high"}`]);
    expect(await opened(["--on=david", "~/x"])).toEqual(["start david ~/x"]);
    expect(isCodeFlag("-n")).toBe(false);
    for (const w of ["-q", "-h", "--json", "--url", "--token", "--help", "--quiet"]) expect(isCodeFlag(w)).toBe(false);
  });

  test("a mistyped noun is not a path, a mistyped flag names the nearest, a path names the command", async () => {
    expect(await opened(["work"])).toEqual(["space: unknown command: work; did you mean: space hook?"]);
    expect(await opened(["stauts"])).toEqual(["space: unknown command: stauts; did you mean: space status?"]);
    expect(await opened(["--contineu"])).toEqual(["space: unknown command: --contineu; did you mean: space --continue?"]);
    expect(await opened(["./work"])).toEqual(["space: unknown command: ./work (to work in a directory: space code ./work)"]);
  });

  test("its help, from the noun and from a flag; a directory may be named like a verb", async () => {
    for (const argv of [["code", "help"], ["code", "--help"], ["help", "code"], ["-c", "--help"], ["--on", "david", "-h"]]) {
      const r = await runCli(argv);
      expect([r.code, r.out[0]]).toEqual([EXIT.ok, usage]);
      expect(r.out.join("\n")).toContain("--deny");
    }
    mkdirSync(join(dir, "chat"));
    expect(await opened(["code", "chat"])).toEqual([`start here ${join(dir, "chat")}`]);
  });
});

describe("PATH", () => {
  test("is made absolute where it was typed", async () => {
    expect(await opened(["code", "work"])).toEqual([`start here ${join(dir, "work")}`]);
    expect(await opened(["code", "~/work"], undefined, { io: { env: { HOME: dir, SPACE_API_TOKEN: "t" } } })).toEqual([`start here ${join(dir, "work")}`]);
  });

  test("that is missing, a file or a second one is a usage error", async () => {
    expect(await opened(["code", "nope"])).toEqual([`space: no such directory: ${join(dir, "nope")}`, usage]);
    expect(await opened(["code", "file"])).toEqual([`space: ${join(dir, "file")} is a file, not a directory`, usage]);
    expect((await opened(["code", "fix", "the bug"]))[0]).toBe('space: unexpected argument: the bug (words are not a message: space -p "..." sends one)');
  });

  test("is needed when the Space is on another machine, and is taken as typed there", async () => {
    const url = ["--url", "https://space.example.com"];
    const r = await at([...url]);
    expect(r.code).toBe(EXIT.usage);
    expect(r.err[0]).toBe("space: PATH is required: https://space.example.com is not this workspace's own Space and may be on another machine, where this directory means nothing. Name a directory there, or --on MACHINE");
    expect(await opened(["code", "/srv/x", ...url])).toEqual(["start here /srv/x"]);
    expect((await opened(["code", "x", ...url]))[0]).toBe("space: x is a directory on the Space's machine: type it absolute, or from ~");
    expect((await opened([], undefined, { io: { env: { SPACE_API_URL: "http://10.0.0.9:8700" } } }))[0]).toContain("PATH is required");
    // This Space's own address, from its .env's names, is still this machine.
    expect(await opened([], undefined, { io: { env: { SPACE_HOST: "10.0.0.5" } } })).toEqual([`start here ${dir}`]);
  });

  test("a given address is this machine's only as the workspace's own: a port may be forwarded", async () => {
    const env = (more: Record<string, string>) => ({ io: { env: { SPACE_HOME: "/nonexistent/space-cli-test", ...more } } });
    const here = [`start here ${dir}`];
    const forwarded = { SPACE_API_URL: "http://127.0.0.1:8701" };
    expect((await opened([], undefined, env(forwarded)))[0]).toStartWith("space: PATH is required: http://127.0.0.1:8701 is not this workspace's own Space");
    expect(await opened(["code", "/srv/x"], undefined, env(forwarded))).toEqual(["start here /srv/x"]);
    expect((await opened(["--url", "http://localhost:8701"], undefined, env({})))[0]).toContain("PATH is required");
    expect(await opened([], undefined, env({ SPACE_API_URL: "http://localhost:8700" }))).toEqual(here);
    expect(await opened([], undefined, env({ ...forwarded, SPACE_PORT: "8701" }))).toEqual(here);
    // The workspace's .env names the port.
    writeFileSync(join(dir, ".env"), "SPACE_PORT=8701\n");
    expect(await opened([], undefined, env({ ...forwarded, SPACE_HOME: dir }))).toEqual(here);
    // In a turn, a task and an app the address is the Space's own.
    for (const inside of [{ SPACE_AGENT_ID: "space/developer" }, { SPACE_APP: "notes" }] as Record<string, string>[]) {
      expect(await opened([], undefined, env({ ...forwarded, ...inside }))).toEqual(here);
      expect((await opened(["--url", "http://127.0.0.1:9"], undefined, env({ ...forwarded, ...inside })))[0]).toContain("PATH is required");
    }
  });
});

describe("--on", () => {
  test("a directory there, typed absolute", async () => {
    expect(await opened(["--on", "David", "/srv/x"])).toEqual(["start david /srv/x"]);
    expect((await opened(["--on", "david", "x"]))[0]).toBe("space: x is a directory on david: type it absolute, or from ~");
  });

  test("without PATH the project is chosen in a terminal, else listed", async () => {
    const space = new FakeSpace();
    const r = await at(["--on", "david"], space, { picks: [0] });
    expect(space.log).toEqual(["projects david", "start david /home/u/shop"]);
    expect(r.picks).toEqual([{ title: "A project on david", labels: ["shop | /home/u/shop"] }]);
    const none = await at(["--on", "david"]);
    expect([none.code, none.screens, none.err]).toEqual([EXIT.ok, [], []]);
    const piped = await runCode(["--on", "david", "-p", "x"], new FakeSpace());
    expect([piped.code, piped.err[0]]).toEqual([EXIT.usage, "space: PATH is required: a directory on david. Its projects: /home/u/shop"]);
  });

  test("an unknown and an offline machine name the ones there are", async () => {
    expect((await opened(["--on", "dave", "/x"]))[0]).toBe("space: no machine named dave: there are david, eric (offline)");
    const off = await at(["--on", "eric", "/x"]);
    expect([off.code, off.err]).toEqual([EXIT.failed, ["space: eric is offline: there are david, eric (offline)"]]);
    const alone = new FakeSpace();
    alone.known = [];
    expect((await opened(["--on", "x", "/x"], alone))[0]).toBe("space: no machine named x: this Space has no other machine (docs/peers.md)");
  });
});

describe("--continue and --resume", () => {
  const some = () => {
    const space = new FakeSpace();
    space.conversations = [resumable(), resumable({ machine: "david", session: 7, id: "david/0b9e4c1a-1111-4222-8333-444455556666", title: "", state: "needs-you" })];
    return space;
  };

  test("--continue opens the directory's newest, or says it starts a new one", async () => {
    const space = some();
    expect((await at(["-c"], space)).screens[0]!.opts.notice).toBeUndefined();
    expect(space.log).toEqual([`resumable ${JSON.stringify({ machine: null, path: dir })}`, "resume here 7"]);
    const r = await at(["--continue"]);
    expect(r.screens[0]!.opts.notice).toBe("No conversation to go on with here yet: this is a new one.");
    const zh = await at(["-c"], undefined, { io: { env: { LANG: "zh_CN.UTF-8" } } });
    expect(zh.screens[0]!.opts).toMatchObject({ lang: "zh", notice: "这里还没有可以继续的对话，已新开一个。" });
    expect((await runCode(["-c", "-p", "x"], new FakeSpace())).err[0]).toBe("No conversation to go on with here yet: this is a new one.");
  });

  test("--continue --on is the machine's newest; with none, a project of it", async () => {
    expect(await opened(["-c", "--on", "david"], some())).toEqual(['resumable {"machine":"david"}', "resume david 7"]);
    const none = new FakeSpace();
    await at(["-c", "--on", "david"], none, { picks: [0] });
    expect(none.log).toEqual(['resumable {"machine":"david"}', "projects david", "start david /home/u/shop"]);
  });

  test("--resume alone is a picker over every machine", async () => {
    const space = some();
    const r = await at(["-r"], space, { picks: [1] });
    expect(space.log).toEqual(["resumable {}", "resume david 7"]);
    expect(r.picks).toEqual([{ title: "Go on with a conversation", labels: ["Fix the cart | #7 · this machine · 3 min ago", "(untitled) | #7 · waiting for you · david · 3 min ago"] }]);
    expect((await opened(["-r"]))[0]).toBe("space: no conversation to go on with yet");
    expect((await runCode(["-r", "-p", "x"], some())).code).toBe(EXIT.usage);
  });

  test("--resume ID opens that one, of this Space or of a machine's", async () => {
    for (const [argv, which] of [
      [["-r", "7"], "resume here 7"],
      [["--resume=#7"], "resume here 7"],
      [["-r", "david/7", "--permission", "full"], 'resume david 7 {"permission":"full"}'],
      [["-r", "7", "--on", "david"], "resume david 7"],
      [["-r", "david/0b9e4c1a-1111-4222-8333-444455556666"], "resume david 7"],
      [["-r", "7", "--url", "https://space.example.com"], "resume here 7"],
    ] as const) {
      const space = some();
      await at([...argv], space);
      expect(space.log.at(-1)).toBe(which);
    }
    expect(await opened(["-r", "8"], some())).toEqual(["space: no conversation 8 to go on with: space --resume lists them"]);
    expect((await opened(["-r", "dave/8"], some()))[0]).toContain("no machine named dave");
    for (const argv of [["-r", "cart"], ["-r", "7", "work"], ["-r", "7", "-c"], ["-r", "eric/7", "--on", "david"]]) expect((await at(argv, some())).code).toBe(EXIT.usage);
  });
});

describe("what does not go together", () => {
  test("is a usage error before the Space is asked", async () => {
    for (const [argv, said] of [
      [["--permission", "root"], "--permission takes ask, edit, plan, full"],
      [["--effort", "huge"], "--effort takes low, medium, high, xhigh, max"],
      [["--deny"], "--deny goes with -p: on the screen you answer the requests"],
      [["code", "--json"], "--json goes with -p"],
      [["-p"], '-p needs the message: space -p "...", or - to read it from stdin'],
      [["-p", "  "], '-p needs the message: space -p "...", or - to read it from stdin'],
      [["-p", "fix", "work", "it"], 'unexpected argument: it (quote the message: space -p "...")'],
      [["--on"], "--on needs a value"],
      [["code", "--frob"], "unknown option --frob"],
    ] as const) {
      const space = new FakeSpace();
      const r = await at([...argv], space);
      expect([r.code, r.err, space.log]).toEqual([EXIT.usage, [`space: ${said}`, usage], []]);
    }
    const piped = await runCode(["-c"], new FakeSpace());
    expect([piped.code, piped.err[0]]).toEqual([EXIT.usage, 'space: a conversation needs a terminal; space -p "..." sends one message and prints the answer']);
  });
});

describe("the message of -p", () => {
  const sent = async (argv: string[], stdin?: string) => {
    const space = new FakeSpace();
    let read = 0;
    const r = await runCode(argv, space, { io: { cwd: dir, stdin: async () => (read++, stdin ?? "") } });
    return { read, code: r.code, log: [...space.log, ...(space.sessions[0]?.log ?? [])] };
  };

  test("is the words, with a PATH beside them; stdin is read only for -", async () => {
    expect(await sent(["-p", "what changed?"])).toEqual({ read: 0, code: 0, log: [`start here ${dir}`, "send what changed?", "close"] });
    expect((await sent(["code", "work", "--print", "- a list\n- of two"])).log).toEqual([`start here ${join(dir, "work")}`, "send - a list\n- of two", "close"]);
    expect((await sent(["-p", "x", "work"])).log[0]).toBe(`start here ${join(dir, "work")}`);
    expect(await sent(["-p", "-"], "from a pipe\n")).toEqual({ read: 1, code: 0, log: [`start here ${dir}`, "send from a pipe", "close"] });
    expect((await sent(["-p", "-"], "\n")).code).toBe(EXIT.usage);
    // The word after -p is the message, also when it is written like a flag.
    for (const word of ["-h", "--help", "--json", "-q", "-c", "--url", "--"]) expect((await sent(["-p", word])).log[1]).toBe(`send ${word}`);
    expect((await sent(["-q", "code", "-p", "--json", "work", "--permission", "plan"])).log).toEqual([`start here ${join(dir, "work")} {"permission":"plan"}`, "send --json", "close"]);
    expect((await sent(["--print=-h"])).log[1]).toBe("send -h");
  });
});

describe("what a screen leaves for", () => {
  test("another conversation, then a fresh one in its directory, in the same terminal", async () => {
    const space = new FakeSpace();
    const other = resumable({ machine: "david", session: 9 });
    const r = await at(["--effort", "low"], space, { leaves: [{ code: 0, next: { resume: other } }, { code: 0, next: { fresh: true } }, { code: 0 }] });
    expect(r.code).toBe(EXIT.ok);
    expect(space.log).toEqual([`start here ${dir} {"effort":"low"}`, "resume david 9", 'start david /work {"permission":"ask"}']);
    expect(r.screens.map((s) => s.session)).toEqual(space.sessions);
    for (const s of space.sessions) expect(s.log).toEqual(["close"]);
  });

  test("a fresh one runs with what the conversation has by then, not with the command line's", async () => {
    const space = new FakeSpace();
    const start = space.start.bind(space);
    space.start = async (where, options) => {
      const s = (await start(where, options)) as FakeSession;
      s.update({ permission: "plan", model: "codex/junior", effort: "high" });
      return s;
    };
    await at(["--permission", "full"], space, { leaves: [{ code: 0, next: { fresh: true } }] });
    expect(space.log).toEqual([`start here ${dir} {"permission":"full"}`, `start here ${dir} {"model":"codex/junior","permission":"plan","effort":"high"}`]);
  });

  test("a fresh one from a conversation whose directory is not told asks for a project; none chosen goes back", async () => {
    for (const [picks, last] of [[[0], 'start david /home/u/shop {"permission":"ask"}'], [[null], 'resume david 7 {"permission":"ask"}']] as const) {
      const space = new FakeSpace();
      space.conversations = [resumable({ machine: "david" })];
      const resume = space.resume.bind(space);
      space.resume = async (which, options) => {
        const s = (await resume(which, options)) as FakeSession;
        s.update({ place: { machine: "david", path: "", project: "" } });
        return s;
      };
      const r = await at(["-r", "david/7"], space, { leaves: [{ code: 0, next: { fresh: true } }], picks: [...picks] });
      expect(space.log.at(-1)).toBe(last);
      expect(r.screens.map((s) => s.opts.notice)).toEqual([undefined, undefined]);
    }
  });

  test("one that does not open brings the last one back, with why", async () => {
    const space = new FakeSpace();
    space.resume = async () => {
      throw new Error("david does \u001b[2Jnot answer");
    };
    const r = await at([], space, { leaves: [{ code: 0, next: { resume: resumable() } }, { code: 0 }] });
    expect(space.log).toEqual([`start here ${dir}`, `start here ${dir} {"permission":"ask"}`]);
    expect(r.screens.map((s) => [s.session, s.opts.notice])).toEqual([[space.sessions[0]!, undefined], [space.sessions[1]!, "david does [2Jnot answer"]]);

    // One with a session is gone back to by its number; one that is gone too leaves the error.
    const old = new FakeSpace();
    old.conversations = [resumable()];
    const resume = old.resume.bind(old);
    old.resume = async (which, options) => (which.session === 9 ? Promise.reject(new Error("no such conversation")) : resume(which, options));
    const to9 = { code: 0, next: { resume: resumable({ session: 9 }) } };
    expect((await at(["-r", "7"], old, { leaves: [to9] })).screens.map((s) => s.session.view().session)).toEqual([7, 7]);
    const lost = new FakeSpace();
    lost.start = async () => new FakeSession({ machine: null, path: dir, project: "p" }, 5);
    lost.resume = old.resume;
    const r2 = await at([], lost, { leaves: [to9] });
    expect([r2.code, r2.err]).toEqual([EXIT.failed, ["space: no such conversation"]]);
  });
});

test("the language is the terminal's: LC_ALL, then LC_MESSAGES, then LANG", () => {
  expect(langOf({})).toBe("en");
  expect(langOf({ LANG: "zh_CN.UTF-8" })).toBe("zh");
  expect(langOf({ LANG: "zh_CN.UTF-8", LC_ALL: "C" })).toBe("en");
  expect(langOf({ LANG: "en_US.UTF-8", LC_MESSAGES: "zh-Hant" })).toBe("zh");
});
