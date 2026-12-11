import { describe, expect, test } from "bun:test";
import { PassphraseGate, TicketBook } from "./passphrase.ts";

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}

function gate(expected = "correct horse", tries = 5, lockMs = 60_000) {
  const c = clock();
  let locks = 0;
  const g = new PassphraseGate({ expected: () => expected, tries, lockMs, now: c.now, onLock: () => locks++ });
  return { g, c, locks: () => locks };
}

describe("PassphraseGate", () => {
  test("no passphrase configured: everything passes, nothing counts", () => {
    const { g } = gate("");
    for (let i = 0; i < 10; i++) expect(g.check("anything")).toBe("ok");
    expect(g.check(null)).toBe("ok");
    expect(g.lockedFor()).toBe(0);
  });

  test("a missing passphrase is required and is not a failure", () => {
    const { g } = gate();
    for (let i = 0; i < 10; i++) {
      expect(g.check(null)).toBe("required");
      expect(g.check("")).toBe("required");
    }
    expect(g.check("correct horse")).toBe("ok");
  });

  test("the right passphrase passes; unequal lengths and a same-length mismatch are wrong", () => {
    const { g } = gate();
    expect(g.check("correct horse")).toBe("ok");
    expect(g.check("correct horse!")).toBe("wrong");
    expect(g.check("c")).toBe("wrong");
    expect(g.check("correct horsf")).toBe("wrong");
    // Compared as UTF-8 bytes: the same characters in a different normal form are not the same passphrase.
    const { g: u } = gate("café");
    expect(u.check("café")).toBe("ok");
    expect(u.check("café")).toBe("wrong");
  });

  test("the fifth wrong passphrase locks for a minute, the right one included, then it opens", () => {
    const { g, c, locks } = gate();
    for (let i = 0; i < 4; i++) expect(g.check("wrong")).toBe("wrong");
    expect(g.check("wrong")).toBe("locked");
    expect(locks()).toBe(1);
    expect(g.lockedFor()).toBe(60_000);
    expect(g.check("correct horse")).toBe("locked");
    expect(g.check(null)).toBe("locked");
    c.advance(59_999);
    expect(g.lockedFor()).toBe(1);
    expect(g.check("correct horse")).toBe("locked");
    c.advance(1);
    expect(g.lockedFor()).toBe(0);
    expect(g.check("correct horse")).toBe("ok");
  });

  test("tries during a lock do not extend it or count afterwards", () => {
    const { g, c } = gate();
    for (let i = 0; i < 5; i++) g.check("wrong");
    for (let i = 0; i < 20; i++) expect(g.check("wrong")).toBe("locked");
    c.advance(60_000);
    // The count started again at the lock: four more wrong ones do not lock.
    for (let i = 0; i < 4; i++) expect(g.check("wrong")).toBe("wrong");
    expect(g.check("wrong")).toBe("locked");
  });

  test("a right passphrase clears the count", () => {
    const { g } = gate();
    for (let i = 0; i < 4; i++) g.check("wrong");
    expect(g.check("correct horse")).toBe("ok");
    for (let i = 0; i < 4; i++) expect(g.check("wrong")).toBe("wrong");
    expect(g.check("wrong")).toBe("locked");
  });

  test("failures older than the window no longer count", () => {
    const { g, c } = gate();
    for (let i = 0; i < 4; i++) g.check("wrong");
    c.advance(60_000);
    expect(g.check("wrong")).toBe("wrong");
    for (let i = 0; i < 3; i++) expect(g.check("wrong")).toBe("wrong");
    expect(g.check("wrong")).toBe("locked");
  });

  test("tries and lock are the caller's", () => {
    const { g, c } = gate("pass-word", 2, 1000);
    expect(g.check("x")).toBe("wrong");
    expect(g.check("x")).toBe("locked");
    c.advance(1000);
    expect(g.check("pass-word")).toBe("ok");
  });

  test("the passphrase is read on every check", () => {
    let expected = "first-pass";
    const g = new PassphraseGate({ expected: () => expected, tries: 5, lockMs: 60_000 });
    expect(g.check("first-pass")).toBe("ok");
    expected = "second-pass";
    expect(g.check("first-pass")).toBe("wrong");
    expect(g.check("second-pass")).toBe("ok");
  });
});

describe("TicketBook", () => {
  test("a ticket is 24 random bytes in base64url and redeems once to its value", () => {
    const c = clock();
    const book = new TicketBook<string>({ ttlMs: 30_000, now: c.now });
    const a = book.issue("session-a");
    const b = book.issue("session-b");
    expect(a.ticket).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(a.ticket).not.toBe(b.ticket);
    expect(a.expiresAt).toBe(c.now() + 30_000);
    expect(book.redeem(a.ticket)).toEqual({ value: "session-a", expired: false });
    expect(book.redeem(a.ticket)).toBeUndefined();
    expect(book.redeem(b.ticket)).toEqual({ value: "session-b", expired: false });
    expect(book.redeem("unknown")).toBeUndefined();
    expect(book.redeem("")).toBeUndefined();
  });

  test("valid up to its expiry, expired after, and gone either way", () => {
    const c = clock();
    const book = new TicketBook<number>({ ttlMs: 30_000, now: c.now });
    const a = book.issue(1);
    const b = book.issue(2);
    c.advance(30_000);
    expect(book.redeem(a.ticket)).toEqual({ value: 1, expired: false });
    c.advance(1);
    expect(book.redeem(b.ticket)).toEqual({ value: 2, expired: true });
    expect(book.redeem(b.ticket)).toBeUndefined();
  });

  test("the expiry counts from the caller's time when given", () => {
    const c = clock();
    const book = new TicketBook<number>({ ttlMs: 100, now: c.now });
    const t = book.issue(1, c.now() - 50);
    expect(t.expiresAt).toBe(c.now() + 50);
    c.advance(51);
    expect(book.redeem(t.ticket)?.expired).toBe(true);
  });

  test("a revoked ticket is unknown", () => {
    const book = new TicketBook<number>({ ttlMs: 30_000 });
    expect(book.ttlMs).toBe(30_000);
    const t = book.issue(1);
    book.revoke(t.ticket);
    expect(book.redeem(t.ticket)).toBeUndefined();
  });
});
