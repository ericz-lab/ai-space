import { describe, expect, test } from "bun:test";
import { claimAnswer, CREDENTIAL, makeClaim, meantAsPairing, readCredential, readPairingLink, waitAnswer } from "./pairing.ts";

const CODE = "k".repeat(43);
const refusal = (s: string) => {
  const r = readPairingLink(s);
  return "refusal" in r ? r.refusal : null;
};

describe("the link that connects a device", () => {
  test("a Space's name on a relay, with or without a port, and its code", () => {
    expect(readPairingLink(` https://ab12.relay.example/pair#${CODE}\n`)).toEqual({ link: { space: "https://ab12.relay.example/", host: "ab12.relay.example", code: CODE } });
    expect(readPairingLink(`https://ab12.relay.example:8443/pair#${CODE}`)).toMatchObject({ link: { space: "https://ab12.relay.example:8443/" } });
  });

  test("anything else is none, however close it looks", () => {
    for (const bad of [
      "",
      "ab12.relay.example",
      "https://ab12.relay.example/",
      `https://ab12.relay.example/pair/#${CODE}`,
      `https://ab12.relay.example/pairs#${CODE}`,
      `https://ab12.relay.example/pair?x=1#${CODE}`,
      `https://me@ab12.relay.example/pair#${CODE}`,
      `https://ab12.relay.example@evil.example/pair#${CODE}`,
      `https://аb12.relay.example/pair#${CODE}`,
      `https://localhost/pair#${CODE}`,
      `https://[::1]/pair#${CODE}`,
      `https://-a.example/pair#${CODE}`,
      `aispace://ab12.relay.example/pair#${CODE}`,
      `javascript:alert(1)//ab.example/pair#${CODE}`,
      `https://ab12.relay.example/pair#${CODE} and more`,
      `https://ab12.relay.example/pair#${CODE}${"x".repeat(500)}`,
    ])
      expect({ bad, is: refusal(bad) }).toEqual({ bad, is: "other" });
  });

  test("one over http, and one whose code is missing or cut off, are said to be that", () => {
    expect(refusal(`http://ab12.relay.example/pair#${CODE}`)).toBe("insecure");
    for (const bad of ["https://ab12.relay.example/pair", "https://ab12.relay.example/pair#", "https://ab12.relay.example/pair#abc", `https://ab12.relay.example/pair#${"k".repeat(65)}`, `https://ab12.relay.example/pair#${CODE}%20`]) expect(refusal(bad)).toBe("incomplete");
  });

  test("in the field of an address, an address stays one", () => {
    for (const s of ["space.example.com", "https://space.example.com/", "http://127.0.0.1:8700", "https://space.example.com/#inbox"]) expect(meantAsPairing(s)).toBe(false);
    for (const s of [`https://a.example/pair#${CODE}`, "https://a.example/pair", `http://a.example/pair#${CODE}`, `https://a.example/pair/#${CODE}`, `https://a.example/pair#${CODE} x`]) expect(meantAsPairing(s)).toBe(true);
  });
});

test("a claim is one the Space takes, and another each time", () => {
  expect(makeClaim()).toMatch(/^[\w-]{32,64}$/);
  expect(makeClaim()).not.toBe(makeClaim());
  expect(makeClaim(new Uint8Array(33).fill(255))).toBe("_".repeat(44));
});

describe("what the Space answers", () => {
  const ok = (o: object) => JSON.stringify({ ok: true, ...o });
  test("to a code handed in", () => {
    expect(claimAnswer(200, ok({ number: "0042" }))).toEqual({ kind: "number", number: "0042" });
    expect(claimAnswer(410, "")).toEqual({ kind: "over" });
    for (const s of [502, 503, 429, 408]) expect(claimAnswer(s, "")).toEqual({ kind: "away" });
    for (const [s, b] of [[200, ok({ number: 42 })], [200, ok({ number: "42" })], [200, '{"number":"0042"}'], [200, "<html>"], [404, ""], [302, ""], [421, ""]] as const) expect(claimAnswer(s, b)).toEqual({ kind: "other" });
  });

  test("to the question whether Allow was clicked", () => {
    for (const [state, kind] of [["claimed", "waiting"], ["approved", "approved"], ["refused", "refused"], ["expired", "over"], ["constructor", "other"], [null, "other"]] as const) expect(waitAnswer(200, ok({ state }))).toEqual({ kind });
    expect(waitAnswer(530, "")).toEqual({ kind: "away" });
  });
});

describe("the credential", () => {
  const value = `spd_${"a".repeat(40)}`;
  const line = `${CREDENTIAL}=${value}; Path=/; Max-Age=34560000; HttpOnly; Secure; SameSite=Lax`;
  test("is taken from the entry's own cookie, with its end", () => {
    expect(readCredential(["other=1", line], 5_000)).toEqual({ value, until: 34560005 });
  });
  test("any other cookie, or that one for more than this host, is none", () => {
    const cut = (part: string) => line.replace(part, "");
    for (const lines of [[], ["space_device=x"], [cut("; Secure")], [cut("; HttpOnly")], [cut("; Path=/")], [cut("; Max-Age=34560000")], [`${line}; Domain=relay.example`], [line.replace("34560000", "0")], [line.replace(value, "short")]]) expect(readCredential(lines, 0)).toBeNull();
  });
});
