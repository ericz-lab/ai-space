import { expect, test } from "bun:test";
import type { BarItem } from "../../space/app-bar.ts";
import { type Places, arrive, heard, leaves, placeBefore } from "./app-back.ts";

const back: BarItem = { id: "b", kind: "button", label: "Back", role: "back" };
const note = (label: string): BarItem => ({ id: "n", kind: "note", label });
const list: BarItem[] = [{ id: "q", kind: "search", label: "Find" }];
const chart = (name: string) => [back, note(name)];

test("at the app's front page Back leaves it, and what is opened there is closed first", () => {
  const a = heard(arrive([], 0), list, 100, false);
  expect(leaves(a, list)).toBe(true);
  const opened = heard(a, chart("BTC"), 200, true);
  expect(leaves(opened, chart("BTC"))).toBe(false);
  expect(leaves(heard(opened, list, 300, true), list)).toBe(true);
});

test("a page the person came straight to is left at once, also one whose title came a moment late", () => {
  const a = heard(heard(arrive([], 0), [back], 100, false), chart("BTC"), 400, false);
  expect(leaves(a, chart("BTC"))).toBe(true);
  // An app that stayed loaded with something open.
  expect(leaves(arrive(chart("BTC"), 0), chart("BTC"))).toBe(true);
});

test("once the person went on in the app its own way back leads, also where they came in", () => {
  const a = arrive(chart("BTC"), 0);
  const on = heard(a, chart("ETH"), 10_000, false);
  expect(leaves(on, chart("ETH"))).toBe(false);
  expect(leaves(heard(on, chart("BTC"), 11_000, false), chart("BTC"))).toBe(false);
  expect(leaves(heard(a, chart("ETH"), 100, true), chart("ETH"))).toBe(false);
  // Another view of the page with the same words.
  expect(leaves(heard(a, [{ ...back, id: "b2" }, note("BTC")], 10_000, false), [{ ...back, id: "b2" }, note("BTC")])).toBe(false);
});

const places = (urls: (string | null)[], at: number) => {
  const went: string[] = [];
  const entries = urls.map((url, index) => ({ url, key: `k${index}`, index }));
  const step = Promise.resolve();
  const api: Places = { currentEntry: entries[at] ?? null, entries: () => entries, traverseTo: (key) => (went.push(key), { committed: step, finished: step }) };
  return { api, went };
};

test("the place before is the shell's last other one, never a sign-in page or the old panel", () => {
  const at = (hash: string) => `https://hub.example.com/${hash}`;
  const { api, went } = places([at("#/app/signal-desk"), at("login"), at("classic#store"), at("#/app/market"), at("#/app/market"), at("#/all")], 4);
  placeBefore(api)?.();
  expect(went).toEqual(["k0"]);
  expect(placeBefore(places([at("login"), at("#/app/market"), at("#/all")], 1).api)).toBeUndefined();
  expect(placeBefore(places([null], 0).api)).toBeUndefined();
});
