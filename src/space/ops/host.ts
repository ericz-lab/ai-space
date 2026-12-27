import { readFile, statfs } from "node:fs/promises";
import { cpus, freemem, loadavg, totalmem } from "node:os";
import type { HostResources } from "./types.ts";

/**
 * This machine's CPU, load, memory and data disk (docs/ops.md#this-machine). The CPU share covers the
 * time between two readings, so the first reading has none. Memory leaves out what the system can take
 * back: `MemAvailable` on Linux, the kernel's own level on macOS; elsewhere only an estimate exists.
 */

/** CPU time so far: idle and total, in any one unit. */
export type CpuTicks = { idle: number; total: number };

/** The `cpu` line of /proc/stat: user nice system idle iowait irq softirq steal [guest guest_nice]. */
export function parseProcStat(text: string): CpuTicks | undefined {
  const n = text.match(/^cpu\s+(.+)$/m)?.[1]?.trim().split(/\s+/).map(Number);
  if (!n || n.length < 4 || n.some((x) => !Number.isFinite(x) || x < 0)) return undefined;
  // Guest time is already counted in user and nice.
  const total = n.slice(0, 8).reduce((a, b) => a + b, 0);
  return total > 0 ? { idle: n[3]! + (n[4] ?? 0), total } : undefined;
}

/** Busy share between two readings, one decimal; undefined when no time passed or the counters went back. */
export function cpuPercent(prev: CpuTicks, next: CpuTicks): number | undefined {
  const total = next.total - prev.total, idle = next.idle - prev.idle;
  return total <= 0 || idle < 0 || idle > total ? undefined : tenth((1 - idle / total) * 100);
}

/** /proc/meminfo: total, and what can be used without swapping. */
export function parseMeminfo(text: string): { total: number; available: number } | undefined {
  const bytes = (key: string) => {
    const kb = text.match(new RegExp(`^${key}:\\s+(\\d+) kB$`, "m"))?.[1];
    return kb === undefined ? undefined : Number(kb) * 1024;
  };
  const total = bytes("MemTotal"), available = bytes("MemAvailable");
  return total && available !== undefined && available <= total ? { total, available } : undefined;
}

/** `sysctl -n kern.memorystatus_level`: the share of memory (0-100) macOS counts as available. */
export function parseMemoryLevel(text: string): number | undefined {
  const t = text.trim();
  return /^\d{1,3}$/.test(t) && Number(t) <= 100 ? Number(t) : undefined;
}

const tenth = (n: number) => Math.round(n * 10) / 10;
const hundredth = (n: number) => Math.round(n * 100) / 100;

async function readTicks(): Promise<CpuTicks> {
  if (process.platform === "linux") {
    const t = parseProcStat(await readFile("/proc/stat", "utf8").catch(() => ""));
    if (t) return t;
  }
  let idle = 0, total = 0;
  for (const { times: t } of cpus()) {
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

async function readMemory(): Promise<{ total: number; available: number; estimate?: true }> {
  if (process.platform === "linux") {
    const m = parseMeminfo(await readFile("/proc/meminfo", "utf8").catch(() => ""));
    if (m) return m;
  }
  if (process.platform === "darwin") {
    try {
      const p = Bun.spawn(["/usr/sbin/sysctl", "-n", "kern.memorystatus_level"], { stdout: "pipe", stderr: "ignore", timeout: 1000 });
      const [text, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
      const level = code === 0 ? parseMemoryLevel(text) : undefined;
      if (level !== undefined) return { total: totalmem(), available: Math.round((totalmem() * level) / 100) };
    } catch {
      // The estimate below.
    }
  }
  return { total: totalmem(), available: freemem(), estimate: true };
}

/** Reads this machine; `dir` is on the disk that holds the workspace's data. */
export class HostReader {
  private ticks: CpuTicks | undefined;

  constructor(private readonly dir: string) {}

  async read(now = Date.now()): Promise<HostResources> {
    const [ticks, memory, disk] = await Promise.all([readTicks(), readMemory(), statfs(this.dir).catch(() => undefined)]);
    const percent = this.ticks && cpuPercent(this.ticks, ticks);
    this.ticks = ticks;
    const [one = 0, five = 0, fifteen = 0] = loadavg();
    return {
      sampledAt: new Date(now).toISOString(),
      ...(percent !== undefined ? { cpu: { percent, cores: cpus().length || 1 } } : {}),
      // Windows has no load average and answers zeros.
      ...(process.platform !== "win32" ? { load: { one: hundredth(one), five: hundredth(five), fifteen: hundredth(fifteen) } } : {}),
      ...(memory.total > 0 ? { memory: { usedBytes: memory.total - memory.available, totalBytes: memory.total, percent: tenth((1 - memory.available / memory.total) * 100), ...(memory.estimate ? { estimate: true } : {}) } } : {}),
      // Free is what this account may still write, not the blocks kept for root.
      ...(disk && disk.blocks > 0 ? { disk: { usedBytes: (disk.blocks - disk.bavail) * disk.bsize, totalBytes: disk.blocks * disk.bsize, percent: tenth((1 - disk.bavail / disk.blocks) * 100) } } : {}),
    };
  }
}
