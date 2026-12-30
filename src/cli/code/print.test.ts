import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { WINDOWS } from "../../space/testing.ts";
import { EXIT } from "../types.ts";
import { FakeSession, FakeSpace, type Play, TERMINAL, resumable, runCode, step } from "./testing-command.ts";

const stdout = (out: string[]) => out.join("\n");
const approval = step({ id: "approval:a1", kind: "approval", name: "Bash", text: "Run rm -rf build\nmore", state: "waiting" });

describe("space -p: the answer", () => {
  const twoBlocks: Play = (s) => {
    s.steps(step({ text: "\nLook" }));
    s.steps(step({ text: "\nLooking.\n\n" }));
    s.steps(step({ text: "\nLooking.\n\n", state: "completed" }), step({ id: "tool:1", kind: "tool", name: "Bash", text: "ls -la\nsecond line" }));
    s.steps(step({ id: "text:2", text: "Done:\n\n- a" }));
    s.steps(step({ id: "text:2", text: "Done:\n\n- a\n- b\n", state: "completed" }));
    s.end("done");
  };

  test("streams the text alone, a blank line between blocks, one newline at the end", async () => {
    const chunks: string[] = [];
    const r = await runCode(["-p", "go on"], new FakeSpace(twoBlocks), { io: { write: (c) => void chunks.push(c) } });
    expect(r.code).toBe(EXIT.ok);
    expect(chunks).toEqual(["Look", "ing.", "\n\n", "Done:\n\n- a", "\n- b", "\n"]);
    expect(r.err).toEqual([]);
  });

  test("on a terminal the tools show on stderr, each on a line of its own; -q drops them", async () => {
    const r = await runCode(["-p", "go on"], new FakeSpace(twoBlocks), { io: TERMINAL });
    expect(stdout(r.out)).toBe("Looking.\n\nDone:\n\n- a\n- b");
    expect(r.err).toEqual(["· Bash: ls -la", "session #12; go on with it: space --resume 12"]);
    expect((await runCode(["-p", "go on", "-q"], new FakeSpace(twoBlocks), { io: TERMINAL })).err).toEqual([]);
  });

  test("an ending that is not what streamed is written whole", async () => {
    const r = await runCode(["-p", "x"], new FakeSpace((s) => {
      s.steps(step({ text: "Yes" }));
      s.steps(step({ text: "No, wait.", state: "completed" }));
      s.end("done");
    }));
    expect(stdout(r.out)).toBe("Yes\n\nNo, wait.");
  });

  test("the line of answers to press is left out, also while it is written", async () => {
    const chunks: string[] = [];
    const r = await runCode(["-p", "x"], new FakeSpace((s) => {
      for (const text of ["Shall I?\n\n[[cho", "Shall I?\n\n[[choices: Do it | Leave it]]"]) s.steps(step({ text }));
      s.steps(step({ text: "Shall I?\n\n[[choices: Do it | Leave it]]", state: "completed" }));
      s.end("done");
    }), { io: { write: (c) => void chunks.push(c) } });
    expect([r.code, chunks.join("")]).toEqual([EXIT.ok, "Shall I?\n"]);
  });

  test("nothing the agent writes steers the terminal; a pipe gets it as it is", async () => {
    const paint: Play = (s) => {
      s.steps(step({ id: "tool:1", kind: "tool", name: "Bash", text: "ls \u001b[1A\u202eowned" }), step({ text: "a\tb\u001b[2J\r\nc", state: "completed" }));
      s.end("done");
    };
    const r = await runCode(["-p", "x"], new FakeSpace(paint), { io: TERMINAL });
    expect([r.out, r.err[0]]).toEqual([["a\tb[2J", "c"], "· Bash: ls [1Aowned"]);
    // A runtime's own last words, a title, and an error that comes before there is a turn.
    const failed = await runCode(["-p", "x"], new FakeSpace((s) => s.end("failed", "\u001b]0;x\u0007died")), { io: TERMINAL });
    expect(failed.err[0]).toBe("space: ]0;xdied");
    const json = await runCode(["-p", "x", "--json"], new FakeSpace((s) => (s.update({ title: "a\u009b2J\u202eb" }), s.end("done"))), { io: TERMINAL });
    expect(JSON.parse(stdout(json.out))).toMatchObject({ title: "a2Jb" });
    const refused = new FakeSpace();
    refused.startError = new Error("no \u001b[2Jruntime");
    expect((await runCode(["-p", "x"], refused)).err).toEqual(["space: no [2Jruntime"]);
    expect((await runCode(["-p", "x"], new FakeSpace(paint))).out).toEqual(["a\tb\u001b[2J\r", "c"]);
  });

  test("no text at all prints nothing", async () => {
    const r = await runCode(["-p", "x"], new FakeSpace());
    expect([r.code, r.out]).toEqual([EXIT.ok, []]);
  });

  test("--json prints one object at the end", async () => {
    const r = await runCode(["-p", "go on", "--json", "--on", "david", "/srv/x"], new FakeSpace(twoBlocks));
    expect(r.code).toBe(EXIT.ok);
    expect(JSON.parse(stdout(r.out))).toEqual({ machine: "david", session: 12, title: "New one", end: "done", text: "Looking.\n\nDone:\n\n- a\n- b", error: null });
    const failed = await runCode(["-p", "x", "--json"], new FakeSpace((s) => s.end("failed", "no credit")));
    expect(failed.code).toBe(EXIT.failed);
    expect(JSON.parse(stdout(failed.out))).toMatchObject({ machine: null, end: "failed", text: "", error: "no credit" });
  });
});

describe("space -p: how it ends", () => {
  test("failed, stopped and lost exit 1 and say why", async () => {
    for (const [end, error, said] of [
      ["failed", "claude is not signed in on this machine", "space: claude is not signed in on this machine"],
      ["failed", undefined, "space: the turn failed"],
      ["stopped", undefined, "space: the turn was stopped"],
      ["lost", undefined, "space: the Space no longer says how the turn ended: space --resume 12 shows what there is"],
    ] as const) {
      const r = await runCode(["-p", "x"], new FakeSpace((s) => (s.steps(step({ text: "Half" })), s.end(end, error))));
      expect([r.code, r.out, r.err]).toEqual([EXIT.failed, ["Half"], [said]]);
    }
  });

  test("a message the Space refuses is an error, and the conversation is let go", async () => {
    const space = new FakeSpace();
    const session = new FakeSession({ machine: null, path: "/work", project: "p" }, null);
    session.send = async () => {
      throw new Error("no runtime is signed in");
    };
    space.start = async () => session;
    const r = await runCode(["-p", "x"], space);
    expect([r.code, r.err]).toEqual([EXIT.failed, ["space: no runtime is signed in"]]);
    expect(session.log).toEqual(["close"]);
  });

  test("Ctrl+C stops the turn and exits 130; a second one leaves at once", async () => {
    let press = (_code: number) => {};
    const space = new FakeSpace((s) => {
      s.steps(step({ text: "Half" }));
      setTimeout(() => press(130));
    });
    const r = await runCode(["-p", "x"], space, { press: (p) => (press = p) });
    expect([r.code, r.out]).toEqual([130, ["Half"]]);
    expect(r.err).toEqual(["space: stopping the turn; Ctrl+C again leaves at once"]);
    expect(space.sessions[0]!.log).toEqual(["send x", "stop", "close"]);
    expect(r.exits).toEqual([]);

    const stuck = new FakeSpace(() => void setTimeout(() => (press(130), press(130))));
    expect((await runCode(["-p", "x"], stuck, { press: (p) => (press = p) })).exits).toEqual([130]);
  });

  test("a Ctrl+C while the message is on its way stops the turn it becomes", async () => {
    let press = (_code: number) => {};
    const space = new FakeSpace(() => {});
    const session = new FakeSession({ machine: null, path: "/work", project: "p" }, null, () => {});
    const send = session.send.bind(session);
    session.send = async (m) => {
      press(130);
      await Bun.sleep(5);
      await send(m);
    };
    space.start = async () => session;
    const r = await runCode(["-p", "x"], space, { press: (p) => (press = p) });
    expect(r.code).toBe(130);
    expect(session.log).toEqual(["send x", "stop", "close"]);
  });
});

describe("space -p: the line to the Space", () => {
  const ctxOf = async () => {
    const { testIo } = await import("../testing.ts");
    const { Printer } = await import("../output.ts");
    const t = testIo();
    return { t, ctx: { io: t.io, flags: { json: false, quiet: false }, print: new Printer(t.io, false, false), client: () => Promise.reject(new Error()), workspace: () => Promise.reject(new Error()) } };
  };
  const run = async (play: Play, awayMs: number) => {
    const { printTurn } = await import("./print.ts");
    const { t, ctx } = await ctxOf();
    const session = new FakeSession({ machine: "david", path: "/work", project: "p" }, 3, play);
    const code = await printTurn(ctx, session, "x", { deny: false, interrupts: () => () => {}, exit: () => {}, awayMs });
    return { code, out: t.out, err: t.err, log: session.log };
  };

  test("down for good, the turn is given up as lost, and not stopped", async () => {
    const r = await run((s) => {
      s.steps(step({ text: "Half" }));
      s.update({ connection: "retrying" });
    }, 20);
    expect(r).toEqual({ code: EXIT.failed, out: ["Half"], err: ["space: the Space does not answer any more; the turn may still go on there: space --resume david/3 shows it"], log: ["send x", "close"] });
  });

  test("back in time, or while words still arrive, it goes on", async () => {
    const r = await run(async (s) => {
      for (let i = 0; i < 3; i++) {
        s.update({ connection: "retrying" });
        await Bun.sleep(60);
        s.update({ connection: "ok" });
      }
      s.update({ connection: "retrying" });
      for (const text of ["a", "ab", "abc"]) {
        await Bun.sleep(60);
        s.steps(step({ text }));
      }
      s.end("done");
    }, 150);
    expect([r.code, r.out]).toEqual([EXIT.ok, ["abc"]]);
  });
});

describe("space -p: the permission", () => {
  const said = async (argv: string[], terminal: boolean, conversations = [resumable()]) => {
    const space = new FakeSpace();
    space.conversations = conversations;
    return (await runCode(["-p", "x", ...argv], space, { io: terminal ? TERMINAL : {} })).err.filter((l) => l.includes("permission"));
  };

  test("is told on a terminal when it is not ask or the conversation is an earlier one, elsewhere only when it is full", async () => {
    expect(await said([], true)).toEqual([]);
    expect(await said(["-c"], true)).toEqual(["space: permission ask"]);
    expect(await said(["--permission", "edit"], true)).toEqual(["space: permission edit"]);
    expect(await said(["--permission", "edit", "-c"], false)).toEqual([]);
    expect(await said(["--permission", "full"], false)).toEqual(["space: permission full"]);
    expect(await said(["--permission", "full", "-q"], true)).toEqual([]);
  });
});

describe.skipIf(WINDOWS)("space -p in a pipe", () => {
  /** The real command in a process of its own, on a Space that plays `play`; what follows it in the pipe is `into`. */
  const piped = (play: string, into: string, flags = "") => {
    const program = `
      const { run } = await import(${JSON.stringify(join(import.meta.dir, "..", "main.ts"))});
      const { FakeSpace, step } = await import(${JSON.stringify(join(import.meta.dir, "testing-command.ts"))});
      const space = new FakeSpace(${play});
      const code = await run(["-p", "x", ...process.argv.slice(1)], { code: { space: async () => space } });
      console.error(space.sessions[0].log.join(","));
      process.exit(code);`;
    return Bun.spawn(["sh", "-c", `{ "$BUN" -e "$PROGRAM" -- ${flags}; echo "exit $?" >&2; } | ${into}`], { env: { ...process.env, BUN: process.execPath, PROGRAM: program }, stdout: "pipe", stderr: "pipe" });
  };
  const read = async (p: ReturnType<typeof piped>) => {
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { out: out.trim(), err: err.trim().split("\n") };
  };
  const long = `(s) => { s.steps(step({ text: "x".repeat(100_000) })); s.steps(step({ text: "x".repeat(200_000), state: "completed" })); s.end("done"); }`;

  test("a slow reader gets all of a long answer, also as JSON", async () => {
    expect(await read(piped(long, "{ sleep 0.4; wc -c; }"))).toEqual({ out: "200001", err: ["send x,close", "exit 0"] });
    const { out } = await read(piped(long, "{ sleep 0.4; cat; }", "--json"));
    expect((JSON.parse(out) as { text: string }).text).toHaveLength(200_000);
  });

  test("a reader that leaves ends it quietly, and the turn with it", async () => {
    const forever = `async (s) => { for (let i = 0, text = ""; s.view().running; i++) { s.steps(step({ text: text += "line " + i + "\\n" })); await Bun.sleep(5); } }`;
    expect(await read(piped(forever, "head -1"))).toEqual({ out: "line 0", err: ["send x,stop,close", "exit 141"] });
  });

  test("SIGTERM stops the turn, as Ctrl+C does", async () => {
    const kills = `(s) => { s.steps(step({ text: "Half" })); setTimeout(() => process.kill(process.pid, "SIGTERM"), 5); }`;
    expect(await read(piped(kills, "cat"))).toEqual({ out: "Half", err: ["space: stopping the turn; Ctrl+C again leaves at once", "send x,stop,close", "exit 143"] });
  });
});

describe("space -p: requests", () => {
  test("an approval is told once, with where to answer it, and the turn waits", async () => {
    const r = await runCode(["-p", "x", "-q"], new FakeSpace(async (s) => {
      s.steps(approval);
      s.steps(step({ text: "waiting" }));
      await Bun.sleep(1);
      s.steps({ ...approval, state: "allowed" });
      s.end("done");
    }));
    expect(r.code).toBe(EXIT.ok);
    expect(r.err).toEqual(["space: waiting for your answer: Run rm -rf build", "space: answer it in the panel or on the phone (session #12); the turn waits. --deny denies every request instead"]);
  });

  test("--deny denies approvals and questions", async () => {
    const question = step({ id: "approval:q1", kind: "approval", name: "AskUserQuestion", state: "waiting", questions: [{ id: "1", header: "DB", question: "Which database?", options: [], multiSelect: false }] });
    const space = new FakeSpace((s) => {
      s.onAnswer = (id) => (id === "approval:a1" ? s.steps({ ...approval, state: "denied" }, question) : s.end("done"));
      s.steps(approval);
    });
    const r = await runCode(["-p", "x", "--deny"], space);
    expect([r.code, r.err]).toEqual([EXIT.ok, ["space: denying: Run rm -rf build", "space: denying: Which database?"]]);
    expect(space.sessions[0]!.log).toEqual(["send x", "answer approval:a1 deny", "answer approval:q1 deny", "close"]);
  });

  test("a denial the Space does not take is tried again; the turn is stopped rather than left waiting", async () => {
    const { printTurn } = await import("./print.ts");
    const { testIo } = await import("../testing.ts");
    const { Printer } = await import("../output.ts");
    for (const [refusals, code] of [[2, EXIT.ok], [9, EXIT.failed]] as const) {
      const t = testIo();
      const session = new FakeSession({ machine: null, path: "/work", project: "p" }, 3, (s) => s.steps(approval));
      session.refusals = refusals;
      session.onAnswer = () => session.end("done");
      const flags = { json: false, quiet: false };
      const ctx = { io: t.io, flags, print: new Printer(t.io, false, false), client: () => Promise.reject(new Error()), workspace: () => Promise.reject(new Error()) };
      expect(await printTurn(ctx, session, "x", { deny: true, interrupts: () => () => {}, exit: () => {}, retryMs: 1 })).toBe(code);
      expect(session.log.filter((l) => l.startsWith("answer"))).toHaveLength(3);
      expect(session.log.includes("stop")).toBe(code !== EXIT.ok);
      if (code !== EXIT.ok) expect(t.err.at(-1)).toBe("space: could not deny a request, so the turn was stopped: the Space did not answer");
    }
  });
});

describe("space -p in a conversation that exists", () => {
  const older = { id: "t1", person: "before", steps: [step({ id: "text:1", text: "Old answer", state: "completed" })], end: "done" as const };
  const inOne = (session: FakeSession) => {
    const space = new FakeSpace();
    space.conversations = [resumable()];
    space.resume = async () => session;
    return space;
  };
  const place = { machine: null, path: "/work", project: "p" };

  test("prints only the new answer", async () => {
    const session = new FakeSession(place, 7, (s) => (s.steps(step({ text: "New answer" })), s.end("done")), [older]);
    expect((await runCode(["-p", "x", "--resume", "7"], inOne(session))).out).toEqual(["New answer"]);
  });

  test("a message added to a running turn prints what came after it", async () => {
    const running = { ...older, end: "running" as const, steps: [step({ text: "Old" })] };
    const session = new FakeSession(place, 7, (s) => {
      s.steps(step({ text: "Old answer", state: "completed" }), step({ id: "steer:1", kind: "steer", text: "x" }), step({ id: "text:2", text: "To you" }));
      s.end("done");
    }, [running]);
    expect((await runCode(["-p", "x", "-c"], inOne(session))).out).toEqual(["To you"]);
  });

  test("so it does when the running turn is still read from its beginning, with its old text and an older same message", async () => {
    const session = new FakeSession(place, 7, async (s) => {
      s.steps(step({ text: "Old answer", state: "completed" }), step({ id: "steer:1", kind: "steer", text: "earlier" }), step({ id: "text:2", text: "To that", state: "completed" }));
      await Bun.sleep(1);
      s.steps(step({ id: "steer:2", kind: "steer", text: "x\n" }), step({ id: "text:3", text: "To you" }));
      s.end("done");
    }, [older, { ...older, id: "t2", person: "go", end: "running", steps: [] }]);
    expect((await runCode(["-p", "x", "-c"], inOne(session))).out).toEqual(["To you"]);
  });

  test("a message the turn ended without reading has no answer: somebody else's is not printed", async () => {
    const unread = () => new FakeSession(place, 7, (s) => {
      s.update({ unread: ["x"] });
      // Also not after the same words of an earlier message, read back only now.
      s.steps(step({ id: "steer:1", kind: "steer", text: "x" }), step({ id: "text:2", text: "Both done", state: "completed" }));
      s.end("done");
    }, [{ ...older, end: "running" }]);
    const said = 'the turn ended before the agent read the message, so there is no answer; send it again: space --resume 7 -p "..."';
    const r = await runCode(["-p", "x", "-c"], inOne(unread()));
    expect([r.code, r.out, r.err]).toEqual([EXIT.failed, [], [`space: ${said}`]]);
    const json = await runCode(["-p", "x", "-c", "--json"], inOne(unread()));
    expect([json.code, JSON.parse(stdout(json.out))]).toMatchObject([EXIT.failed, { end: "failed", text: "", error: said }]);
  });

  test("one the runtime read together with others is found among them", async () => {
    const session = new FakeSession(place, 7, (s) => {
      s.steps(step({ id: "steer:1", kind: "steer", text: "first\nx\nlast" }), step({ id: "text:2", text: "To all" }));
      s.end("done");
    }, [{ ...older, end: "running" }]);
    expect((await runCode(["-p", "x", "-c"], inOne(session))).out).toEqual(["To all"]);
  });

  test("a message that waits behind a running turn prints its own turn alone", async () => {
    const running = { ...older, end: "running" as const };
    const session = new FakeSession(place, 7, (s) => {
      s.steps(step({ id: "text:2", text: "Still the old one" }));
      const [first] = s.view().turns;
      s.update({ queued: [], turns: [{ ...first!, end: "done" }, { id: "t2", person: "x", steps: [step({ text: "Yours" })], end: "running" }] });
      s.end("done");
    }, [running]);
    const send = session.send.bind(session);
    session.send = async (m) => {
      session.update({ queued: [m] });
      await send(m);
    };
    expect((await runCode(["-p", "x", "-c"], inOne(session))).out).toEqual(["Yours"]);
  });
});
