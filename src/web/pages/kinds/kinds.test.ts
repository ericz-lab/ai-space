import { expect, test } from "bun:test";
import { KINDS } from "../../../space/pages/kinds/index.ts";
import { WEB_KINDS } from "./index.ts";

test("every kind is registered on the server and in the page", () => {
  expect(WEB_KINDS.map((k) => k.id).sort()).toEqual(KINDS.map((k) => k.id).sort());
});

test("kinds have distinct markers and precedences", () => {
  expect(new Set(KINDS.map((k) => k.marker)).size).toBe(KINDS.length);
  expect(new Set(KINDS.map((k) => k.precedence)).size).toBe(KINDS.length);
});

test("a kind's words are its own, in both languages", () => {
  for (const k of WEB_KINDS) {
    expect(Object.keys(k.strings.zh).sort()).toEqual(Object.keys(k.strings.en).sort());
    for (const key of Object.keys(k.strings.en)) expect(key.startsWith(`${k.id}.`) || key.startsWith("err.")).toBe(true);
    const server = KINDS.find((s) => s.id === k.id)!;
    for (const code of Object.keys(server.errors ?? {})) expect(k.strings.en[`err.${code}`]).toBeTruthy();
    if (k.tag) expect(k.strings.en[k.tag]).toBeTruthy();
  }
});

test("the precedence on each kind's line in all.ts is the kind's", async () => {
  for (const file of ["../../../space/pages/kinds/all.ts", "./all.ts"]) {
    const text = await Bun.file(new URL(file, import.meta.url)).text();
    for (const m of text.matchAll(/^export \{ (\w+) \} from "[^"]+"; \/\/ precedence (\d+)/gm)) {
      const kind = KINDS.find((k) => k.id === m[1] || k.id.replace(/-(\w)/g, (_, c: string) => c.toUpperCase()) === m[1]);
      expect(kind?.precedence).toBe(Number(m[2]));
    }
  }
});

test("each kind names itself and its marker the same on both sides", () => {
  for (const k of WEB_KINDS) {
    expect(k.strings.en[`${k.id}.name`]).toBeTruthy();
    expect(k.marker).toBe(KINDS.find((s) => s.id === k.id)!.marker);
  }
});

test("the skill names every kind, and each has its own file with Use when and Words", async () => {
  const dir = new URL("../../../../skills/publish-page/", import.meta.url);
  const skill = await Bun.file(new URL("SKILL.md", dir)).text();
  for (const k of KINDS) {
    expect(skill).toContain(`| ${k.id} | \`${k.marker}\` |`);
    if (k.id === "page") continue;
    const own = await Bun.file(new URL(`kinds/${k.id}.md`, dir)).text();
    expect(own).toMatch(/^Use when: /m);
    expect(own).toMatch(/^Words: /m);
  }
});

test("kinds do not share class prefixes (all kinds' CSS loads in the app at once)", async () => {
  const { Glob } = await import("bun");
  const shared = new Set(["pz", "sp", "wp"]); // web/shared and the Space kit
  const owner = new Map<string, string>();
  for (const k of WEB_KINDS) {
    for await (const f of new Glob(`${k.id}/*.css`).scan({ cwd: import.meta.dir })) {
      const css = await Bun.file(`${import.meta.dir}/${f}`).text();
      for (const m of css.matchAll(/\.([a-z]{2,4})-[a-z]/g)) {
        const p = m[1]!;
        if (shared.has(p)) continue;
        expect(`${p}: ${owner.get(p) ?? k.id}`).toBe(`${p}: ${k.id}`);
        owner.set(p, k.id);
      }
    }
  }
});

test("no two kinds style the same bare class", async () => {
  const { Glob } = await import("bun");
  const owner = new Map<string, string>();
  for (const k of WEB_KINDS) {
    for await (const f of new Glob(`${k.id}/*.css`).scan({ cwd: import.meta.dir })) {
      const css = await Bun.file(`${import.meta.dir}/${f}`).text();
      // Rules that begin with an unprefixed class; below a kind's own prefixed class it cannot reach another kind.
      for (const m of css.matchAll(/^\s*\.([a-z]+)(?=[\s,:{])/gm)) {
        expect(`${m[1]}: ${owner.get(m[1]!) ?? k.id}`).toBe(`${m[1]}: ${k.id}`);
        owner.set(m[1]!, k.id);
      }
    }
  }
});
