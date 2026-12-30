import { afterAll, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTemp, WINDOWS } from "../src/space/testing.ts";

/**
 * deploy/install.sh's health check, which decides whether an upgrade is kept or rolled back: it asks
 * the address the Server is bound to. The script runs in a directory of its own with a stand-in for
 * Bun, which is what would write and start the service: nothing is installed.
 */

let root = "";
afterAll(async () => { if (root) await removeTemp(root); });

async function install(hostname: string, spaceHost: string): Promise<{ code: number; out: string }> {
  root ||= await mkdtemp(join(tmpdir(), "space-install-sh-"));
  const dir = await mkdtemp(join(root, "run-"));
  const server = Bun.serve({ hostname, port: 0, fetch: (req) => new Response(new URL(req.url).pathname === "/healthz" ? "ok" : "", { status: new URL(req.url).pathname === "/healthz" ? 200 : 404 }) });
  try {
    await cp(join(import.meta.dir, "install.sh"), join(dir, "deploy", "install.sh"));
    await Bun.write(join(dir, "RELEASE.json"), "{}");
    await mkdir(join(dir, "home"));
    await Bun.write(join(dir, "ws", ".env"), `SPACE_HOST=${spaceHost}\nSPACE_PORT=${server.port} # moved\nSPACE_API_TOKEN=\n`);
    await Bun.write(join(dir, "bun"), `#!/bin/sh\n[ "$2 $3" = "service workspace" ] && echo "$SPACE_HOME"\nexit 0\n`);
    await Bun.$`chmod +x ${join(dir, "bun")}`.quiet();
    const p = Bun.spawn(["bash", join(dir, "deploy", "install.sh")], { cwd: dir, env: { PATH: process.env.PATH, HOME: join(dir, "home"), SPACE_HOME: join(dir, "ws"), BUN: join(dir, "bun") }, stdout: "pipe", stderr: "ignore" });
    // Found, it says so after one wait of 2 s; not found, it goes on for 20 s and the run has failed.
    const timer = setTimeout(() => p.kill(), 8_000);
    const out = await new Response(p.stdout).text();
    clearTimeout(timer);
    return { code: await p.exited, out: out.replaceAll(`:${server.port}`, ":PORT") };
  } finally {
    server.stop(true);
  }
}

test.skipIf(WINDOWS)("the Server is asked where it listens: its one address, or loopback for all of them", async () => {
  // ::1 stands for a LAN address: a Server bound to it does not answer on 127.0.0.1.
  const [one, every] = await Promise.all([install("::1", "::1"), install("0.0.0.0", '"0.0.0.0"')]);
  expect(one.out).toContain("installed, answering on [::1]:PORT");
  expect(one.out).toContain("next: open http://[::1]:PORT/");
  expect(every.out).toContain("installed, answering on 127.0.0.1:PORT");
  expect([one.code, every.code]).toEqual([0, 0]);
}, 20_000);
