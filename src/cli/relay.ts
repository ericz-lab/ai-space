import { join } from "node:path";
import { hostRelay } from "../space/remote/relay-host.ts";
import { parseRelay } from "../space/remote/protocol.ts";
import { need, noMore, parseArgs } from "./args.ts";
import { type Ctx, type Noun, UsageError } from "./types.ts";

function hostPort(raw: string, what: string): { host: string; port: number } {
  const m = /^([\d.]+):(\d{1,5})$/.exec(raw);
  if (!m || Number(m[2]) > 65_535) throw new UsageError(`${what} is an IPv4 address and a port, like 0.0.0.0:8443`);
  return { host: m[1]!, port: Number(m[2]) };
}

/** `space relay serve`: runs a relay on this machine until it is stopped (docs/remote.md#running-a-relay). It needs no workspace and no running ai-space. */
const serve = async (ctx: Ctx, argv: string[]) => {
  const { flags: f, positional } = parseArgs(argv, { address: { kind: "value" }, "name-server": { kind: "value" }, listen: { kind: "value" }, "public-port": { kind: "value" }, dns: { kind: "value" }, dir: { kind: "value" }, allow: { kind: "value" }, open: { kind: "bool" } });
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
    ...(f.allow ? { allowFile: f.allow } : {}), log: (l) => ctx.io.err(l),
  });
  await new Promise<void>((done) => { for (const s of ["SIGINT", "SIGTERM"] as const) process.once(s, () => done()); });
  host.close();
  return 0;
};

export const relayNoun: Noun = { name: "relay", summary: "run a relay, by which phones reach spaces that open no port", verbs: {
  serve: { usage: "DOMAIN --address IP --name-server NAME (--allow FILE | --open) [--listen IP:PORT] [--public-port N] [--dns IP:53] [--dir DIR]", summary: "run the relay and its name server here until stopped", example: "space relay serve relay.example.com --address 203.0.113.7 --name-server ns1.example.com --allow spaces.txt", run: serve },
} };
