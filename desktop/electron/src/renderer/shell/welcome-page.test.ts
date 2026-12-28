import { expect, test } from "bun:test";
import { createElement as h, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ClientState, FirstLaunchView } from "../../shared/state.ts";

/** The first launch's page as it is drawn: the way to a Space on another computer is on every page. */

// The page's bridge, for the import only: the other test files of the run have no window.
const g = globalThis as { window?: unknown };
g.window = { space: {} };
const { StateContext, words } = await import("./bridge.ts");
const { Welcome } = await import("./Welcome.tsx");
delete g.window;

const html = (firstLaunch: FirstLaunchView) => renderToStaticMarkup(h(StateContext.Provider, { value: { s: { firstLaunch } as ClientState, w: words("en", "AI Space") } }, h(Welcome) as ReactElement));

test("while the client looks, starts or installs, and on every page that waits, another computer's Space is one click away", () => {
  const pages: FirstLaunchView[] = [
    { phase: "looking" },
    { phase: "connecting" },
    { phase: "connecting", starting: true },
    { phase: "installing", progress: 0.4, starting: false },
    { phase: "choose", found: false, local: "none", bundled: true },
    { phase: "choose", found: false, local: "source", bundled: true },
    { phase: "failed", reason: "start", tail: [] },
  ];
  for (const p of pages) expect(html(p).split("dk-welcome-other")).toHaveLength(2);
  // Nothing to install here: the page's own button is that way.
  const none = html({ phase: "choose", found: false, local: "none", bundled: false });
  expect(none).not.toContain("dk-welcome-other");
  expect(none).toContain("Connect to Another Computer");
});
