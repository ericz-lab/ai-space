import { expect, test } from "bun:test";
import { Passphrases } from "./terminal-pass.ts";

test("a passphrase goes only to the machine it was typed for, and a refusal forgets only that one", () => {
  const p = new Passphrases();
  const here = {}, mac = { peer: "mac" }, david = { peer: "david" };
  p.keep(here, "local secret");
  expect(p.headers(mac)).toEqual({});
  p.keep(mac, "mac secret");
  expect(p.headers(here)).toEqual({ "x-terminal-passphrase": "local secret" });
  expect(p.headers(mac)).toEqual({ "x-terminal-passphrase": "mac secret" });
  expect([p.has(here), p.has(mac), p.has(david)]).toEqual([true, true, false]);
  p.forget(mac);
  expect(p.headers(mac)).toEqual({});
  expect(p.headers(here)).toEqual({ "x-terminal-passphrase": "local secret" });
});
