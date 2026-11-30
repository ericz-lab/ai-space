import { expect, test } from "bun:test";
import { hostGroups, hostItem, hostKey, hostKeys, hostSlots, isSectionName, parseGroups, parseHostKey, shownSection, slotKey } from "./settings-host.ts";

const ICON = "data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%2F%3E";
const client = { id: "client", title: "Desktop Client", note: "This computer only.", items: [{ id: "general", title: "General", icon: ICON }, { id: "voice", title: "Voice" }] };

test("a host's groups are read, checked and bounded", () => {
  const g = parseGroups([client]);
  expect(g).toEqual([{ id: "client", title: "Desktop Client", note: "This computer only.", items: [{ id: "general", title: "General", icon: ICON }, { id: "voice", title: "Voice" }] }]);
  // Malformed groups and items are left out; a group with no item left is too.
  expect(parseGroups("x")).toEqual([]);
  expect(parseGroups([{ id: "Bad", title: "x", items: [{ id: "a", title: "A" }] }])).toEqual([]);
  expect(parseGroups([{ id: "g", title: "G", items: [{ id: "a" }, { id: "b:c", title: "B" }] }])).toEqual([]);
  expect(parseGroups([client, { ...client, title: "Again" }])).toHaveLength(1);
  expect(parseGroups([{ id: "g", title: "G", items: [{ id: "a", title: "A" }, { id: "a", title: "A again" }] }])[0]!.items).toHaveLength(1);
  expect(parseGroups(Array.from({ length: 9 }, (_, i) => ({ id: `g${i}`, title: "G", items: [{ id: "a", title: "A" }] })))).toHaveLength(4);
});

test("an icon is the page's own picture or a data: image that cannot end the CSS url() it goes in", () => {
  const one = (icon: string) => parseGroups([{ id: "g", title: "G", items: [{ id: "a", title: "A", icon }] }])[0]!.items[0]!.icon;
  expect(one(ICON)).toBe(ICON);
  expect(one("/settings.svg")).toBe("/settings.svg");
  expect(one("https://example.com/x.svg")).toBeUndefined();
  expect(one("//example.com/x.svg")).toBeUndefined();
  expect(one('data:image/svg+xml,<svg>") url("x')).toBeUndefined();
  expect(one("javascript:alert(1)")).toBeUndefined();
});

test("without a host there are no groups, and a host that throws gives none", () => {
  expect(hostGroups(undefined)).toEqual([]);
  expect(hostGroups({})).toEqual([]);
  expect(hostGroups({ __panelHost: { settings: { groups: () => { throw new Error("x"); }, mount() {}, unmount() {} } } })).toEqual([]);
  expect(hostGroups({ __panelHost: { settings: { groups: () => [client], mount() {}, unmount() {} } } })).toHaveLength(1);
});

test("a host section's key is its group and item", () => {
  expect(hostKey("client", "voice")).toBe("client:voice");
  expect(parseHostKey("client:voice")).toEqual({ group: "client", item: "voice" });
  expect(parseHostKey("models")).toBeNull();
  expect(hostKeys(parseGroups([client]))).toEqual(["client:general", "client:voice"]);
  expect(hostItem(parseGroups([client]), "client:voice")?.item.title).toBe("Voice");
  expect(hostItem(parseGroups([client]), "client:gone")).toBeUndefined();
  expect(isSectionName("client:voice") && isSectionName("models")).toBe(true);
  expect(isSectionName("client:voice:x") || isSectionName("") || isSectionName(null)).toBe(false);
});

test("the section shown: the one asked for when it is there, else a sane fallback", () => {
  const own = ["general", "appearance", "models"];
  const groups = parseGroups([client]);
  expect(shownSection("models", own, groups)).toBe("models");
  expect(shownSection("client:voice", own, groups)).toBe("client:voice");
  // A host section that went away: the first of its group; a group that is not here (a browser): the Space's first.
  expect(shownSection("client:gone", own, groups)).toBe("client:general");
  expect(shownSection("client:voice", own, [])).toBe("general");
  expect(shownSection("other:voice", own, groups)).toBe("general");
  // A Space's section not offered here (the account without built-in sign-in), nothing, or nonsense.
  expect(shownSection("account", own, groups)).toBe("general");
  expect(shownSection(null, own, groups)).toBe("general");
  expect(shownSection("%%", own, groups)).toBe("general");
});

test("an inline group is kept as such, and a host's slots are the panel's own places only", () => {
  expect(parseGroups([{ ...client, inline: true }])[0]!.inline).toBe(true);
  expect(parseGroups([{ ...client, inline: "yes" }])[0]!.inline).toBeUndefined();
  const host = (slots: () => unknown) => ({ __panelHost: { settings: { groups: () => [], slots, mount() {}, unmount() {} } } });
  expect(hostSlots(host(() => ["general/pet", "models", "general"]))).toEqual(["general", "general/pet"]);
  expect(hostSlots(host(() => { throw new Error("x"); }))).toEqual([]);
  expect(hostSlots({ __panelHost: { settings: { groups: () => [], mount() {}, unmount() {} } } })).toEqual([]);
  expect(hostSlots(undefined)).toEqual([]);
  expect(slotKey("general/pet")).toBe("+general/pet");
});
