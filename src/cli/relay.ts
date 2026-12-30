import { connect } from "node:net";
import { join } from "node:path";
import { decode } from "../space/decode.ts";
import { hostRelay, STATUS_SOCKET } from "../space/remote/relay-host.ts";
import { parseRelay } from "../space/remote/protocol.ts";
import { RELAY_LIMITS, type RelayLimits, relayStatus } from "../space/remote/relay.ts";
import { need, noMore, parseArgs } from "./args.ts";
import { ago, bytes, until } from "./output.ts";
import { type Ctx, EXIT, type Noun, UsageError } from "./types.ts";

function hostPort(raw: string, what: string): { host: string; port: number } {
  const m = /^([\d.]+):(\d{1,5})$/.exec(raw);
  if (!m || Number(m[2]) > 65_535) throw new UsageError(`${what} is an IPv4 address and a port, like 0.0.0.0:8443`);
  return { host: m[1]!, port: Number(m[2]) };
}

/** `--limit name=value`: one of RELAY_LIMITS that is a number, with `kb`, `mb`, `gb` or `tb` where it is an amount. */
export function limitsIn(given: string[]): Partial<RelayLimits> {
  const known = Object.entries(RELAY_LIMITS).filter(([, v]) => typeof v === "number").map(([k]) => k), out: Record<string, number> = {};
  for (const g of given) {
    const m = /^(\w+)=(\d+(?:\.\d+)?)(kb|mb|gb|tb)?$/i.exec(g);
    if (!m || !known.includes(m[1]!)) throw new UsageError(`--limit is NAME=NUMBER, like spaces=500 or bytesPerMonth=10gb; the names are ${known.join(", ")}`);
    const value = Math.round(Number(m[2]) * 1024 ** (["kb", "mb", "gb", "tb"].indexOf(m[3]?.toLowerCase() ?? "") + 1));
    if (value < 1) throw new UsageError(`--limit ${m[1]} is at least 1`);
    out[m[1]!] = value;
  }
  return out;
}

/** `space relay serve`: runs a relay on this machine until it is stopped (docs/remote.md#running-a-relay). It needs no workspace and no running ai-space. */
const serve = async (ctx: Ctx, argv: string[]) => {
  const { flags: f, positional } = parseArgs(argv, { address: { kind: "value" }, "name-server": { kind: "value" }, listen: { kind: "value" }, "public-port": { kind: "value" }, dns: { kind: "value" }, dir: { kind: "value" }, allow: { kind: "value" }, open: { kind: "bool" }, block: { kind: "value" }, limit: { kind: "list" } });
  const zone = parseRelay(need(positional, 0, "the relay's domain"))?.zone;
  noMore(positional, 1);
  if (!zone || positional[0]!.includes(":")) throw new UsageError("the relay's domain is a name like relay.example.com");
  if (!f.address || !/^\d{1,3}(\.\d{1,3}){3}$/.test(f.address)) throw new UsageError("--address is this server's public IPv4 address");
  if (!f["name-server"]) throw new UsageError("--name-server is the name the domain's NS record gives this server");
  if (!f.allow === !f.open) throw new UsageError("give --allow FILE (the spaces that may connect) or --open (every space)");
  const listen = hostPort(f.listen ?? "0.0.0.0:8443", "--listen");
  const publicPort = Number(f["public-port"] ?? listen.port);
  if (!Number.isInteger(publicPort) || publicPort < 1 || publicPort > 65_535) throw new UsageError("--public-port is a port");
  const host = await hostRelay({
    zone, address: f.address, nameServer: f["name-server"].toLowerCase().replace(/\.$/, ""), listen, publicPort,
    dns: hostPort(f.dns ?? "0.0.0.0:53", "--dns"), dir: f.dir ?? join(ctx.io.cwd, "relay-data"),
    ...(f.allow ? { allowFile: f.allow } : {}), ...(f.block ? { blockFile: f.block } : {}), limits: limitsIn(f.limit ?? []), log: (l) => ctx.io.err(l),
  });
  await new Promise<void>((done) => { for (const s of ["SIGINT", "SIGTERM"] as const) process.once(s, () => done()); });
  await host.close();
  return 0;
};

/** `space relay status`: how the relay on this machine stands, read from its own socket. It names no address. */
const status = async (ctx: Ctx, argv: string[]) => {
  const { flags: f, positional } = parseArgs(argv, { dir: { kind: "value" } });
  noMore(positional, 0);
  const path = join(f.dir ?? join(ctx.io.cwd, "relay-data"), STATUS_SOCKET);
  const answer = await new Promise<string>((done, fail) => {
    let text = "";
    const s = connect(path);
    s.on("data", (d) => { text += d.toString(); }); s.on("end", () => done(text)); s.on("error", fail);
  }).catch((e: NodeJS.ErrnoException) => { ctx.io.err(e.code === "EACCES" ? `${path} may be read by the relay's own user and root only` : `no relay answers at ${path}; --dir is the directory it was started with`); return undefined; });
  if (answer === undefined) return EXIT.failed;
  const s = decode(answer, relayStatus, path);
  if (ctx.flags.json) return ctx.print.data(s), 0;
  const turned = Object.entries(s.turnedAway).sort((a, b) => b[1] - a[1]).map(([why, n]) => `${why} ${n}`).join(", ");
  ctx.print.kv([
    ["relay", `${s.zone}, started ${ago(s.startedAt)}`],
    ["memory", `${bytes(s.memoryBytes)}, ${bytes(s.heldBytes)} of it waiting for slow readers`],
    ["spaces", `${s.spaces.connected} connected, ${s.spaces.places} of ${s.spaces.most} places taken, ${s.spaces.waiting} waiting`],
    ["certificates", `${s.certificates.free} free now, ${s.certificates.perWeek} a week`],
    ["connections", `${s.streams.now} of ${s.streams.most} visitors', ${s.connections.now} of ${s.connections.most} in all`],
    ["this month", `${bytes(s.month.bytes)} of ${bytes(s.month.most)}, begins again ${until(s.month.until)}`],
    ["turned away", turned || "nobody"],
  ]);
  ctx.print.line("");
  ctx.print.table(s.each.sort((a, b) => b.bytes - a.bytes), [
    { title: "space", get: (e) => e.label },
    { title: "here", get: (e) => (e.connected ? "yes" : ago(e.seen)) },
    { title: "open", get: (e) => e.streams, align: "right" },
    { title: "networks today", get: (e) => e.networksToday, align: "right" },
    { title: "this month", get: (e) => bytes(e.bytes), align: "right" },
    { title: "slowed", get: (e) => e.slow },
    { title: "certificate", get: (e) => e.certified },
    { title: "since", get: (e) => e.since.slice(0, 10) },
  ], "no space has a place yet");
  return 0;
};

export const relayNoun: Noun = { name: "relay", summary: "run a relay, by which phones reach spaces that open no port", verbs: {
  serve: { usage: "DOMAIN --address IP --name-server NAME (--allow FILE | --open) [--block FILE] [--limit NAME=N]... [--listen IP:PORT] [--public-port N] [--dns IP:53] [--dir DIR]", summary: "run the relay and its name server here until stopped", example: "space relay serve relay.example.com --address 203.0.113.7 --name-server ns1.example.com --allow spaces.txt", run: serve },
  status: { usage: "[--dir DIR]", summary: "how the relay on this machine stands: spaces, use, whom it turned away, memory", example: "space relay status --dir /var/lib/ai-space-relay", run: status },
} };
