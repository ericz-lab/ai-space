import { expect, test } from "bun:test";
import { CLI_KINDS, KIND_TRAITS, kindTraits } from "./kinds.ts";
import { renderRuntimesYaml, type Runtimes } from "./discover.ts";
import { RUNTIME_KINDS } from "./types.ts";

// One row per kind (cli, vendor, images, refusal, resumeAt, rewind, full, serviceTier, tools, files,
// manifest tools, step tool, over ssh, default model): a change to what a kind can do is deliberate, so it changes this table too.
test("each kind's traits", () => {
  const row = (k: keyof typeof KIND_TRAITS) => {
    const t = KIND_TRAITS[k];
    return [t.cli ? `${t.cli.bin} ${t.cli.statusArgs?.join(" ") ?? "-"}` : "-", t.priceVendor ?? "-", t.chatImages, t.chatImagesRefusal ? "own" : "-", t.resumeAt, t.rewind ?? "-", t.fullCompletion, t.serviceTier, t.completionTools, t.completionFiles, t.manifestTools, t.stepTool ?? "-", t.overSsh, t.defaultModelChoice].join(" | ");
  };
  expect(Object.fromEntries(RUNTIME_KINDS.map((k) => [k, row(k)]))).toEqual({
    "claude-code": "claude auth status | anthropic | always | - | always | claude-lines | true | false | any | true | true | TodoWrite | true | true",
    "codex-cli": "codex login status | openai | always | - | interactive | codex-turns | true | true | web | true | false | update_plan | true | true",
    "deepseek-harness": "dsh - | deepseek | interactive | own | never | - | false | false | web | false | false | - | true | false",
    "agy-cli": "agy models | - | interactive | - | never | - | false | false | any | true | false | - | false | false",
    "anthropic-api": "- | - | never | - | never | - | false | false | none | true | false | - | false | false",
    acp: "- | - | interactive | - | never | - | false | false | none | false | false | - | false | false",
    "space-harness": "- | - | always | - | always | claude-lines | false | false | none | false | true | TodoWrite | false | false",
  });
});

test("the CLI kinds are the kinds with a CLI, and discover.ts finds each by the same name", () => {
  expect<string[]>([...CLI_KINDS].sort()).toEqual(RUNTIME_KINDS.filter((k) => KIND_TRAITS[k].cli).sort());
  // init names each runtime after its CLI (discover.ts), with the kind this table gives that CLI.
  const found = Object.fromEntries(CLI_KINDS.map((k) => [KIND_TRAITS[k].cli.bin, `/x/${k}`])) as Runtimes;
  const yaml = renderRuntimesYaml(found, []) ?? "";
  for (const k of CLI_KINDS) expect(yaml).toContain(`  ${KIND_TRAITS[k].cli.bin}:\n    kind: ${k}\n`);
});

test("an unknown kind has no traits", () => {
  expect(kindTraits("claude-code")?.cli?.bin).toBe("claude");
  expect(kindTraits("toString")).toBeUndefined();
  expect(kindTraits("other")).toBeUndefined();
  expect(kindTraits(undefined)).toBeUndefined();
});
