import { expect, test } from "bun:test";
import { guardBrowserWrites } from "../space/auth/caller.ts";
import { signInFailure } from "./Auth.tsx";
import { translate } from "./i18n.ts";

test("the sign-in card says wrong password only for the Space's own 401", () => {
  expect(signInFailure(401, null)).toBe("auth.wrong");
  expect(signInFailure(409, null)).toBe("auth.uninitialized");
  expect(signInFailure(429, null)).toBe("auth.limited");
  for (const status of [400, 403, 404, 421, 500, 502]) expect(signInFailure(status, null)).toBe("auth.failed");
  expect(translate("en", signInFailure(502, null), { status: 502 })).toContain("HTTP 502");
});

test("a sign-in refused as cross-origin names the address and what a proxy must pass on", async () => {
  // Through a proxy that puts its upstream's address into Host: the Space's real answer.
  const routes = guardBrowserWrites({ "/api/auth/login": { POST: (_req: Request) => Response.json({ ok: true }) } });
  const r = await routes["/api/auth/login"].POST(new Request("http://127.0.0.1:8700/api/auth/login", { method: "POST", headers: { host: "127.0.0.1:8700", origin: "http://space.example.test:8443" } }));
  const key = signInFailure(r.status, await r.json());
  expect(key).toBe("auth.crossOrigin");
  for (const lang of ["en", "zh"] as const) {
    const says = translate(lang, key, { host: "space.example.test:8443" });
    for (const word of ["space.example.test:8443", "Host", "X-Forwarded-Host"]) expect(says).toContain(word);
  }
});
