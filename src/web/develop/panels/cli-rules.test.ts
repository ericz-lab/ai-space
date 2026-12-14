import { describe, expect, test } from "bun:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CliView } from "../develop-api.ts";
import { LangContext } from "../../i18n.ts";
import { CliMark } from "./CliMark.tsx";
import { cliBlocked, clockOf, placeStretches } from "./cli-rules.ts";

// Chat or CLI's rules on the page (docs/develop.md#chat-or-cli).

const view = (over: Partial<CliView> = {}): CliView => ({ open: false, since: null, runtime: "claude", unavailable: null, stretches: [], ...over });

describe("the switch", () => {
  test("open while nothing stands in the way; else the reason, the runtime's or the Space's first", () => {
    expect(cliBlocked(view(), false, false)).toBeNull();
    expect(cliBlocked(view(), true, false)).toBe("develop.cli.running");
    expect(cliBlocked(view(), false, true)).toBe("develop.cli.missing");
    expect(cliBlocked(view({ unavailable: "terminal-off" }), true, false)).toBe("develop.cli.terminalOff");
    expect(cliBlocked(view({ unavailable: "no-resume" }), false, false)).toBe("develop.cli.noResume");
    expect(cliBlocked(view({ unavailable: "windows" }), false, false)).toBe("develop.cli.windows");
    expect(cliBlocked(undefined, false, false)).toBe("develop.cli.noRuntime");
    // Open already: Back to chat is always possible.
    expect(cliBlocked(view({ open: true, unavailable: "terminal-off" }), true, false)).toBeNull();
  });
});

describe("the transcript's marks", () => {
  const at = (iso: string) => Date.parse(iso);
  test("before the first turn that started in the stretch, else after every turn", () => {
    const turns = [{ startedAt: at("2026-12-09T14:00:00Z") }, {}, { startedAt: at("2026-12-09T14:05:00Z") }, { startedAt: at("2026-12-09T14:30:00Z") }];
    const a = { from: "2026-12-09T14:02:00Z", to: "2026-12-09T14:20:00Z" };
    const b = { from: "2026-12-09T15:00:00Z", to: null };
    const p = placeStretches(turns, [a, b]);
    expect([...p.before.entries()]).toEqual([[2, [a]]]);
    expect(p.after).toEqual([b]);
    expect(placeStretches([], [a]).after).toEqual([a]);
  });

  test("the clock, with the date when it is not today", () => {
    const now = at("2026-12-09T15:00:00Z");
    expect(clockOf("2026-12-09T14:02:00Z", "en", now)).toMatch(/\d{1,2}:02/);
    expect(clockOf("2026-11-30T14:02:00Z", "en", now)).toMatch(/Nov/);
  });

  test("the mark says the stretch and usage unknown, in both languages", () => {
    const s = { from: "2026-12-09T14:02:00Z", to: "2026-12-09T14:20:00Z" };
    const en = renderToStaticMarkup(h(LangContext.Provider, { value: "en" }, h(CliMark, { stretch: s })));
    expect(en).toContain("In the CLI from");
    expect(en).toContain("usage unknown");
    const zh = renderToStaticMarkup(h(LangContext.Provider, { value: "zh" }, h(CliMark, { stretch: { ...s, to: null } })));
    expect(zh).toContain("起在命令行中");
    expect(zh).toContain("用量未知");
  });
});
