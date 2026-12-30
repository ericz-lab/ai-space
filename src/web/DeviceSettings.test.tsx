import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { RemoteView } from "../space/remote/service.ts";
import { pairingShown, Standing } from "./DeviceSettings.tsx";
import { type Lang, LangContext } from "./i18n.ts";

test("the code goes once a device took it, and only a device that waits is asked about", () => {
  expect((["waiting", "claimed", "approved", "refused", "expired"] as const).map((state) => pairingShown({ state }))).toEqual(["code", "ask", "done", "refused", "expired"]);
});

const standing = (over: Partial<RemoteView> & { here?: boolean }, lang: Lang = "en") => renderToStaticMarkup(<LangContext.Provider value={lang}>
  <Standing view={{ enabled: true, terminal: false, state: "connecting", relay: "relay.test:8443", devices: [], here: true, ...over }} busy={false} onAgain={() => {}} />
</LangContext.Provider>).replace(/&#x27;/g, "'");

test("every state that is not ready says what to do, and that it is tried again", () => {
  expect(standing({})).toContain("Connecting to the relay…");
  expect(standing({ apart: "offline" })).toContain("Check its network connection.");
  expect(standing({ apart: "blocked" })).toContain("The relay relay.test:8443 doesn't answer.");
  const waits = standing({ state: "refused", refusal: "not-allowed", label: "abc234" });
  for (const words of ["Send this name", "<code>abc234</code>", "every ten minutes", "Ask again now"]) expect(waits).toContain(words);
  expect(standing({ state: "refused", refusal: "full" })).toContain("no free place");
  // The way out is only where the Space runs.
  expect(standing({ state: "refused", refusal: "full", here: false })).not.toContain("Ask again now");
  // A Space that waits its turn has nobody to write to and nothing to press.
  const turn = standing({ state: "refused", refusal: "wait", refusalAt: new Date(Date.now() + 30 * 60_000).toISOString(), label: "abc234" });
  expect(turn).toContain("comes about in 30 min");
  for (const words of ["Send this name", "abc234", "Ask again now"]) expect(turn).not.toContain(words);
  const limit = standing({ state: "certificate", problem: "the certificate authority refused (429): too many certificates (50) already issued", retryAt: new Date(Date.now() + 30 * 60_000).toISOString() });
  for (const words of ["gives out no more certificates", "asks again in 30 min", "too many certificates (50)"]) expect(limit).toContain(words);
});

test("a Space that is slowed down is ready, and says why it is slow and until when", () => {
  const url = "https://a.relay.test", slow = standing({ state: "ready", url, slowUntil: new Date(Date.now() + 72 * 3600_000).toISOString() });
  for (const words of ["Ready.", "traffic through the relay is used up", "in 3 d"]) expect(slow).toContain(words);
  expect(standing({ state: "ready", url })).not.toContain("used up");
});

test("a refusal this version does not know is told with the relay's own word, in both languages", () => {
  expect(standing({ state: "refused", refusal: "sleeping" })).toContain("(sleeping)");
  expect(standing({ state: "refused", refusal: "sleeping" }, "zh")).toContain("（sleeping）");
});
