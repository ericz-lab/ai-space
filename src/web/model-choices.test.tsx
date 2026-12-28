import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CliCell, TierPickers } from "./MachineClis.tsx";
import { ChoiceOption, SavedChoice } from "./model-choices.tsx";
import { translate } from "./messages.ts";

const t = (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) => translate("en", key, vars);
const noop = () => {};

test("a choice that is not signed in, or on an offline machine, is shown greyed with the reason", () => {
  expect(renderToStaticMarkup(<ChoiceOption o={{ value: "codex/basic" }} label="Basic · luna" t={t} />)).toBe('<option value="codex/basic">Basic · luna</option>');
  expect(renderToStaticMarkup(<ChoiceOption o={{ value: "codex/basic", unavailable: "signed-out" }} label="Basic · luna" t={t} />)).toBe('<option value="codex/basic" disabled="">Basic · luna (not signed in)</option>');
  expect(renderToStaticMarkup(<ChoiceOption o={{ value: "david:codex/basic", unavailable: "offline" }} label="Basic · luna" t={t} />)).toContain("(offline)");
});

test("a saved choice no longer offered stays, marked and not pickable", () => {
  expect(renderToStaticMarkup(<SavedChoice value="claude/opus" t={t} />)).toBe('<option value="claude/opus" disabled="">claude/opus (not available)</option>');
});

test("the inventory cell: missing, signed out, a runtime, and an add button only on this machine", () => {
  const base = { cli: "codex", kind: "codex-cli", configured: false, runtimes: [] };
  expect(renderToStaticMarkup(<CliCell c={{ ...base, installed: false }} local busy={false} onAdd={noop} t={t} />)).toContain("Not installed");
  expect(renderToStaticMarkup(<CliCell c={base} local busy={false} onAdd={noop} t={t} />)).toContain("Not checked yet");
  const here = renderToStaticMarkup(<CliCell c={{ ...base, installed: true, signedIn: false, version: "0.50.0" }} local busy={false} onAdd={noop} t={t} />);
  expect(here).toContain("0.50.0");
  expect(here).toContain("Not signed in");
  expect(here).toContain("Add to runtimes.yaml");
  const peer = renderToStaticMarkup(<CliCell c={{ ...base, installed: true, signedIn: true }} local={false} busy={false} onAdd={noop} t={t} />);
  expect(peer).not.toContain("Add to runtimes.yaml");
  expect(peer).toContain("Not a runtime");
  // Written to runtimes.yaml by hand and not running yet: said so on this machine's row, no button.
  const pending = renderToStaticMarkup(<CliCell c={{ ...base, installed: true, pending: ["codex"] }} local busy={false} onAdd={noop} t={t} />);
  expect(pending).toContain("In runtimes.yaml as codex. Restart ai-space to use it.");
  expect(pending).not.toContain("Add to runtimes.yaml");
  expect(renderToStaticMarkup(<CliCell c={{ ...base, installed: true, configured: true, runtimes: ["codex"] }} local busy={false} onAdd={noop} t={t} />)).toContain("Runtime: codex");
});

test("tier pickers: groups apart and marked, an unset tier, a saved model no longer listed warned; saved values only shown while the gateway is down", () => {
  const list = { models: ["zhipu/glm-4.6", "fast"], groups: ["fast"], running: true };
  const start = { basic: "fast", advanced: "gone/model" };
  const up = renderToStaticMarkup(<TierPickers list={list} start={start} busy={false} onSave={noop} t={t} />);
  for (const tier of ["Basic", "Junior", "Intermediate", "Advanced"]) expect(up).toContain(`<span>${tier}</span>`);
  expect(up).toContain('<optgroup label="Fallback groups"><option value="fast" selected="">fast (group)</option></optgroup>');
  expect(up).toContain('<optgroup label="Models"><option value="zhipu/glm-4.6">zhipu/glm-4.6</option></optgroup>');
  expect(up.match(/<option value="" selected="">Not set<\/option>/g)).toHaveLength(2);
  expect(up).toContain('<option value="gone/model" selected="">gone/model (no longer listed)</option>');
  expect(up).toContain("The gateway does not list this model now");
  // Nothing changed yet: Save waits.
  expect(up).toContain('<button class="btn2" disabled="">Save</button>');

  const down = renderToStaticMarkup(<TierPickers list={{ models: [], groups: [], running: false }} start={start} busy={false} onSave={noop} t={t} />);
  expect(down).toContain('<option value="gone/model" selected="">gone/model</option>');
  expect(down).not.toContain("does not list this model");
  expect(down.match(/<select[^>]* disabled=""/g)).toHaveLength(4);
});
