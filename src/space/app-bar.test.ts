import { expect, test } from "bun:test";
import { buildBarScript } from "../web/app-bar/build.ts";
import { BAR_LIMITS, barFrameName, barResponse, barTheme, pageMessage, readPage, readShell, SHELL_HEADER, shellMessage, trustsParent } from "./app-bar.ts";

test("a page's controls read back as sent; what does not read is left out and long lists are cut", () => {
  const add = { id: "i1", kind: "button" as const, label: "Add", role: "main" as const };
  expect(readPage(pageMessage({ type: "items", items: [add] }))).toEqual({ type: "items", items: [add] });
  const many = Array.from({ length: BAR_LIMITS.items + 5 }, (_, i) => ({ ...add, id: `i${i}` }));
  const said = readPage({ tag: "space-bar", type: "items", items: [{ id: "x", kind: "script", label: "" }, { ...add, label: "x".repeat(BAR_LIMITS.text + 1) }, ...many] });
  expect(said?.type === "items" && said.items.map((i) => i.id)).toEqual(many.slice(0, BAR_LIMITS.items).map((i) => i.id));
  for (const other of [null, "space-bar", { type: "items", items: [] }, { tag: "space-app-frame", type: "hello" }, { tag: "space-bar", type: "welcome" }]) expect(readPage(other)).toBeNull();
});

test("what the page may ask after a press: files, words for the clipboard, an address of the web", () => {
  const asked = [{ type: "pick" as const, id: "a1", accept: "image/*", multiple: true }, { type: "copy" as const, id: "a2", text: "hi" }, { type: "open" as const, href: "https://example.com/" }];
  for (const m of asked) expect(readPage(pageMessage(m))).toEqual(m);
  expect(readPage({ tag: "space-bar", type: "open", href: "javascript:alert(1)" })).toBeNull();
  expect(readPage({ tag: "space-bar", type: "copy", id: "a2", text: "x".repeat(BAR_LIMITS.copy + 1) })).toBeNull();
  const files = [new File(["a"], "a.txt")];
  expect(readShell(shellMessage({ type: "files", id: "a1", files }))).toEqual({ type: "files", id: "a1", files });
  expect(readShell({ tag: "space-bar", type: "files", id: "a1", files: ["a.txt"] })).toBeNull();
});

test("the page takes the shell's words only whole", () => {
  expect(readShell(shellMessage({ type: "welcome", lang: "zh", theme: "dark" }))).toEqual({ type: "welcome", lang: "zh", theme: "dark" });
  expect(readShell({ tag: "space-bar", type: "welcome", lang: "zh" })).toBeNull();
  expect(readShell({ tag: "space-bar", type: "press" })).toBeNull();
  expect(readShell({ tag: "space-bar", type: "value", id: "i1" })).toBeNull();
  expect(barTheme(barFrameName("dark"))).toBe("dark");
  expect(barTheme("space-bar blue")).toBeNull();
});

test("a package answers the panel its session was made for; a source app, its own site", () => {
  expect(trustsParent("https://todo.example.com", "https://space.example.com", null)).toBe(true);
  expect(trustsParent("http://todo.localhost:8800", "http://127.0.0.1:8700", null)).toBe(true);
  for (const parent of ["https://example.org", "http://space.example.com", "null", "http://localhost:8700"]) expect(trustsParent("https://todo.example.com", parent, null)).toBe(false);
  expect(trustsParent("https://a.apps.example.com", "https://space.example.com", "https://space.example.com")).toBe(true);
  expect(trustsParent("https://a.apps.example.com", "https://evil.example.com", "https://space.example.com")).toBe(false);
});

test("the script names the one panel a package's page may answer, as an origin", async () => {
  const script = buildBarScript();
  const get = async (embedder: string | null) => (await barResponse(new Request("http://a/_space/bar.js"), script, embedder)).text();
  expect(await get("https://space.example.com/x\"")).toContain('"https://space.example.com"');
  expect(await get(null)).not.toContain("SPACE_BAR_EMBEDDER");
  // A source app's page inside the desktop client: the shell the client names, and no word a page could not have sent as an origin.
  const named = async (shell: string, embedder: string | null = null) => (await barResponse(new Request("http://a/_space/bar.js", { headers: { [SHELL_HEADER]: shell } }), script, embedder)).text();
  expect(await named("http://127.0.0.1:8700")).toContain('"http://127.0.0.1:8700"');
  expect(await named("https://panel.example.com", "https://space.example.com")).not.toContain("panel.example.com");
  expect(await named('javascript:"x"')).toBe(await get(null));
  expect((await barResponse(new Request("http://a/_space/bar.js", { method: "POST" }), script, null)).status).toBe(405);
});

test("the microphone: a page's wish and its refusal, the shell's answer, and whether it has to ask", () => {
  for (const m of [{ type: "mic" as const, id: "m1" }, { type: "refused" as const, reason: "Permission denied by system" }]) expect(readPage(pageMessage(m))).toEqual(m);
  expect(readPage({ tag: "space-bar", type: "mic" })).toBeNull();
  for (const m of [{ type: "mic" as const, id: "m1" }, { type: "mic" as const, id: "m1", frame: "space-mic-1" }]) expect(readShell(shellMessage(m))).toEqual(m);
  expect(readShell(shellMessage({ type: "welcome", lang: "en", theme: "light", mic: "ask" }))).toEqual({ type: "welcome", lang: "en", theme: "light", mic: "ask" });
});

test("a page passes on the shell's two shortcuts and no other key", () => {
  for (const key of ["k", "b"] as const) expect(readPage(pageMessage({ type: "key", key }))).toEqual({ type: "key", key });
  for (const key of ["j", "K", undefined]) expect(readPage({ tag: "space-bar", type: "key", key })).toBeNull();
});
