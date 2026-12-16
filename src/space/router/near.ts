/**
 * The same-network hint of the direct origin (docs/router.md#the-near-hint). A hub sees the network address of a browser
 * that shows its panel and of each Space whose connection dials it; when both are the same (one home, one office behind one
 * public address), the browser may well run on that Space's machine, and the panel probes its direct origin without the
 * person's opt-in. A hint only: the probe still decides, and the addresses are never stored or shown.
 */

type PeerAddress = { requestIP?: (req: Request) => { address: string } | null } | undefined;

/** The address a proxy in front names: `CF-Connecting-IP`, else the first `X-Forwarded-For`; empty without either. */
export function forwardedAddress(req: Request): string {
  return req.headers.get("cf-connecting-ip") ?? req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "";
}

/** The client's network address as this Space sees it: the one a proxy in front names, else the socket's peer; empty when unknown. */
export function clientAddress(req: Request, server: unknown): string {
  return forwardedAddress(req).trim() || ((server as PeerAddress)?.requestIP?.(req)?.address ?? "");
}

const V4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function v4(s: string): number[] | undefined {
  const m = V4.exec(s);
  if (!m) return undefined;
  const parts = m.slice(1).map(Number);
  return parts.every((p) => p <= 255) ? parts : undefined;
}

/** Eight 16-bit groups, or undefined; an embedded IPv4 tail counts as the last two. */
function v6(s: string): number[] | undefined {
  if (!s.includes(":")) return undefined;
  let tail: number[] = [];
  const dot = s.lastIndexOf(":");
  if (s.slice(dot + 1).includes(".")) {
    const four = v4(s.slice(dot + 1));
    if (!four) return undefined;
    tail = [(four[0]! << 8) | four[1]!, (four[2]! << 8) | four[3]!];
    s = `${s.slice(0, dot + 1)}0:0`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return undefined;
  const groups = (h: string) => (h ? h.split(":") : []);
  const head = groups(halves[0]!), rest = halves.length === 2 ? groups(halves[1]!) : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < (halves.length === 2 ? 1 : 0)) return undefined;
  const all = [...head, ...Array<string>(fill).fill("0"), ...rest];
  if (all.length !== 8 || !all.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return undefined;
  const out = all.map((g) => parseInt(g, 16));
  if (tail.length) out.splice(6, 2, ...tail);
  return out;
}

/** An address as `{ v4 }` or `{ v6 }`, an IPv4-mapped IPv6 one as IPv4; brackets and a zone dropped. Undefined when unparsable. */
function parse(raw: string): { v4: number[] } | { v6: number[] } | undefined {
  const s = raw.trim().replace(/^\[(.*)\]$/, "$1").replace(/%.*$/, "");
  const four = v4(s);
  if (four) return { v4: four };
  const six = v6(s);
  if (!six) return undefined;
  if (six.slice(0, 5).every((g) => g === 0) && six[5] === 0xffff) return { v4: [six[6]! >> 8, six[6]! & 255, six[7]! >> 8, six[7]! & 255] };
  return { v6: six };
}

/** Loopback or unspecified: what every client looks like behind a proxy that names none, never a network of its own. */
function local(a: { v4: number[] } | { v6: number[] }): boolean {
  if ("v4" in a) return a.v4[0] === 127 || a.v4.every((p) => p === 0);
  return a.v6.slice(0, 7).every((g) => g === 0) && (a.v6[7] === 0 || a.v6[7] === 1);
}

/**
 * True when `a` and `b` look like one network: two IPv4 addresses that are equal (one NAT), or two IPv6 addresses in the same
 * /64. An IPv4-mapped IPv6 address counts as IPv4. Different families, an empty or unparsable address, and loopback or
 * unspecified ones are false.
 */
export function sameNetwork(a: string, b: string): boolean {
  const x = parse(a), y = parse(b);
  if (!x || !y || local(x) || local(y)) return false;
  if ("v4" in x && "v4" in y) return x.v4.every((p, i) => p === y.v4[i]);
  if ("v6" in x && "v6" in y) return x.v6.slice(0, 4).every((g, i) => g === y.v6[i]);
  return false;
}

export type NearOptions = {
  /** `SPACE_DIRECT_AUTO` is not `off`. */
  on: boolean;
  /** A person's client (auth/caller.ts `personsClient`): a browser session or a device credential. */
  client: (req: Request) => boolean;
  /** The ids of the Spaces whose live incoming connection came from the same network as `address` (packages/links.ts `near`). */
  spaces: (address: string) => string[];
};

type Handler = (req: Request, server: unknown) => Response;

/**
 * `GET /api/direct/near` → `{ spaces }`: the Spaces that dial this one from the caller's network, for the panel to probe without
 * the opt-in. Empty for anyone but a person's client (an app's token, the operator token, a hub's or a peer's), with
 * `SPACE_DIRECT_AUTO=off`, or when the address is unknown.
 */
export function createNearRoutes(opts: NearOptions): Record<string, { GET: Handler }> {
  return {
    "/api/direct/near": {
      GET: (req, server) => {
        const address = opts.on && opts.client(req) ? clientAddress(req, server) : "";
        return Response.json({ spaces: address ? opts.spaces(address) : [] }, { headers: { "cache-control": "no-store" } });
      },
    },
  };
}
