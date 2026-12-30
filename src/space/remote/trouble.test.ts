import { expect, test } from "bun:test";
import { whyApart } from "./apart.ts";
import { NO_CERTIFICATE, troubleOf } from "./trouble.ts";

test("what a relay or an authority said becomes one word; one that is not known stays a refusal", () => {
  const refused = (refusal?: string) => troubleOf({ state: "refused", refusal });
  expect(["not-allowed", "blocked", "full", "address", "wait", "too-many-here", undefined].map(refused)).toEqual(["not-allowed", "barred", "full", "address", "wait", "refused", "refused"]);
  const certificate = (problem?: string) => troubleOf({ state: "certificate", problem });
  expect(certificate()).toBeUndefined();
  expect(certificate('the certificate authority refused (429): too many certificates (50) already issued for "test"')).toBe("rate-limit");
  expect(certificate("the certificate authority answered 429")).toBe("rate-limit");
  expect(certificate("the certificate authority found the proof wrong: no TXT record found")).toBe("certificate");
  expect(certificate("the certificate authority refused (403): not yet")).toBe("certificate");
  expect(certificate("Unable to connect. Is the computer able to access the url?")).toBe("authority");
  expect(certificate("the certificate authority answered 503")).toBe("authority");
  expect(certificate(NO_CERTIFICATE)).toBe("none-left");
});

test("a relay that does not answer yet is no trouble, and nothing is when it is ready or off", () => {
  expect(troubleOf({ state: "connecting" })).toBeUndefined();
  expect(troubleOf({ state: "connecting", apart: "blocked" })).toBe("blocked");
  for (const state of ["off", "ready"] as const) expect(troubleOf({ state, problem: "old" })).toBeUndefined();
});

test("a name that is not found is a machine without a network; one that is found is a closed way", async () => {
  const asked: string[] = [];
  expect(await whyApart({ zone: "relay.test", port: 8443 }, async (name) => { asked.push(name); throw new Error("ENOTFOUND"); })).toBe("offline");
  expect(await whyApart({ zone: "relay.test", port: 8443 }, async () => ({ address: "203.0.113.7" }))).toBe("blocked");
  expect(asked).toEqual(["connect.relay.test"]);
});
