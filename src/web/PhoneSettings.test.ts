import { expect, test } from "bun:test";
import { pairingShown } from "./PhoneSettings.tsx";

test("the code goes once a phone took it, and only a phone that waits is asked about", () => {
  expect((["waiting", "claimed", "approved", "refused", "expired"] as const).map((state) => pairingShown({ state }))).toEqual(["code", "ask", "done", "refused", "expired"]);
});
