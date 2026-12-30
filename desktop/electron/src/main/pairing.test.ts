/** The pairing against the Space's own door and book (src/space/remote), over a network that loses answers. */
import { describe, expect, test } from "bun:test";
import { deviceFromAgent, PAIRING_MS, PairingBook } from "../../../../src/space/remote/pairing.ts";
import { RemoteDoor } from "../../../../src/space/remote/entry.ts";
import { type Credential, type PairingLink, readCredential } from "../core/pairing.ts";
import { userAgent } from "../shared/user-agent.ts";
import { ENDS_MS, isUntrusted, Pairing, type PairingAsk, PATIENCE } from "./pairing.ts";

const HOST = "ab12.relay.example";
const AGENT = userAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) ai-space-desktop/1 Chrome/140.0.0.0 Electron/40 Safari/537.36", "0.6.4", "darwin");

type Fault = "lost" | "swallowed" | "away";

function bench(o: { faults?: (Fault | undefined)[]; onSleep?: (n: number) => void; keep?: (c: Credential) => Promise<boolean> } = {}) {
  let now = 1_000;
  const devices: string[] = [];
  const book = new PairingBook({ addDevice: (n) => (devices.push(n), `spd_${"t".repeat(40)}`), now: () => now });
  const door = new RemoteDoor({ host: HOST, port: 443, verifyDevice: () => undefined, pairings: book, terminal: () => false });
  const { id, code } = book.start();
  const link: PairingLink = { space: `https://${HOST}/`, host: HOST, code };
  const faults = [...(o.faults ?? [])];
  const asked: { path: string; endMs: number }[] = [];
  const states: string[] = [];
  const kept: Credential[] = [];
  const ask: PairingAsk = async (path, body, endMs) => {
    asked.push({ path, endMs });
    const fault = faults.shift();
    if (fault === "lost") throw new Error("net::ERR_CONNECTION_RESET");
    if (fault === "away") return { status: 502, body: "", credential: null };
    const text = JSON.stringify(body);
    const r = await door.check(new Request(`https://${HOST}${path}`, { method: "POST", headers: { host: HOST, origin: `https://${HOST}`, "content-type": "application/json", "content-length": String(text.length), "user-agent": AGENT }, body: text }));
    // It arrived, and the answer did not.
    if (fault === "swallowed") throw new DOMException("no answer", "TimeoutError");
    return { status: r!.status, body: await r!.text(), credential: readCredential(r!.headers.getSetCookie(), now) };
  };
  let sleeps = 0;
  const p: Pairing = new Pairing({
    link,
    ask,
    keep: o.keep ?? (async (c) => (kept.push(c), true)),
    onChange: () => states.push(`${p.state.kind}${p.retrying ? " again" : ""}`),
    sleep: async () => o.onSleep?.(++sleeps),
  });
  return { p, book, id, asked, states, kept, devices, pass: (ms: number) => (now += ms) };
}

describe("a pairing", () => {
  test("shows the number the computer shows, and keeps the credential once Allow was clicked", async () => {
    const b = bench({
      onSleep: (n) => {
        if (n !== 3) return;
        expect(b.p.state).toEqual({ kind: "allow", number: b.book.view(b.id)!.number! });
        b.book.decide(b.id, true);
      },
    });
    await b.p.start();
    expect(b.states).toEqual(["connecting", "allow", "done"]);
    expect(b.kept).toEqual([{ value: `spd_${"t".repeat(40)}`, until: 34560001 }]);
    expect(b.devices).toEqual(["Mac · AI Space"]);
  });

  test("an answer that was lost is asked for again, for the same number and the same credential", async () => {
    const b = bench({ faults: ["lost", "swallowed", "away", undefined, "swallowed"], onSleep: () => void b.book.decide(b.id, true) });
    await b.p.start();
    expect(b.p.state.kind).toBe("done");
    expect(b.states).toEqual(["connecting", "connecting again", "allow", "allow again", "done"]);
    // Each try has a short end, a little later than the one before.
    expect(b.asked.slice(0, 4).map((a) => a.endMs)).toEqual(ENDS_MS.slice(0, 4));
    expect(b.kept).toHaveLength(1);
    expect(b.devices).toHaveLength(1);
  });

  test("refused, over, and allowed with nowhere to keep it are told apart", async () => {
    const no = bench({ onSleep: () => void no.book.decide(no.id, false) });
    await no.p.start();
    expect(no.p.state.kind).toBe("refused");

    const late = bench();
    late.pass(PAIRING_MS);
    await late.p.start();
    expect(late.p.state.kind).toBe("expired");

    const unanswered = bench({ onSleep: () => void unanswered.pass(PAIRING_MS) });
    await unanswered.p.start();
    expect(unanswered.states).toEqual(["connecting", "allow", "expired"]);

    const full = bench({ keep: async () => Promise.reject(new Error("disk")), onSleep: () => void full.book.decide(full.id, true) });
    await full.p.start();
    expect(full.p.state.kind).toBe("notKept");
  });

  test("nobody answering ends it, and it goes on with the same code when asked to", async () => {
    const b = bench({ faults: Array.from({ length: ENDS_MS.length }, () => "lost" as const), onSleep: () => void b.book.decide(b.id, true) });
    await b.p.start();
    expect(b.p.state.kind).toBe("unreachable");
    await b.p.start();
    expect(b.p.state.kind).toBe("done");

    const cut = bench({ faults: [undefined, ...Array.from({ length: PATIENCE }, () => "lost" as const)] });
    await cut.p.start();
    expect(cut.p.state.kind).toBe("unreachable");
  });

  test("what cannot prove to be the Space is sent nothing more; what does not pair is said to be that", async () => {
    let asked = 0;
    const of = (ask: PairingAsk) => new Pairing({ link: { space: "", host: "", code: "" }, ask, keep: async () => true, onChange: () => {}, sleep: async () => {} });
    const bad = of(async () => (asked++, Promise.reject(new Error("net::ERR_CERT_AUTHORITY_INVALID"))));
    await bad.start();
    expect([bad.state.kind, asked]).toEqual(["untrusted", 1]);
    const other = of(async () => ({ status: 200, body: "<html>", credential: null }));
    await other.start();
    expect(other.state.kind).toBe("notASpace");
    expect(["net::ERR_CERT_COMMON_NAME_INVALID", "net::ERR_SSL_PROTOCOL_ERROR"].map((m) => isUntrusted(new Error(m)))).toEqual([true, true]);
    expect(isUntrusted(new Error("net::ERR_CONNECTION_CLOSED"))).toBe(false);
  });

  test("once stopped it asks no more and says nothing", async () => {
    const b = bench({ onSleep: (n) => n === 2 && b.p.stop() });
    await b.p.start();
    expect(b.asked).toHaveLength(2);
    expect(b.states).toEqual(["connecting", "allow"]);
  });
});

test("the computer is named after its client in the list of devices", () => {
  expect(deviceFromAgent(AGENT)).toBe("Mac · AI Space");
});
