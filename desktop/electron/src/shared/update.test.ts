import { expect, test } from "bun:test";
import { readUpdate, updateLink } from "../../../../src/web/shell/client-update.ts";
import { shellUpdate, updateLink as clientReads, updateScript } from "./update.ts";

test("the client's word is read as the client writes it, and nothing else counts as one", () => {
  const ready = shellUpdate({ update: { auto: true, state: { kind: "ready", version: "1.2.0" }, asked: 2 } });
  // The client's script, run on a document that is only its root.
  let attr: string | null = null;
  const root = { getAttribute: () => attr, setAttribute: (_: string, v: string) => void (attr = v), removeAttribute: () => void (attr = null) };
  const run = (script: string) => new Function("document", script)({ documentElement: root });
  run(updateScript(ready));
  expect(readUpdate(attr)).toEqual({ version: "1.2.0", asked: 2 });
  run(updateScript(null));
  expect(readUpdate(attr)).toBeNull();
  for (const raw of ["", "{", "[]", '{"version":1,"asked":0}', '{"version":"1.2.0"}']) expect(readUpdate(raw)).toBeNull();
});

test("nothing is said before a version is ready, nor while this computer's Server is being installed", () => {
  for (const state of [{ kind: "downloading", version: "1.2.0", percent: 3 }, { kind: "manual", version: "1.2.0", why: "signer", url: "" }]) expect(shellUpdate({ update: { auto: true, state } })).toBeNull();
  expect(shellUpdate({ update: { auto: true, state: { kind: "ready", version: "1.2.0" }, held: true } })).toBeNull();
  expect(shellUpdate({})).toBeNull();
});

test("a press is a link the client knows, and no other link is one", () => {
  expect([clientReads(updateLink(false)), clientReads(updateLink(true))]).toEqual([{ sure: false }, { sure: true }]);
  for (const url of ["aispace://update?sure=2", "aispace://updates", "aispace://settings", "https://update"]) expect(clientReads(url)).toBeNull();
});
