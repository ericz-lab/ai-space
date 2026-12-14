import type { RunResult } from "./systemd.ts";

/**
 * Test helper: a systemd in memory behind `Systemctl`'s injected runner. Units by `scope:name`, with
 * the states `systemctl show` reports; `failOn` makes a verb exit 1, `crashing` units loop through
 * auto-restart once started, as systemd does under `Restart=always`. Used by services.test.ts and the
 * supervisor's exhaustive check (supervisor.test.ts).
 */

export type FakeUnit = { active: string; enabled: string; sub?: string };

/** A user manager in memory: units by name, with the states `systemctl show` reports. */
export function fakeSystemd(init: Record<string, { active?: string; enabled?: string; scope?: "user" | "system" }> = {}) {
  const units = new Map<string, FakeUnit>(Object.entries(init).map(([k, v]) => [`${v.scope ?? "user"}:${k}`, { active: v.active ?? "inactive", enabled: v.enabled ?? "disabled" }]));
  /** Units whose command exits at once: started, they loop through auto-restart as systemd does. */
  const crashing = new Set<string>();
  const calls: string[] = [];
  const failOn = new Set<string>();
  const run = async (cmd: string[]): Promise<RunResult> => {
    const sudo = cmd[0] === "sudo";
    if (sudo) cmd = cmd.slice(2);
    const args = cmd.slice(1).filter((a) => a !== "--");
    const scope = args[0] === "--user" ? "user" : "system";
    const rest = scope === "user" ? args.slice(1) : args;
    const verb = rest[0]!;
    if (verb === "is-system-running") return { code: 0, stdout: "running\n", stderr: "" };
    if (verb === "show") {
      const name = rest.at(-1)!;
      const u = units.get(`${scope}:${name}`);
      const stdout = u
        ? `LoadState=loaded\nActiveState=${u.active}\nSubState=${u.sub ?? (u.active === "active" ? "running" : "dead")}\nUnitFileState=${u.enabled}\nNRestarts=0\nMainPID=${u.active === "active" ? 42 : 0}\nActiveEnterTimestamp=\n`
        : "LoadState=not-found\nActiveState=inactive\nSubState=dead\nUnitFileState=\nNRestarts=0\nMainPID=0\n";
      return { code: 0, stdout, stderr: "" };
    }
    calls.push((sudo ? "sudo " : "") + rest.join(" "));
    if (failOn.has(verb)) return { code: 1, stdout: "", stderr: `Job for ${rest.at(-1)} failed.` };
    const name = rest.at(-1)!;
    const u = units.get(`${scope}:${name}`) ?? { active: "inactive", enabled: "disabled" };
    // A start or stop ends the auto-restart loop of the run before it.
    if (["start", "restart", "stop"].includes(verb) || rest.includes("--now")) delete u.sub;
    if (verb === "enable") Object.assign(u, { enabled: "enabled", ...(rest.includes("--now") ? { active: "active" } : {}) });
    if (verb === "disable") Object.assign(u, { enabled: "disabled", ...(rest.includes("--now") ? { active: "inactive" } : {}) });
    if (verb === "start" || verb === "restart") u.active = "active";
    if (verb === "stop") u.active = "inactive";
    if (crashing.has(name) && u.active === "active") Object.assign(u, { active: "activating", sub: "auto-restart" });
    if (verb !== "daemon-reload" && verb !== "reset-failed") units.set(`${scope}:${name}`, u);
    return { code: 0, stdout: "", stderr: "" };
  };
  return { run, calls, units, failOn, crashing };
}
