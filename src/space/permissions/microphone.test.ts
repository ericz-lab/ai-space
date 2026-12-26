import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createMicrophoneRoutes, MicStore } from "./microphone.ts";

const setup = (app: string | null = null) => {
  const store = new MicStore(new Database(":memory:"));
  const route = createMicrophoneRoutes({ store, callerApp: async () => app })["/api/permissions/microphone"];
  const send = async (method: "GET" | "PUT", body?: unknown) => {
    const r = await route[method](Object.assign(new Request("http://s/api/permissions/microphone", { method, ...(body ? { body: JSON.stringify(body) } : {}) }), { params: {} }));
    return { status: r.status, body: await r.json() };
  };
  return { store, send };
};

test("the person's word is kept for each app, in the order they asked, and goes with the app", async () => {
  const { store, send } = setup();
  expect((await send("GET")).body).toEqual({ ok: true, apps: [] });
  await send("PUT", { app: "notes", value: "ask" });
  await send("PUT", { app: "todo", value: "allow" });
  expect((await send("PUT", { app: "notes", value: "off" })).body).toEqual({ ok: true, apps: [{ app: "notes", value: "off" }, { app: "todo", value: "allow" }] });
  store.forget("notes");
  expect(store.all()).toEqual([{ app: "todo", value: "allow" }]);
});

test("only the owner reads or changes it, and only with a word it knows", async () => {
  const app = setup("notes");
  expect((await app.send("PUT", { app: "notes", value: "allow" })).status).toBe(403);
  expect((await app.send("GET")).status).toBe(403);
  expect(app.store.all()).toEqual([]);
  const { store, send } = setup();
  for (const body of [{ value: "allow" }, { app: "", value: "allow" }, { app: "notes", value: "always" }]) expect((await send("PUT", body).catch(() => ({ status: 400 }))).status).toBe(400);
  expect(store.all()).toEqual([]);
});
