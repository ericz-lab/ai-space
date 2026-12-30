/**
 * Adding a Space by the link of its Settings › Connect a device (docs/electron-desktop.md#a-paired-space):
 * the session (src/main/pairing.ts) with its requests, and what is done once the computer clicked
 * Allow. The requests run in a session of their own, in memory only, and what they bring is put into
 * the one Space's session; the window is shown the host, the number and the state (`features.pairing`).
 */
import { session } from "electron";
import { type Credential, type PairingLink, readCredential, readPairingLink } from "../../core/pairing.ts";
import { hostOf, origin } from "../../core/url.ts";
import { isString } from "../../shared/ipc.ts";
import type { PairingView } from "../../shared/pairing.ts";
import { userAgent } from "../../shared/user-agent.ts";
import { newConnectionId } from "../connections.ts";
import type { Ctx, Feature } from "../ctx.ts";
import { Pairing, type PairingAsk } from "../pairing.ts";
import type { ProxyFetch } from "../proxy.ts";
import { sessionFetch, writeFetch } from "../session-fetch.ts";
import { SpaceClient } from "../space-client.ts";
import { partitionOf } from "../spaces.ts";
import { SteadyFetch } from "../steady-fetch.ts";

/** Each request over a connection of its own: one kept from a try that got no answer is dead. */
function requests(ctx: Ctx, space: string): PairingAsk {
  // In memory: no `persist:`.
  const ses = session.fromPartition("pairing");
  ses.setUserAgent(userAgent(ses.getUserAgent(), ctx.version, ctx.platform));
  const send = sessionFetch(ses);
  const at = origin(space) ?? "";
  return async (path, body, endMs) => {
    try {
      const r = await send(`${at}${path}`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", Origin: at }, body: JSON.stringify(body), signal: AbortSignal.timeout(endMs) });
      return { status: r.status, body: await r.text(), credential: readCredential(r.headers.getSetCookie(), Date.now()) };
    } finally {
      await ses.closeAllConnections();
      await ses.clearStorageData({ storages: ["cookies"] });
    }
  };
}

/** What the Space calls itself, asked with the credential it just gave. */
async function nameOf(id: string, space: string): Promise<string> {
  const ses = session.fromPartition(partitionOf(id));
  const own: ProxyFetch = new SteadyFetch({ fetch: sessionFetch(ses), write: writeFetch(ses), on: () => true, renew: () => ses.closeAllConnections() }).fetch;
  const said = await new SpaceClient(space, own).get("/api/space").catch(() => null);
  return typeof said === "object" && said !== null && "name" in said && typeof said.name === "string" ? said.name.trim().slice(0, 200) : "";
}

export const pairingFeature: Feature = {
  name: "pairing",
  register(ctx) {
    let now: Pairing | null = null;
    const publish = (p: Pairing) => {
      if (now === p) ctx.state.feature("pairing", { host: p.host, state: p.state, retrying: p.retrying } satisfies PairingView);
    };

    /**
     * The credential into the session of the Space it is for, then the Space saved and shown. The one
     * saved at this address stays the one it is (its place, its name, whether it is the default);
     * else the one being edited moves here; else it is a new one.
     */
    const letIn = async (link: PairingLink, as: { name?: string; id?: string }, c: Credential): Promise<boolean> => {
      const same = ctx.connections.at(link.space);
      const edited = !same && as.id ? ctx.connections.get(as.id) : undefined;
      const id = same?.id ?? edited?.id ?? newConnectionId();
      const typed = as.name?.trim() ?? "";
      if (edited) {
        await ctx.connections.update(id, typed || edited.name, link.space);
        await ctx.spaces.empty(id);
      }
      if (!(await ctx.spaces.keepCredential(id, link.space, c))) return false;
      const name = typed || (same || edited ? "" : await nameOf(id, link.space));
      await ctx.connections.add(name, link.space, { id, paired: true, makeDefault: ctx.connections.all().length === 0 });
      ctx.spaces.select(id);
      // A look under way may have asked without it.
      void ctx.spaces.get(id)?.monitor.fresh();
      ctx.log(`pairing: connected to ${hostOf(link.space)}`);
      return true;
    };

    ctx.ipc.handle("pairing.start", (_e, text, as) => {
      if (!isString(text) || !as || !isString(as.name ?? "", 200) || !isString(as.id ?? "", 64)) return { ok: false, error: "pair.other" };
      const read = readPairingLink(text);
      if ("refusal" in read) return { ok: false, error: `pair.${read.refusal}` };
      now?.stop();
      const p: Pairing = new Pairing({ link: read.link, ask: requests(ctx, read.link.space), keep: (c) => letIn(read.link, { ...(as.name ? { name: as.name } : {}), ...(as.id ? { id: as.id } : {}) }, c), onChange: () => publish(p) });
      now = p;
      void p.start();
      return { ok: true, data: true };
    });
    ctx.ipc.handle("pairing.again", () => void now?.start());
    ctx.ipc.handle("pairing.stop", () => {
      now?.stop();
      now = null;
      ctx.state.feature("pairing", null);
    });
    ctx.network.onBack(() => now?.wake());
  },
};
