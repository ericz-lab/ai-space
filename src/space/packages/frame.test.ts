import { expect, test } from "bun:test";
import { embedderOf, frameOrigin, framedHeaders, framedTicketPage } from "./frame.ts";
import { FRAME_PATH, readFrameState } from "./frame-protocol.ts";

const ask = (host: string, headers: Record<string, string> = {}, url = `http://${host}/_space/apps/x?frame=1`) => embedderOf(new Request(url, { headers: { host, "sec-fetch-site": "same-origin", "sec-fetch-dest": "iframe", ...headers } }));

test("only a frame of the panel's own page asks for one, and the panel's origin is the browser's", () => {
  expect(ask("127.0.0.1:8700")).toBe("http://127.0.0.1:8700");
  expect(ask("localhost:8700")).toBe("http://localhost:8700");
  expect(ask("localhost", { "x-forwarded-proto": "https" })).toBe("https://localhost");
  // A tunnel ends TLS before the Server.
  expect(ask("Hub.example.com")).toBe("https://hub.example.com");
  expect(ask("hub.example.com:443")).toBe("https://hub.example.com");
  // An app beside the panel on its domain, another site, a tab, a browser that does not say.
  const others: Record<string, string>[] = [{ "sec-fetch-site": "same-site" }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "none" }, { "sec-fetch-dest": "document" }, { "sec-fetch-site": "" }];
  for (const headers of others) expect(ask("hub.example.com", headers)).toBeUndefined();
});

test("an embedder is a whole origin, https or on this machine, and nothing that could add to a policy", () => {
  for (const ok of ["https://hub.example.com", "https://hub.example.com:8443", "http://localhost:8700", "http://127.0.0.1:8700"]) expect(frameOrigin(ok)).toBe(ok);
  for (const bad of ["http://hub.example.com", "https://hub.example.com/", "https://*.example.com", "https://a.b;x", "https://a.b 'self'", "https://a.b,c", "null", "", undefined, "space://panel", "http://[::1]:8700", "http://127.0.0.1.evil.com"]) expect(frameOrigin(bad)).toBeUndefined();
});

test("the frame's policy takes the place of the app's word on framing and leaves the rest of its policy", () => {
  const after = (init: Record<string, string>) => { const h = new Headers(init); framedHeaders(h, ["http://localhost:8700"]); return h; };
  expect(after({}).get("content-security-policy")).toBe("frame-ancestors 'self' http://localhost:8700");
  const h = after({ "x-frame-options": "DENY", "content-security-policy": "default-src 'self'; Frame-Ancestors 'none'; img-src *, frame-ancestors 'self', sandbox allow-scripts" });
  expect(h.get("x-frame-options")).toBeNull();
  expect(h.get("content-security-policy")).toBe("default-src 'self'; img-src *, sandbox allow-scripts, frame-ancestors 'self' http://localhost:8700");
});

test("the shell reads the gateway's three messages and nothing else", () => {
  expect(readFrameState({ tag: "space-app-frame", state: "ended", path: "/a?b=1" })).toEqual({ tag: "space-app-frame", state: "ended", path: "/a?b=1" });
  for (const bad of [null, "ready", {}, { tag: "x", state: "ready" }, { tag: "space-app-frame", state: "open" }, { tag: "space-app-frame", state: "ended", path: 1 }]) expect(readFrameState(bad)).toBeNull();
});

test("the ticket's page is drawn before it goes on, as Chrome may never paint a frame left earlier", async () => {
  const html = await framedTicketPage("/", "https://mac.example.com", "a=b").text();
  const drawn = html.indexOf("requestAnimationFrame(() => requestAnimationFrame(");
  expect(drawn).toBeGreaterThan(0);
  expect(html.indexOf("location.replace(")).toBeGreaterThan(drawn);
  expect(await framedTicketPage(FRAME_PATH, "https://mac.example.com", "a=b").text()).not.toContain("location.replace(");
});
