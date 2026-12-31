import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { whichUsable } from "../host-tools.ts";
import { detectPtyBackend, ptyHelper, spawnPty } from "./pty.ts";

// Both forkpty helpers. The C one (runtime/space-pty when a release carries it), built here with the host's C
// compiler; its tests are skipped where there is none.

// A cold CI runner can take longer than the default 5 s to start the compiler in beforeAll.
// (A hook's own timeout argument needs a newer Bun than .bun-version.)
setDefaultTimeout(60_000);

// Not on Windows, whatever compiler is there: forkpty is POSIX, and the pseudoconsole has conpty.test.ts.
const cc = process.platform === "win32" ? null : Bun.which("cc");
let dir = "";
let helper = "";

beforeAll(async () => {
  if (!cc) return;
  dir = await mkdtemp(join(tmpdir(), "space-pty-"));
  helper = join(dir, "space-pty");
  const proc = Bun.spawn([cc, "-O2", "-o", helper, join(import.meta.dir, "pty_helper.c"), ...(process.platform === "linux" ? ["-lutil"] : [])], { stderr: "pipe" });
  const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`cc failed (exit ${code}): ${stderr}`);
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

function run(cmd: string[], input?: (h: ReturnType<typeof spawnPty>, out: () => string) => void, backend: "helper" | "python" = "helper"): Promise<{ out: string; code: number | null }> {
  return new Promise((done) => {
    let out = "";
    const dec = new TextDecoder();
    const h = spawnPty(backend, {
      cmd,
      cwd: "/",
      env: { PATH: "/usr/bin:/bin", TERM: "xterm-256color" },
      cols: 100,
      rows: 30,
      onData: (d) => (out += dec.decode(d, { stream: true })),
      onExit: (code) => done({ out, code }),
    });
    input?.(h, () => out);
  });
}

describe.skipIf(!cc)("space-pty", () => {
  test("is found through SPACE_PTY_HELPER and chosen first", () => {
    expect(ptyHelper({ SPACE_PTY_HELPER: helper })).toBe(helper);
    expect(detectPtyBackend({ SPACE_PTY_HELPER: helper })).toBe("helper");
    expect(ptyHelper({ SPACE_PTY_HELPER: join(dir, "missing") })).toBeUndefined();
  });

  test("runs a command in a terminal of the asked size and returns its status", async () => {
    process.env.SPACE_PTY_HELPER = helper;
    try {
      const r = await run(["/bin/sh", "-c", "test -t 0 && stty size; exit 3"]);
      expect(r.out).toContain("30 100");
      expect(r.code).toBe(3);
    } finally {
      delete process.env.SPACE_PTY_HELPER;
    }
  });

  test("takes keystrokes and resizes, gives the shell a controlling terminal, hangs up on kill", async () => {
    process.env.SPACE_PTY_HELPER = helper;
    try {
      const enc = new TextEncoder();
      const r = await run(["/bin/sh"], (h, out) => {
        // Input and resizes share the helper's one ordered channel, so the keystrokes see the new size.
        h.resize(120, 40);
        h.write(enc.encode("stty size; tty >/dev/null && echo has-tty; ps -o stat= -p $$; echo end-$((40+2))\n"));
        // Hang up once the shell has run the line: "end-42" is in its output, never in the echoed input.
        const poll = setInterval(() => {
          if (out().includes("end-42")) {
            clearInterval(poll);
            h.kill();
          }
        }, 20);
      });
      expect(r.out).toContain("40 120");
      expect(r.out).toContain("has-tty");
      expect(r.out).toMatch(/S\S*s/); // session leader
      expect(r.code).toBeNull();
    } finally {
      delete process.env.SPACE_PTY_HELPER;
    }
  });
});

const HAS = { helper: Boolean(cc), python: process.platform !== "win32" && Boolean(whichUsable("python3")) };

/** Numbered lines of 70 characters: what is missing or out of place shows. */
const lines = (bytes: number) => Array.from({ length: Math.ceil(bytes / 70) }, (_, i) => `${String(i).padStart(6, "0")} ${"abcdefgh ".repeat(7)}`.slice(0, 69));

for (const backend of ["helper", "python"] as const) {
  describe.skipIf(!HAS[backend])(`a long paste through ${backend === "helper" ? "space-pty" : "pty_helper.py"}`, () => {
    beforeAll(() => {
      process.env.SPACE_PTY_HELPER = helper;
    });
    afterAll(() => {
      delete process.env.SPACE_PTY_HELPER;
    });
    const enc = new TextEncoder();
    const seen = async (out: () => string, what: string) => {
      const end = Date.now() + 15_000;
      while (!out().includes(what)) {
        if (Date.now() > end) throw new Error(`no ${JSON.stringify(what)} in ${JSON.stringify(out().slice(-300))}`);
        await Bun.sleep(10);
      }
    };
    /** Runs `script`, then `steps` once it has printed "ready"; a run that hangs is ended, and is then a failure. */
    const session = async (script: string, steps: (h: ReturnType<typeof spawnPty>, out: () => string) => Promise<void> | void) => {
      let failed: unknown;
      let late = false;
      const r = await run(["/bin/sh", "-c", script], (h, out) => {
        const timer = setTimeout(() => {
          late = true;
          h.kill();
        }, 20_000);
        void seen(out, "ready")
          .then(() => steps(h, out))
          .catch((e: unknown) => {
            failed = e;
            h.kill();
          })
          .finally(() => timer.unref());
      }, backend);
      if (failed) throw failed;
      expect(late).toBe(false);
      return r;
    };
    const type = (h: ReturnType<typeof spawnPty>, text: string) => h.write(enc.encode(text));

    test("200 KB into a program that prints what it reads: all of it, in order", async () => {
      const text = lines(200_000);
      const r = await session("stty -echo; echo ready; exec cat", (h) => {
        type(h, `${text.join("\n")}\n`);
        type(h, "\x04"); // Ctrl-D after it, in its turn: the end of cat's input
      });
      expect(r.out.split("\r\n").slice(1, -1)).toEqual(text);
      expect(r.code).toBe(0);
    });

    test("the same with the terminal's own echo on: the program gets all of it", async () => {
      const text = `${lines(200_000).join("\n")}\n`;
      const got = await mkdtemp(join(tmpdir(), "space-paste-"));
      try {
        const r = await session(`echo ready; exec tee '${join(got, "in")}'`, (h) => {
          type(h, text);
          type(h, "\x04");
        });
        // The file, not the screen: macOS leaves some of its echo out while a terminal's output is full.
        expect((await Bun.file(join(got, "in")).text()) === text).toBe(true);
        // So of the echo only that there was some: tee's own output is the text with a "\r" a line.
        expect(r.out.length).toBeGreaterThan(text.length * 1.1);
        expect(r.code).toBe(0);
      } finally {
        await rm(got, { recursive: true, force: true });
      }
    });

    test("into a program that never reads: a resize and Ctrl-C arrive at once", async () => {
      const r = await session("trap 'stty size' WINCH; trap 'echo stopped; exit 7' INT; echo ready; while :; do sleep 0.1; done", async (h, out) => {
        type(h, `${lines(200_000).join("\n")}\n`);
        h.resize(120, 40);
        await seen(out, "40 120");
        type(h, "\x03");
      });
      expect(r.out).toContain("stopped");
      expect(r.code).toBe(7);
    });

    test("Ctrl-C drops the rest of the paste instead of handing it to the shell", async () => {
      const r = await session("echo ready; PS1='$ ' exec /bin/sh -i", async (h, out) => {
        type(h, "echo sle''eping; sleep 30\n");
        await seen(out, "sleeping");
        type(h, `${lines(200_000).map((l) => `: ${l}`).join("\n")}\necho la''st\n`);
        await Bun.sleep(200);
        type(h, "\x03");
        type(h, "\necho al''ive\n");
        await seen(out, "alive");
        type(h, "exit 0\n");
      });
      expect(r.out).not.toContain("last");
      expect(r.code).toBe(0);
    });

    test("a program in raw mode gets Ctrl-C as a byte, after the input before it", async () => {
      const r = await session("stty raw -echo; echo ready; sleep 0.5; head -c 100002 | tail -c 3 | od -An -tx1", (h) => {
        type(h, `${"y".repeat(100_000)}z`);
        type(h, "\x03");
      });
      expect(r.out.replace(/\s+/g, " ")).toContain(" 79 7a 03");
    });

    test("past 8 MB waiting, more is refused with a bell; Ctrl-C still works", async () => {
      const r = await session("trap 'echo stopped; exit 7' INT; stty -echo; echo ready; while :; do sleep 0.1; done", async (h, out) => {
        const part = `${lines(5_000_000).join("\n")}\n`;
        type(h, part);
        await Bun.sleep(200);
        expect(out()).not.toContain("\x07");
        type(h, part);
        await seen(out, "\x07");
        type(h, "\x03");
      });
      expect(r.code).toBe(7);
    });

    test("closing the terminal does not wait for input nobody takes", async () => {
      const started = Date.now();
      const r = await session("echo ready; exec sleep 30", async (h) => {
        type(h, `${lines(200_000).join("\n")}\n`);
        await Bun.sleep(100);
        h.kill();
      });
      expect(r.code).toBeNull();
      expect(Date.now() - started).toBeLessThan(2_000);
    });
  });
}

describe.each(["helper", "python"] as const)("a command under %s", (backend) => {
  test.skipIf(!HAS[backend])("does not inherit ignored signals: a reader that leaves ends the writer quietly", async () => {
    process.env.SPACE_PTY_HELPER = helper;
    try {
      // 141 = 128 + SIGPIPE: ended by the signal. With it ignored, `yes` lives on to print "Broken pipe" and end with 1.
      const r = await run(["/bin/bash", "-c", "yes | head -1; echo status-${PIPESTATUS[0]}"], undefined, backend);
      expect(r.out).toBe("y\r\nstatus-141\r\n");
    } finally {
      delete process.env.SPACE_PTY_HELPER;
    }
  });
});
