/**
 * Settings sections a host adds (docs/panel.md#a-hosts-own-settings-sections): a page that shows the panel
 * inside something of its own (the desktop client) can list more groups in the Settings page's
 * navigation, under the Space's own sections, and draw their content itself. The panel knows
 * nothing of what they are; it reads the groups, draws their names and icons in its navigation,
 * and for one that is picked hands an empty element to the host and takes it back when it goes.
 *
 *   window.__panelHost = { settings: { groups(), slots?(), mount(el, key, asked?), unmount(el) } }
 *
 * `groups()` answers `[{ id, title, note?, inline?, items: [{ id, title, icon? }] }]`; a section's
 * key is `<group>:<item>` (`client:desktop`). An `inline` group's items are listed with the Space's
 * own sections, at their end, with no heading. `asked` is the key the page was asked for when it
 * fell back to that section (`client:voice`, an item the host no longer lists): the host may show
 * that part of its section. `slots()` names places in the Space's own sections where the host adds
 * rows (`general`, the end of General; `general/pet`, under its pet row): each is mounted with the
 * key `+<slot>`. The host fires `panel-host` on `window` when its groups or slots change (their
 * words in another language). Without a host (any browser) there are no groups and no slots.
 * No React here, so the rules are tested without a DOM.
 *
 * A host may also offer `direct: { confirm(targets) }` (docs/panel.md#a-hosts-direct-check): `targets` is one direct url per
 * Space (`[{ space, url }]`, direct.ts `probeTargets`), and the answer the ids of the Spaces that are this computer. The panel
 * then asks the host instead of probing the direct origin itself, whatever its switch says, and hides the switch; a rejection
 * or a malformed answer counts as none confirmed (direct.ts `hostConfirmed`).
 */

export type HostItem = { id: string; title: string; icon?: string };
export type HostGroup = { id: string; title: string; note?: string; inline?: boolean; items: HostItem[] };

export type PanelHostSettings = {
  groups(): unknown;
  slots?(): unknown;
  mount(el: HTMLElement, key: string, asked?: string): void;
  unmount(el: HTMLElement): void;
};

/** The host's check of which Spaces' direct origins are this computer (direct.ts). */
export type PanelHostDirect = {
  confirm(targets: { space: string; url: string }[]): Promise<string[]>;
};

declare global {
  interface Window {
    __panelHost?: { settings?: PanelHostSettings; direct?: PanelHostDirect };
  }
}

/** The event a host fires on `window` when what it adds changed. */
export const HOST_EVENT = "panel-host";

const ID = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_GROUPS = 4;
const MAX_ITEMS = 24;
const text = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
/**
 * An icon is a picture's address the page may load, drawn as a mask in the text's colour: the
 * page's own path, or a `data:` image, with nothing that would end the CSS `url("…")` it goes in.
 */
const icon = (v: unknown) => (typeof v === "string" && v.length <= 8192 && !/["\\\s]/.test(v) && (/^data:image\/(svg\+xml|png|webp)[;,]/.test(v) || /^\/[^/]/.test(v)) ? v : undefined);

/** What a host's `groups()` answered, checked and bounded: anything malformed is left out. */
export function parseGroups(raw: unknown): HostGroup[] {
  if (!Array.isArray(raw)) return [];
  const out: HostGroup[] = [];
  const seen = new Set<string>();
  for (const g of raw.slice(0, MAX_GROUPS)) {
    if (!g || typeof g !== "object") continue;
    const o = g as Record<string, unknown>;
    const id = typeof o.id === "string" && ID.test(o.id) ? o.id : null;
    const title = text(o.title, 60);
    if (!id || !title || seen.has(id) || !Array.isArray(o.items)) continue;
    const items: HostItem[] = [];
    const ids = new Set<string>();
    for (const it of o.items.slice(0, MAX_ITEMS)) {
      if (!it || typeof it !== "object") continue;
      const i = it as Record<string, unknown>;
      const iid = typeof i.id === "string" && ID.test(i.id) ? i.id : null;
      const ititle = text(i.title, 60);
      if (!iid || !ititle || ids.has(iid)) continue;
      ids.add(iid);
      const ic = icon(i.icon);
      items.push({ id: iid, title: ititle, ...(ic ? { icon: ic } : {}) });
    }
    if (!items.length) continue;
    seen.add(id);
    const note = text(o.note, 400);
    out.push({ id, title, ...(note ? { note } : {}), ...(o.inline === true ? { inline: true } : {}), items });
  }
  return out;
}

/** The host's groups now, none without a host. */
export function hostGroups(w: { __panelHost?: { settings?: PanelHostSettings } } | undefined = typeof window === "undefined" ? undefined : window): HostGroup[] {
  try {
    return parseGroups(w?.__panelHost?.settings?.groups());
  } catch {
    return [];
  }
}

/** The places in the Space's own sections the panel offers a host for rows of its own. */
export const HOST_SLOTS = ["general", "general/pet"] as const;
export type HostSlot = (typeof HOST_SLOTS)[number];

/** The slots the host fills now, none without a host (or for one that names none). */
export function hostSlots(w: { __panelHost?: { settings?: PanelHostSettings } } | undefined = typeof window === "undefined" ? undefined : window): HostSlot[] {
  try {
    const raw = w?.__panelHost?.settings?.slots?.();
    return Array.isArray(raw) ? HOST_SLOTS.filter((s) => raw.includes(s)) : [];
  } catch {
    return [];
  }
}

/** The key a slot is mounted with. */
export const slotKey = (slot: HostSlot) => `+${slot}`;

export const hostKey = (group: string, item: string) => `${group}:${item}`;

/** A host section's key split into its group and item; null for a Space's own section. */
export function parseHostKey(key: string): { group: string; item: string } | null {
  const m = /^([a-z][a-z0-9-]{0,31}):([a-z][a-z0-9-]{0,31})$/.exec(key);
  return m ? { group: m[1]!, item: m[2]! } : null;
}

/** Every host section's key, in the order of the navigation. */
export const hostKeys = (groups: HostGroup[]) => groups.flatMap((g) => g.items.map((i) => hostKey(g.id, i.id)));

/** The host's item a key names, with its group; undefined when the host has no such section. */
export function hostItem(groups: HostGroup[], key: string): { group: HostGroup; item: HostItem } | undefined {
  const k = parseHostKey(key);
  const group = k ? groups.find((g) => g.id === k.group) : undefined;
  const item = group?.items.find((i) => i.id === k!.item);
  return group && item ? { group, item } : undefined;
}

/**
 * The section shown for the one asked for (picked, remembered or named by the address): itself when
 * it is there; a host section that is gone (the host dropped it, or there is no host here) falls
 * back to the first section of its group when the group is there, else to the Space's first
 * section, as a Space's section that is not offered here does.
 */
export function shownSection(asked: string | null | undefined, own: readonly string[], groups: HostGroup[]): string {
  const first = own[0] ?? "general";
  if (!asked) return first;
  if (own.includes(asked)) return asked;
  const k = parseHostKey(asked);
  if (!k) return first;
  const group = groups.find((g) => g.id === k.group);
  if (!group) return first;
  return group.items.some((i) => i.id === k.item) ? asked : hostKey(group.id, group.items[0]!.id);
}

/** The Space's own sections that go by another name now: an older link, and what a browser remembers, still open them. */
const RENAMED: Record<string, string> = { phone: "devices" };
export const sectionNow = (name: string): string => (Object.hasOwn(RENAMED, name) ? RENAMED[name]! : name);

/** A section a link or an address may name: a Space's own name, or a host's `<group>:<item>`. */
export const isSectionName = (s: unknown): s is string => typeof s === "string" && s.length <= 65 && /^[a-z][a-z0-9-]{0,31}(?::[a-z][a-z0-9-]{0,31})?$/.test(s);
