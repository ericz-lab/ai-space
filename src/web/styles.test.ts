import { expect, test } from "bun:test";

// Checks on the panel's stylesheet that a render test cannot make (docs/design-guidelines.md 9.4,
// "Controls"): one spinner keyframe, and no focus outline taken away without a ring in its place.

type Rule = { selector: string; body: string };

/** The plain rules (inside at-rules too) and the keyframes of a stylesheet; assumes no braces in strings. */
function readCss(text: string): { rules: Rule[]; keyframes: { name: string; body: string }[] } {
  const src = text.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: Rule[] = [];
  const keyframes: { name: string; body: string }[] = [];
  const walk = (from: number, to: number) => {
    let i = from;
    while (i < to) {
      const open = src.indexOf("{", i);
      if (open < 0 || open >= to) return;
      const head = src.slice(i, open).trim();
      let depth = 1;
      let j = open + 1;
      for (; j < to && depth; j++) {
        if (src[j] === "{") depth++;
        else if (src[j] === "}") depth--;
      }
      const body = src.slice(open + 1, j - 1);
      const kf = /^@(?:-webkit-)?keyframes\s+([\w-]+)/.exec(head);
      if (kf) keyframes.push({ name: kf[1]!, body });
      else if (head.startsWith("@")) walk(open + 1, j - 1);
      else rules.push({ selector: head.replace(/\s+/g, " "), body });
      i = j;
    }
  };
  walk(0, src.length);
  return { rules, keyframes };
}

// The shell's sheets are imported by styles.css and keep its rules.
const SHEETS = ["./styles.css", "./shell/shell.css", "./shell/talk.css", "./shell/board.css", "./shell/perms.css"];
const css = (await Promise.all(SHEETS.map((f) => Bun.file(new URL(f, import.meta.url)).text()))).join("\n");
const { rules, keyframes } = readCss(css);

test("one spinner: a single rotating keyframe, named spin", () => {
  const rotating = keyframes.filter((k) => /rotate\(\s*360deg\s*\)/.test(k.body));
  expect(rotating.map((k) => k.name)).toEqual(["spin"]);
  expect(keyframes.filter((k) => k.name === "spin")).toHaveLength(1);
});

// Each rule that takes the outline away, and where the ring is drawn instead: a selector whose rule
// draws it (an outline or a box-shadow in --focus), or why the element never takes the focus by Tab.
const RING = "ring";
const REASON = "reason";
const ALLOWED: Record<string, [typeof RING, string] | [typeof REASON, string]> = {
  ".omni-field": [RING, ".omni-bar:focus-within"],
  ".search input": [RING, ".search:focus-within"],
  ".develop-pal-box input:focus-visible": [RING, ".develop-pal-box:focus-within"],
  ".sh-bar-search input": [RING, ".sh-bar-search:focus-within"],
  ".composer :is(textarea, input)": [RING, ".composer:focus-within"],
  ".tk .tk-menu-find input": [RING, ".tk-menu-find:focus-within"],
  ".tile:focus, .tile:focus-visible": [RING, ".tile:focus-visible .tile-icon"],
  ".edge:focus-visible": [RING, ".edge:focus-visible .edge-btn"],
  "select option:hover, select option:focus-visible": [REASON, "a picker's option is marked by its background, in the same rule"],
  ".win": [REASON, "a window takes the focus by script (tabindex -1) so Escape and Tab start inside it"],
  ".win-dialog": [REASON, "a dialog takes the focus by script (tabindex -1)"],
  ".tk .orders-composer:focus-within": [REASON, "a conversation's box has the focus from the start, and its caret says so; its buttons keep their own ring"],
  ".pager": [REASON, "the screens' scroller takes the focus by script (tabindex -1)"],
  ".orders-sheet": [REASON, "the keys' sheet takes the focus by script (tabindex -1)"],
  ".chg": [REASON, "the Changes sheet takes the focus by script (tabindex -1), so Escape reaches it"],
};

test("no outline is taken away without a ring in its place", () => {
  const removed = rules.filter((r) => /outline\s*:\s*(none|0)\s*(;|$)/.test(r.body)).map((r) => r.selector);
  const unlisted = removed.filter((s) => !ALLOWED[s]);
  expect(unlisted).toEqual([]);
  for (const s of removed) {
    const [kind, what] = ALLOWED[s]!;
    if (kind !== RING) continue;
    const ring = rules.find((r) => r.selector.split(/,\s*/).includes(what) && /(outline\s*:\s*2px solid var\(--focus\))|(box-shadow\s*:[^;]*var\(--focus\))/.test(r.body));
    expect({ selector: s, ring: ring ? what : null }).toEqual({ selector: s, ring: what });
  }
});

test("the base ring: 2 px in --focus, offset 2 px, on :focus-visible and on a text field's :focus", () => {
  const base = rules.find((r) => r.selector === ":where(:focus-visible)");
  expect(base?.body).toMatch(/outline:\s*2px solid var\(--focus\);\s*outline-offset:\s*2px/);
  expect(rules.some((r) => r.selector.startsWith(":where(input:not(") && r.selector.includes("textarea:focus)"))).toBe(true);
});

test("the control tokens are defined, and nothing reads the undefined --fg or --ok", () => {
  for (const token of ["--radius-xs", "--ctl-s", "--ctl-m", "--disabled", "--on-danger", "--fill-hover", "--fill-press", "--fill-on"]) expect(css).toContain(`${token}:`);
  expect(css).not.toMatch(/var\(--(fg|ok)\b/);
});
