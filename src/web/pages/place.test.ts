import { expect, test } from "bun:test";
import { placeChildren } from "./place.ts";

/** A list that notes each change made to it. */
function list(names: string, canMove = true) {
  const log: string[] = [];
  const children: { name: string; remove(): void }[] = [];
  const node = (name: string) => {
    const n = { name, remove: () => { children.splice(children.indexOf(n), 1); log.push(`-${name}`); } };
    return n;
  };
  const put = (op: string) => (n: (typeof children)[number], at: (typeof children)[number] | null) => {
    const was = children.indexOf(n);
    if (was >= 0) children.splice(was, 1);
    children.splice(at ? children.indexOf(at) : children.length, 0, n);
    log.push(`${op}${n.name}`);
  };
  children.push(...[...names].map(node));
  const el = { children, insertBefore: put("+"), ...(canMove ? { moveBefore: put("~") } : {}) };
  const to = (want: string) => {
    placeChildren(el, [...want].map((c) => children.find((x) => x.name === c) ?? node(c)));
    expect(children.map((c) => c.name).join("")).toBe(want);
    return log.splice(0).join(" ");
  };
  return to;
}

test("children already in their places are not touched", () => {
  expect(list("abc")("abc")).toBe("");
});

test("only what came, went or moved is touched", () => {
  const to = list("abc");
  expect(to("xabc")).toBe("+x");
  expect(to("xac")).toBe("-b");
  expect(to("cxa")).toBe("~c");
  expect(to("")).toBe("-c -x -a");
  expect(list("abc", false)("cab")).toBe("+c");
});
