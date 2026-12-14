import { ago, span, until } from "./output.ts";
import { ApiError, type Noun } from "./types.ts";
import { type TaskView, taskRef } from "./task-view.ts";

/**
 * `space status`: the machine at a glance, composed from seven routes the panel
 * already answers from its caches: health, services, tasks, backups, model
 * load, peers and uptime. There is no `/api/status`: this is the only reader.
 */

type Services = { services: { app: string; peer?: string; port: number; health: string; status: string; supervision?: { action: string; error?: string } }[]; peers: unknown[]; supervisor?: string };
type Backups = { enabled?: boolean; target: string | null; backups: { app: string; lastOkAt?: number; lastStatus?: string; lastError?: string; stale: boolean; nextRunAt?: number }[] };
type Model = { backend: string; runtimes: { name: string; kind: string; backend: string; default: boolean }[]; maxConcurrency: number; running: number; waiting: number };
type Uptime = { uptime: { startedAt: string; currentMs: number; totalMs: number; firstStartedAt: string; restarts: number } };
type Peers = { peers: { name: string; url: string; health: string; asOf?: string; stale: boolean; apps: number; error?: string }[] };

export const statusNoun: Noun = {
  name: "status",
  summary: "the machine at a glance: health, services, tasks, backups, model load, peers",
  defaultVerb: "show",
  verbs: {
    show: {
      usage: "",
      summary: "one screen",
      run: async (ctx) => {
        const c = await ctx.client();
        const health = await c.get<{ ok: boolean }>("/healthz");
        // A part that fails stays away from the screen, except a 401: without the operator token every
        // part fails, and an empty screen would read as an empty machine.
        const part = (e: unknown) => {
          if (e instanceof ApiError && e.status === 401) throw e;
          return undefined;
        };
        const [services, tasks, backups, model, peers, up] = await Promise.all([
          c.get<Services>("/api/services").catch(part),
          c.get<{ tasks: TaskView[] }>("/api/tasks").catch(part),
          c.get<Backups>("/api/backups").catch(part),
          c.get<Model>("/api/model/status").catch(part),
          c.get<Peers>("/api/peers").catch(part),
          // An older Space has no uptime route; the line then stays away.
          c.get<Uptime>("/api/space/uptime").catch(part),
        ]);
        const now = Date.now();
        const failing = (tasks?.tasks ?? []).filter((t) => t.enabled && !t.orphaned && t.state.lastStatus === "error");
        const overdue = (tasks?.tasks ?? []).filter((t) => t.enabled && t.state.nextRunAt && Date.parse(t.state.nextRunAt) < now - 5 * 60_000 && !t.state.runningAt);
        const running = (tasks?.tasks ?? []).filter((t) => t.state.runningAt);
        const down = (services?.services ?? []).filter((s) => s.health === "down");
        const staleBackups = (backups?.backups ?? []).filter((b) => b.stale);
        // Fresh means the last good snapshot is younger than the limit (48 h by default), so a failed
        // last run can still be fresh; say so, or "all fresh" reads as "all well".
        const failedBackups = (backups?.backups ?? []).filter((b) => !b.stale && b.lastStatus === "error");
        if (ctx.flags.json) {
          ctx.print.data({ ok: health.ok, url: c.url, services: services?.services ?? [], tasks: { total: tasks?.tasks.length ?? 0, failing, overdue, running }, backups: backups?.backups ?? [], model, peers: peers?.peers ?? [], uptime: up?.uptime });
          return 0;
        }
        const p = ctx.print;
        p.line(`ai-space at ${c.url}: ${health.ok ? "ok" : "not ok"}`);
        p.line("");
        const svc = services?.services ?? [];
        p.line(`services  ${svc.length} · ${svc.filter((s) => s.health === "ok").length} up${down.length ? ` · ${down.length} DOWN: ${down.map((s) => (s.peer ? `${s.peer}/${s.app}` : s.app)).join(", ")}` : ""}`);
        if (services?.supervisor) {
          const bad = svc.filter((s) => !s.peer && (s.supervision?.action === "failed" || s.supervision?.action === "conflict"));
          p.line(`supervisor ${services.supervisor}${bad.length ? ` · ${bad.length} UNIT PROBLEM(S): ${bad.map((s) => `${s.app} (${s.supervision!.action})`).join(", ")}` : ""}`);
        }
        const all = tasks?.tasks ?? [];
        p.line(`tasks     ${all.length} · ${all.filter((t) => t.enabled).length} enabled${running.length ? ` · ${running.length} running` : ""}${failing.length ? ` · ${failing.length} FAILING: ${failing.map(taskRef).join(", ")}` : ""}${overdue.length ? ` · ${overdue.length} overdue: ${overdue.map(taskRef).join(", ")}` : ""}`);
        if (backups) {
          const b = backups.backups;
          p.line(`backups   ${backups.target ? `${b.length} apps → ${backups.target}` : backups.enabled === false ? "off (SPACE_BACKUP_URL is not set)" : "no target (SPACE_BACKUP_URL)"}${staleBackups.length ? ` · ${staleBackups.length} STALE: ${staleBackups.map((x) => x.app).join(", ")}` : b.length ? " · all fresh" : ""}${failedBackups.length ? ` · last run FAILED for ${failedBackups.length}: ${failedBackups.map((x) => x.app).join(", ")}` : ""}`);
        }
        if (model) p.line(`model     ${model.runtimes.map((r) => `${r.name}${r.default ? "*" : ""}`).join(", ")} · ${model.running} running, ${model.waiting} waiting (cap ${model.maxConcurrency})`);
        if (up?.uptime) p.line(`uptime    ${span(up.uptime.currentMs)} this run · ${span(up.uptime.totalMs)} in all since ${up.uptime.firstStartedAt.slice(0, 10)} · ${up.uptime.restarts} restart${up.uptime.restarts === 1 ? "" : "s"}`);
        if (peers?.peers.length) p.line(`peers     ${peers.peers.map((x) => `${x.name} ${x.health}${x.asOf ? ` (${ago(x.asOf, now)})` : ""}`).join(" · ")}`);
        if (failing.length) {
          p.line("");
          p.table(failing, [
            { title: "failing task", get: taskRef },
            { title: "last run", get: (t) => ago(t.state.lastRunAt, now) },
            { title: "next", get: (t) => until(t.state.nextRunAt, now) },
            { title: "error", get: (t) => (t.state.lastError ?? "").slice(0, 80) },
          ]);
        }
        return 0;
      },
    },
  },
};
