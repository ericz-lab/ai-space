import { expect, test } from "bun:test";
import { RemoteCatalogue } from "./catalogue.ts";
import { spaceId } from "./contract.ts";
import { originLabel } from "./gateway.ts";
import type { PackageLinks } from "./links.ts";

type Conn = { id: string; remoteSpaceId: string; enabled: boolean };

function fake(conns: Conn[], answer: (id: string, meta: { operation: string; app?: string }) => Response) {
  const listeners = new Set<(id: string, change: { kind: string }) => void>();
  const links = {
    connections: {
      list: () => conns,
      get: (id: string) => conns.find((c) => c.id === id),
      onChange: (fn: (id: string, change: { kind: string }) => void) => { listeners.add(fn); return () => listeners.delete(fn); },
      setRemoteName: () => {},
      remotePeer: () => null,
      setRemotePeer: () => {},
    },
    request: async (id: string, meta: { operation: string; app?: string }) => answer(id, meta),
  } as unknown as PackageLinks;
  return { links, changed: () => { for (const fn of listeners) fn("c1", { kind: "reset" }); } };
}

const SPACE = "0d8ce940-9bc8-4082-bab2-0ccb7e5dbd87";

test("lists a connected Space's shared apps as tiles named after that Space", async () => {
  const { links } = fake([{ id: "c1", remoteSpaceId: SPACE, enabled: true }], () => Response.json({
    spaceId: SPACE, name: "david",
    apps: [{ app: "voice-chat", title: "Voice chat", version: "0.1.0", page: true }, { app: "nightly", title: "Nightly", version: "1.0.0", page: false }, { app: "../bad", title: "x", version: "1" }],
  }));
  const catalogue = new RemoteCatalogue(links, { refreshMs: 3_600_000 });
  try {
    await catalogue.refresh();
    const views = catalogue.views(new Set(["david/nightly"]));
    expect(views.map((v) => v.id)).toEqual(["david/voice-chat", "david/nightly"]);
    expect(views[0]).toMatchObject({ name: "voice-chat", peer: "david", connection: "c1", stale: false, title: "Voice chat", url: "/_space/connections/c1/apps/voice-chat?lang={lang}&accent={accent}", hidden: false });
    expect(views[1]!.url).toBeUndefined();
    expect(views[1]!.hidden).toBe(true);
  } finally { catalogue.close(); }
});

test("a shared app keeps its translated title; a malformed translation is left out, not the app", async () => {
  const { links } = fake([{ id: "c1", remoteSpaceId: SPACE, enabled: true }], () => Response.json({
    spaceId: SPACE, name: "mac",
    apps: [
      { app: "cockpit", title: "Content Cockpit", version: "0.1.0", i18n: { zh: { title: "内容驾驶舱", description: "运营账号", agents: {} }, "../x": { title: "bad" }, fr: { title: 5 } } },
      { app: "plain", title: "Plain", version: "0.1.0", i18n: ["zh"] },
    ],
  }));
  const catalogue = new RemoteCatalogue(links, { refreshMs: 3_600_000 });
  try {
    await catalogue.refresh();
    const [cockpit, plain] = catalogue.views(new Set());
    expect(cockpit!.i18n).toEqual({ zh: { title: "内容驾驶舱", description: "运营账号" } });
    expect(plain!.title).toBe("Plain");
    expect(plain!.i18n).toBeUndefined();
  } finally { catalogue.close(); }
});

test("a Space's mesh origin gives each of its shared pages a site to probe there; an older Space or a bad value gives none", async () => {
  let mesh: unknown = "https://box.mesh.example.com:8443";
  const { links } = fake([{ id: "c1", remoteSpaceId: SPACE, enabled: true }], () => Response.json({
    spaceId: SPACE, name: "david", ...(mesh === undefined ? {} : { meshOrigin: mesh }),
    apps: [{ app: "voice-chat", title: "Voice chat", version: "0.1.0", page: true }, { app: "nightly", title: "Nightly", version: "1.0.0", page: false }],
  }));
  const catalogue = new RemoteCatalogue(links, { refreshMs: 3_600_000 });
  try {
    await catalogue.refresh();
    const [page, api] = catalogue.views(new Set());
    expect(page!.mesh).toEqual({ url: `https://${originLabel(spaceId(SPACE, "s"), "voice-chat")}.box.mesh.example.com:8443`, space: SPACE });
    expect(api!.mesh).toBeUndefined();
    for (const bad of [undefined, "http://box.mesh.example.com:8443", "https://box.mesh.example.com/x", "https://u:p@box.mesh.example.com", "not a url", 42]) {
      mesh = bad;
      await catalogue.refresh();
      expect(catalogue.views(new Set())[0]!.mesh).toBeUndefined();
    }
  } finally { catalogue.close(); }
});

test("a Space's direct origin gives each of its shared pages a direct site to probe; an older Space or a bad value gives none", async () => {
  let direct: unknown = "https://lan.example.com:8443";
  const { links } = fake([{ id: "c1", remoteSpaceId: SPACE, enabled: true }], () => Response.json({
    spaceId: SPACE, name: "david", ...(direct === undefined ? {} : { directOrigin: direct }),
    apps: [{ app: "voice-chat", title: "Voice chat", version: "0.1.0", page: true }, { app: "nightly", title: "Nightly", version: "1.0.0", page: false }],
  }));
  const catalogue = new RemoteCatalogue(links, { refreshMs: 3_600_000 });
  try {
    await catalogue.refresh();
    const [page, api] = catalogue.views(new Set());
    expect(page!.direct).toEqual({ url: `https://${originLabel(spaceId(SPACE, "s"), "voice-chat")}.lan.example.com:8443`, space: SPACE });
    expect(page!.mesh).toBeUndefined();
    expect(api!.direct).toBeUndefined();
    for (const bad of [undefined, "http://lan.example.com:8443", "https://lan.example.com/x", "https://u:p@lan.example.com", "not a url", 42]) {
      direct = bad;
      await catalogue.refresh();
      expect(catalogue.views(new Set())[0]!.direct).toBeUndefined();
    }
  } finally { catalogue.close(); }
});

test("keeps the last known apps as stale while the Space does not answer and drops them with the connection", async () => {
  const conns: Conn[] = [{ id: "c1", remoteSpaceId: SPACE, enabled: true }];
  let up = true;
  const { links, changed } = fake(conns, () => {
    if (!up) throw new Error("connection unavailable");
    return Response.json({ spaceId: SPACE, apps: [{ app: "voice-chat", title: "Voice chat", version: "0.1.0" }] });
  });
  const catalogue = new RemoteCatalogue(links, { refreshMs: 3_600_000 });
  try {
    await catalogue.refresh();
    // No name in the answer: the tile is labelled with the start of the Space's UUID.
    expect(catalogue.views(new Set()).map((v) => [v.id, v.stale])).toEqual([["0d8ce940/voice-chat", false]]);
    up = false;
    await catalogue.refresh();
    expect(catalogue.views(new Set()).map((v) => [v.id, v.stale])).toEqual([["0d8ce940/voice-chat", true]]);
    conns[0]!.enabled = false;
    changed();
    expect(catalogue.views(new Set())).toEqual([]);
  } finally { catalogue.close(); }
});

test("ignores a catalogue answered by another Space than the connection names", async () => {
  const { links } = fake([{ id: "c1", remoteSpaceId: SPACE, enabled: true }], () => Response.json({ spaceId: "c551f57b-96e5-4abe-a6c4-11f5f478011b", name: "other", apps: [{ app: "voice-chat", title: "Voice chat", version: "0.1.0" }] }));
  const catalogue = new RemoteCatalogue(links, { refreshMs: 3_600_000 });
  try {
    await catalogue.refresh();
    expect(catalogue.views(new Set())).toEqual([]);
  } finally { catalogue.close(); }
});

test("fetches a shared app's icon once per version and falls back when the answer is not an image", async () => {
  let version = "0.1.0", asked = 0;
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';
  const { links } = fake([{ id: "c1", remoteSpaceId: SPACE, enabled: true }], (_id, meta) => {
    if (meta.operation === "catalogue") return Response.json({ spaceId: SPACE, name: "david", apps: [
      { app: "voice-chat", title: "Voice chat", version, iconFile: true }, { app: "page", title: "Page", version: "1", iconFile: true }, { app: "emoji", title: "Emoji", version: "1", icon: "🎙" },
    ] });
    asked++;
    return meta.app === "voice-chat" ? new Response(svg, { headers: { "content-type": "image/svg+xml" } }) : new Response("<html>", { headers: { "content-type": "text/html" } });
  });
  const catalogue = new RemoteCatalogue(links, { refreshMs: 3_600_000 });
  try {
    await catalogue.refresh();
    const icons = () => Object.fromEntries(catalogue.views(new Set()).map((v) => [v.name, v.icon]));
    expect(icons()).toEqual({ "voice-chat": "/api/panel/shared-apps/c1/voice-chat/icon?v=0.1.0", page: "", emoji: "🎙" });
    expect(new TextDecoder().decode(catalogue.icon("c1", "voice-chat")!.bytes)).toBe(svg);
    expect(catalogue.icon("c1", "page")).toBeUndefined();
    await catalogue.refresh();
    expect(asked).toBe(3); // voice-chat once, page asked again each round
    version = "0.2.0";
    await catalogue.refresh();
    expect(icons()["voice-chat"]).toBe("/api/panel/shared-apps/c1/voice-chat/icon?v=0.2.0");
    expect(asked).toBe(5);
  } finally { catalogue.close(); }
});

test("a refused catalogue's body is let go, so its stream does not stay open on the channel", async () => {
  let cancelled = false;
  const { links } = fake([{ id: "c1", remoteSpaceId: SPACE, enabled: true }], () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"error":"busy"}')); }, cancel() { cancelled = true; } }), { status: 503 }));
  const catalogue = new RemoteCatalogue(links, { refreshMs: 3_600_000 });
  try {
    await catalogue.refresh();
    expect(cancelled).toBe(true);
    expect(catalogue.views(new Set())).toEqual([]);
  } finally { catalogue.close(); }
});

test("records what the other Space lets this one do through its peer API, and the name it goes by", async () => {
  const conns = [{ id: "c1", remoteSpaceId: SPACE, enabled: true, alias: null as string | null, remoteName: null }];
  const { links } = fake(conns, () => Response.json({ spaceId: SPACE, name: "David", apps: [], peer: { scopes: ["panel", "bogus", "agents"], fullTrust: false } }));
  const catalogue = new RemoteCatalogue(links, { refreshMs: 3_600_000 });
  try {
    await catalogue.refresh();
    expect(catalogue.peerGrants()).toEqual([{ connection: "c1", spaceId: SPACE, label: "david", grant: { scopes: ["panel", "agents"], fullTrust: false }, ok: true }]);
    conns[0]!.alias = "office";
    expect(catalogue.peerGrants()[0]!.label).toBe("office");
  } finally { catalogue.close(); }
});
