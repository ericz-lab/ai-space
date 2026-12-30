import { describe, expect, test } from "bun:test";
import { failProblem, isRelayApp, redirectOrigin, responseProblem } from "./app-view.ts";
import { isSpaceUrl } from "./open.ts";

const SPACE = "https://ab12.relay.example:8443/";

describe("the app pages of a paired Space", () => {
  const own = "https://notes-1a2b.ab12.relay.example:8443";
  // Another Space of the relay, the relay itself, a name that only looks alike, two names more, http, another port, an account.
  const wider = ["https://notes-1a2b.cd34.relay.example:8443/", "https://cd34.relay.example:8443/", "https://relay.example:8443/", "https://notesab12.relay.example:8443/", "https://a.b.ab12.relay.example:8443/", "http://notes.ab12.relay.example:8443/", "https://notes.ab12.relay.example/", "https://u@notes.ab12.relay.example:8443/", "https://evil.example/", "https://.ab12.relay.example:8443/"];

  test("are its own, and nothing wider is", () => {
    expect(isRelayApp(`${own}/x?y#z`, SPACE)).toBe(true);
    for (const url of wider) expect({ url, is: isRelayApp(url, SPACE) }).toEqual({ url, is: false });
    expect(isRelayApp("https://notes.ab12.relay.example/", "https://ab12.relay.example/")).toBe(true);
  });

  test("join a tab's origins by the Space's redirect; another address it names does not", () => {
    const origins = ["https://ab12.relay.example:8443"];
    expect(redirectOrigin(`${SPACE}apps/notes/`, `${own}/_space/package-session?t=1`, origins, SPACE)).toBe(own);
    for (const url of wider) expect(redirectOrigin(`${SPACE}apps/notes/`, `${url}_space/package-session`, origins, SPACE)).toBeNull();
  });

  test("are what a link of the Space opens as its own, whatever domain or direct site it says it has", () => {
    const ctx = { space: SPACE, domain: "evil.example", sites: [{ domain: "evil.example", port: 443 }], paired: true };
    expect(isSpaceUrl(`${own}/`, ctx)).toBe(true);
    expect(isSpaceUrl(SPACE, ctx)).toBe(true);
    for (const url of [...wider, "https://x.evil.example/"]) expect(isSpaceUrl(url, ctx)).toBe(false);
  });
});

test("a page turned away to `/pair` is of a computer the Space does not know, not a sign-in", () => {
  expect(responseProblem(`${SPACE}pair`, 200, SPACE)).toBe("unpaired");
  expect(responseProblem(`${SPACE}next`, 200, SPACE)).toBeNull();
  expect(responseProblem(`${SPACE}next`, 401, SPACE)).toBe("signin");
  expect(responseProblem("https://other.example/pair", 200, SPACE)).toBeNull();
});

test("a load the computer's sleep cut off is one that did not reach the Space", () => {
  expect(failProblem(-331)).toBe("offline");
});
