import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SPACE_ROOT } from "./paths.ts";
import { bypassLoopback } from "./proxy-env.ts";
import { gatewayClaudeEnv } from "./runtimes/gateway-env.ts";
import { serviceEnv } from "./services/unit.ts";
import { loadWorkspaceEnv } from "./workspace.ts";

const LOOP = "127.0.0.1,localhost,::1";
const stops: (() => void)[] = [];
afterEach(() => { for (const f of stops.splice(0)) f(); });

/** A proxy that answers 502 and keeps what it was asked for, and a Space API behind no proxy. */
function network() {
  const proxied: string[] = [];
  const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => (proxied.push(r.url), new Response("proxy", { status: 502 })) });
  const space = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ apps: [] }) });
  stops.push(() => void proxy.stop(true), () => void space.stop(true));
  return { proxied, proxy: `http://127.0.0.1:${proxy.port}`, space: `http://127.0.0.1:${space.port}` };
}

describe("bypassLoopback", () => {
  test("without a proxy nothing changes", () => {
    expect(bypassLoopback({ PATH: "/bin" })).toEqual({ PATH: "/bin" });
    expect(bypassLoopback({ HTTP_PROXY: " " })).toEqual({ HTTP_PROXY: " " });
  });

  test("with one, loopback is added in both spellings and the person's entries stay", () => {
    expect(bypassLoopback<Record<string, string>>({ https_proxy: "http://p" })).toEqual({ https_proxy: "http://p", NO_PROXY: LOOP, no_proxy: LOOP });
    const corp = `corp.example,${LOOP}`;
    expect(bypassLoopback({ HTTP_PROXY: "http://p", NO_PROXY: "corp.example" })).toMatchObject({ NO_PROXY: corp, no_proxy: corp });
    expect(bypassLoopback({ HTTP_PROXY: "http://p", NO_PROXY: "a, localhost", no_proxy: "b" })).toMatchObject({ NO_PROXY: "a,localhost,127.0.0.1,::1", no_proxy: `b,${LOOP}` });
    expect(bypassLoopback({ HTTP_PROXY: "http://p", NO_PROXY: "*" })).toMatchObject({ NO_PROXY: "*", no_proxy: "*" });
    const env = bypassLoopback({ HTTP_PROXY: "http://p", NO_PROXY: "corp.example" });
    expect(bypassLoopback({ ...env })).toEqual(env);
  });

  test("the workspace .env still gives its list after the command added loopback, and may name the proxy itself", async () => {
    const envFile = join(await mkdtemp(join(tmpdir(), "space-proxy-")), ".env");
    await writeFile(envFile, "NO_PROXY=corp.example\n");
    const early: Record<string, string | undefined> = bypassLoopback({ HTTP_PROXY: "http://p" });
    await loadWorkspaceEnv({ envFile } as never, early);
    expect(early).toMatchObject({ NO_PROXY: `corp.example,${LOOP}`, no_proxy: `corp.example,${LOOP}` });
    await writeFile(envFile, "HTTPS_PROXY=http://p\n");
    const late: Record<string, string | undefined> = {};
    await loadWorkspaceEnv({ envFile } as never, late);
    expect(late).toMatchObject({ NO_PROXY: LOOP, no_proxy: LOOP });
  });

  test("an app whose own .env names a proxy gets it too", () => {
    const appEnv = { HTTP_PROXY: "http://p" };
    expect(serviceEnv({ app: "a", dir: "/a", port: 1, appEnv, spaceEnv: {}, serviceEnv: {} }).NO_PROXY).toBe(LOOP);
    expect(gatewayClaudeEnv("http://127.0.0.1:1", "t", undefined, appEnv).NO_PROXY).toBe(LOOP);
  });
});

test("the space command reaches this machine without the proxy the environment names", async () => {
  const net = network();
  const env = { PATH: process.env.PATH, HOME: await mkdtemp(join(tmpdir(), "space-proxy-")), SPACE_API_URL: net.space, HTTP_PROXY: net.proxy, HTTPS_PROXY: net.proxy, NO_PROXY: "corp.example" };
  const proc = Bun.spawn([process.execPath, join(SPACE_ROOT, "src/index.ts"), "app", "ls"], { cwd: env.HOME, env, stdout: "ignore", stderr: "ignore" });
  expect({ code: await proc.exited, proxied: net.proxied }).toEqual({ code: 0, proxied: [] });
}, 30_000);
