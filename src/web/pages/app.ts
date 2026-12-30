// The app page: home (every page as a card), new page, and the viewer (a page shown like a browser,
// with its address and versions). The shown version is mounted by its kind (web/kinds); comments
// are web/threads.ts. Relative URLs only.
import { PREVIEW_SANDBOX } from "../../space/pages/sandbox.ts";
import { imeKey } from "../ime-keys.ts";
import type { Key, Lang } from "./i18n.ts";
import { WEB_KINDS, webKind } from "./kinds/index.ts";
import type { MountContext, WebKind } from "./kinds/types.ts";
import { placeChildren } from "./place.ts";
import { asSite, previewAt, type SentSite, siteApi, sitesApi } from "./sites.ts";
import { hooks, S, site, type Route } from "./state.ts";
import {
  dropThread, escape, framesLoading, phone, refreshChat, renderDock, renderList, renderThreads,
  setSelecting, surfaceEvents, syncFrame, upsertMessage, upsertThread, askPage,
} from "./threads.ts";
import type { ChatState, Config, Conversation, Machine, Message, Site, Thread, Version } from "./types.ts";
import { $, agentName, ago, all, api, ApiError, confirmDialog, copy, el, errorText, icon, ICON_OPEN, root, saved, short, size, slug, t, toast, ui, type Theme } from "./ui.ts";

type Picked = { path: string; file: File };

let query = "";
let draft: { files: Picked[]; target?: string } | null = null;
let live: EventSource | null = null;

// ---------------------------------------------------------------- static text, language, theme

const THEME_ICONS: Record<Theme, string> = {
  system: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  light: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  dark: '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5Z"/>',
};

function paintStatic() {
  root.lang = ui.lang === "zh" ? "zh-CN" : "en";
  for (const e of all("[data-i18n]")) e.textContent = t(e.dataset.i18n as Key);
  for (const e of all("[data-i18n-aria]")) e.setAttribute("aria-label", t(e.dataset.i18nAria as Key));
  for (const e of all("[data-i18n-title]")) e.title = t(e.dataset.i18nTitle as Key);
  for (const e of all<HTMLInputElement>("[data-i18n-ph]")) e.placeholder = t(e.dataset.i18nPh as Key);
  for (const b of all(".langs [data-lang]")) b.setAttribute("aria-pressed", String(b.dataset.lang === ui.lang));
  for (const tb of all<HTMLButtonElement>(".theme-btn")) {
    tb.title = `${t(`theme.${ui.theme}`)} (${t("theme.next")})`;
    tb.setAttribute("aria-label", tb.title);
    tb.replaceChildren(icon(THEME_ICONS[ui.theme]));
  }
  const base = S.config.example ? S.config.example.replace(/\/p\/name\/$/, "") : "";
  $("mode-sub").textContent = S.config.mode === "subdomain" ? t("mode.subdomain", { domain: S.config.domain }) : base ? t("mode.path", { base: short(base) }) : "";
  $("drop-hint").textContent = S.config.example ? t("drop.hint", { example: S.config.example }) : "";
  $("select-tip").textContent = t(S.surface?.tipKey ?? "select.tip");
  // A kind's view has its own words: mount it again in the new language (it keeps its place).
  if (S.surface) mountKey = "";
}

function paint() {
  paintStatic();
  render();
}

// ---------------------------------------------------------------- routing

function readRoute(): Route {
  const h = decodeURIComponent(location.hash.replace(/^#\/?/, ""));
  const [kind, ...rest] = h.split("/");
  const id = rest.join("/");
  if (kind === "new") return { view: "new", target: S.sites.some((s) => s.id === id && !s.peer) ? id : undefined };
  if (kind === "p" && S.sites.some((s) => s.id === id)) return { view: "page", id };
  return { view: "home" };
}

function go(hash: string) {
  if (location.hash === hash) onRoute();
  else location.hash = hash;
}

function onRoute() {
  const before = S.route.view === "page" ? S.route.id : null;
  S.route = readRoute();
  const now = S.route.view === "page" ? S.route.id : null;
  if (now !== before) {
    S.previewVersion = null;
    S.composer = null;
    S.openThread = null;
    S.menuOpen = false;
    S.threads = [];
    unmount();
    S.messages = [];
    S.versions = [];
    S.historyOpen = false;
    S.listOpen = false;
    setSelecting(false);
    closeLive();
    const s = site();
    if (s) void openPage(s);
  }
  if (S.route.view !== "new" || S.route.target !== draft?.target) clearDraft();
  render();
}

function render() {
  $("home").hidden = S.route.view !== "home";
  $("new").hidden = S.route.view !== "new";
  $("viewer").hidden = S.route.view !== "page";
  document.title = S.route.view === "page" ? `${site()?.title || (site()?.name ?? "")} · ${t("app.title")}` : S.route.view === "new" ? `${t("new.title")} · ${t("app.title")}` : t("app.title");
  if (S.route.view === "home") renderHome();
  if (S.route.view === "new") renderNew();
  const s = site();
  if (s) renderViewer(s);
}

// ---------------------------------------------------------------- home

const thumbs = new ResizeObserver((entries) => {
  for (const e of entries) (e.target as HTMLElement).style.setProperty("--s", String(e.contentRect.width / 1280));
});

function renderHome() {
  const q = query.trim().toLowerCase();
  renderMachines();
  const here = S.sites.filter((s) => S.machine === null || (s.peer ?? "") === S.machine);
  const shown = here.filter((s) => !q || s.id.includes(q) || s.url.toLowerCase().includes(q) || !!s.title?.toLowerCase().includes(q));
  const ul = $("cards");
  const keep = new Map(Array.from(ul.children, (li) => [(li as HTMLElement).dataset.key ?? "", li as HTMLElement]));
  placeChildren<Element>(ul, shown.map((s) => {
    // A version changed by hand is drawn again too.
    const key = `${s.id}@${s.current}${webKind(s.kind).editable ? `@${s.updatedAt}` : ""}`;
    const old = keep.get(key);
    if (old) {
      old.querySelector(".card-when")!.textContent = `${t("card.updated", { when: ago(s.updatedAt) })} · ${t("card.versions", { n: s.versions })}`;
      old.querySelector<HTMLAnchorElement>(".card-link")!.setAttribute("aria-label", t("card.open", { name: s.title || s.name }));
      const b = old.querySelector<HTMLAnchorElement>(".card-browser")!;
      b.title = t("card.browser");
      b.setAttribute("aria-label", t("card.browser"));
      return old;
    }
    return card(s, key);
  }));
  $("home-empty").hidden = shown.length > 0;
  $("home-empty-text").textContent = here.length ? t("home.noMatch", { q: query.trim() }) : S.machine ? machineText(S.machine) : t("home.empty");
  $("home-empty-new").hidden = here.length > 0 || !!S.machine;
}

/** Why another machine lists nothing. */
function machineText(name: string): string {
  const state = S.machines.find((m) => m.name === name)?.state ?? "offline";
  return t(`machine.${state}`, { machine: name });
}

/** The machines, when there are others: every page, this machine's, or one other's. */
function renderMachines() {
  const bar = $("machines");
  bar.hidden = !S.machines.length;
  const count = (name: string) => S.sites.filter((s) => (s.peer ?? "") === name).length;
  const button = (value: string | null, label: string, n: number | null, title = "") => {
    const b = el("button", { type: "button", title }, label);
    if (n !== null) b.append(el("span", { class: "n", textContent: String(n) }));
    b.classList.toggle("off", n === null);
    b.setAttribute("aria-pressed", String(S.machine === value));
    b.addEventListener("click", () => {
      S.machine = value;
      renderHome();
    });
    return b;
  };
  bar.replaceChildren(
    button(null, t("machine.all"), S.sites.length),
    button("", t("machine.here"), count("")),
    ...S.machines.map((m) => button(m.name, m.name, m.state === "ok" ? count(m.name) : null, m.state === "ok" ? "" : machineText(m.name))));
}

/** A page's address to read; one only reached through this Space is named by its machine instead. */
const address = (s: Site) => (s.peer && s.url.startsWith(location.origin) ? s.id : short(s.url));

function card(s: Site, key: string): HTMLElement {
  const thumb = el("div", { class: "thumb" });
  const frame = el("iframe", { src: previewAt(s, s.current), loading: "lazy", tabIndex: -1, title: "" });
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("aria-hidden", "true");
  thumb.append(frame);
  thumbs.observe(thumb);
  const link = el("a", { class: "card-link", href: `#/p/${s.id}` });
  link.setAttribute("aria-label", t("card.open", { name: s.title || s.name }));
  const tags = el("span", { class: "card-tags" });
  if (s.peer) tags.append(el("span", { class: "sp-chip", textContent: s.peer }));
  if (s.visibility === "unlisted") tags.append(el("span", { class: "sp-chip", textContent: t("tag.unlisted") }));
  if (s.spa) tags.append(el("span", { class: "sp-chip", textContent: t("tag.spa") }));
  // The kind's tag, with its icon (web/kinds/<id>: tag, icon); a plain page has none.
  const kind = webKind(s.kind);
  if (kind.tag) {
    const chip = el("span", { class: "sp-chip kind-chip" });
    if (kind.icon) chip.append(icon(kind.icon));
    chip.append(t(kind.tag));
    tags.append(chip);
  }
  const browser = el("a", { class: "sp-icon-btn card-browser", href: s.url, target: "_blank", rel: "noopener", title: t("card.browser") }, icon(ICON_OPEN));
  browser.setAttribute("aria-label", t("card.browser"));
  const body = el("div", { class: "card-body" },
    el("div", { class: "card-title" }, el("b", { textContent: s.title || s.name }), tags),
    el("div", { class: "card-url", textContent: address(s) }),
    el("div", { class: "card-when sp-hint", textContent: `${t("card.updated", { when: ago(s.updatedAt) })} · ${t("card.versions", { n: s.versions })}` }));
  const li = el("li", { class: "sp-tile card" }, thumb, body, link, browser);
  li.dataset.key = key;
  return li;
}

// ---------------------------------------------------------------- the viewer

/** The page is still the one open. */
const open = (s: Site) => S.route.view === "page" && S.route.id === s.id;

async function openPage(s: Site) {
  try {
    const [v, c] = await Promise.all([
      api<{ versions: Version[] }>(`${siteApi(s)}/versions`),
      api<ChatState>(`${siteApi(s)}/chat`),
    ]);
    if (!open(s)) return;
    S.versions = v.versions;
    S.messages = c.messages;
    S.threads = c.threads;
    S.conversation = c.conversation;
    const r = S.messages.find((m) => m.status === "running");
    if (r && r.thread !== null) S.openThread = r.thread;
    syncFrame();
    render();
    openLive(s);
  } catch (e) {
    toast(t("toast.failed", { error: errorText(e) }), true);
  }
}

function openLive(s: Site) {
  closeLive();
  live = new EventSource(`${siteApi(s)}/live`);
  live.onmessage = (e) => {
    let ev: { type: string; message?: Message; site?: SentSite; name?: string; thread?: Thread; id?: number };
    try { ev = JSON.parse(e.data); } catch { return; }
    if (!open(s)) return;
    if (ev.type === "message" && ev.message) upsertMessage(ev.message);
    else if (ev.type === "thread" && ev.thread) upsertThread(ev.thread);
    else if (ev.type === "thread-gone" && typeof ev.id === "number") dropThread(ev.id);
    else if (ev.type === "site" && ev.site) void siteChanged(asSite(ev.site, s.peer, location.origin));
    else if (ev.type === "gone") void loadSites(s.peer).then(() => go("#/"));
  };
  // After a dropped connection (a restart), catch up on what was missed; EventSource reconnects by itself.
  live.onopen = () => void refreshChat(s);
}

function closeLive() {
  live?.close();
  live = null;
}

async function siteChanged(next: Site) {
  // A view that is edited takes a new version in itself; the one it just saved is on screen already.
  const sf = open(next) && S.previewVersion === null && mountKey ? S.surface : null;
  let taken: string | null = null;
  if (sf?.refresh) {
    taken = await sf.refresh(next.updatedAt).catch(() => "remount");
    if (S.surface !== sf || !open(next)) taken = null;
    else if (taken !== "remount") {
      mountKey = `${next.id}@${next.current}`;
      // One that kept its own board goes on with the pictures of the version that was from.
      if (taken !== "kept") shownVersion = next.current;
    }
  }
  const i = S.sites.findIndex((s) => s.id === next.id);
  const before = i >= 0 ? S.sites[i]!.current : null;
  if (i >= 0) S.sites[i] = next;
  else S.sites.unshift(next);
  try {
    const [v, c] = await Promise.all([
      api<{ versions: Version[] }>(`${siteApi(next)}/versions`),
      api<{ conversation: Conversation }>(`${siteApi(next)}/chat`),
    ]);
    if (!open(next)) return;
    S.versions = v.versions;
    S.conversation = c.conversation;
  } catch {
    // shown on the next change
  }
  // Another page was opened meanwhile: nothing here is about it.
  if (!open(next)) return;
  if (taken === "remount") reloadFrame();
  if (before !== null && before !== next.current && taken !== "own") {
    toast(t("toast.newVersion", { v: next.current }));
    if (S.previewVersion === null && taken === null) reloadFrame();
  }
  const s = site();
  if (s) renderViewer(s);
}
/** Draw the shown version again from scratch (a new version arrived, or the language changed). */
function reloadFrame() {
  mountKey = "";
}

// ---------------------------------------------------------------- the shown version, mounted by its kind

let mountKey = "";
/** The version the mounted view shows: an edited one moves on with its own saves. */
let shownVersion = 0;
/** What the last view was still saving when it went. */
let leaving: Promise<unknown> = Promise.resolve();
/** What the last surface saved, for the next mount of the same page and kind (a canvas keeps its place). */
let kept: { site: string; kind: string; state: unknown } | null = null;

function unmount() {
  if (S.surface) {
    const s = site();
    const state = S.surface.save?.();
    kept = s && state !== undefined ? { site: s.id, kind: S.kind, state } : kept;
    if (S.surface.settle) leaving = S.surface.settle();
    S.surface.destroy();
  }
  S.surface = null;
  S.kind = "page";
  mountKey = "";
  const host = $("surface");
  host.replaceChildren();
  host.className = "surface";
  framesLoading();
  $("select-tip").textContent = t("select.tip");
}

/** Show version v of a page with its kind's view; a kind with view data fetches it first. */
async function mountView(s: Site, v: number) {
  const key = `${s.id}@${v}`;
  if (mountKey === key) return;
  mountKey = key;
  // Nothing drawn by hand is lost to a view that read the page a moment too early.
  if (S.surface?.settle) await S.surface.settle();
  await leaving;
  if (mountKey !== key || !open(s)) return;
  const ver = S.versions.find((x) => x.num === v);
  let kindId = ver?.kind ?? (v === s.current ? s.kind : "page");
  let data: unknown = null;
  if (kindId !== "page") {
    try {
      const r = await api<{ kind: string; data: unknown }>(`${siteApi(s)}/view?v=${v}`);
      kindId = r.kind;
      data = r.data;
    } catch (e) {
      mountKey = "";
      toast(t("toast.failed", { error: errorText(e) }), true);
      return;
    }
    if (mountKey !== key || !open(s)) return;
  }
  const kind = webKind(kindId);
  unmount();
  mountKey = key;
  const old = v !== s.current;
  const file = (f: string) => f.split("/").map(encodeURIComponent).join("/");
  shownVersion = v;
  const editing = kind.editable && !old && !s.peer;
  const previous = kept && kept.site === s.id && kept.kind === kind.id ? kept.state : undefined;
  S.kind = kind.id;
  S.surface = kind.mount({
    host: $("surface"),
    site: s,
    version: v,
    old,
    readOnly: !!s.peer,
    data,
    previous,
    previewUrl: (f) => `${previewAt(s, editing ? shownVersion : v)}${file(f)}`,
    publicUrl: (f) => (old ? `${previewAt(s, v)}${file(f)}` : `${s.url}${file(f)}`),
    ...(editing ? { edit: editOf(s, kind.id) } : {}),
    sandbox: PREVIEW_SANDBOX,
    t,
    onError: (text) => toast(text, true),
    events: surfaceEvents,
  });
  $("select-tip").textContent = t(S.surface.tipKey);
  syncFrame();
  renderThreads();
}

/** Saving and reading a page that is changed by hand in its view. */
function editOf(s: Site, kind: string): MountContext["edit"] {
  return {
    async save({ base, apart, files }) {
      const form = new FormData();
      form.append("base", base);
      if (apart) form.append("apart", "1");
      for (const f of files) {
        form.append("file", f.body, f.path.split("/").pop()!);
        form.append("path", f.path);
      }
      try {
        const r = await api<{ site: SentSite; rev: string }>(`${siteApi(s)}/edit`, { method: "POST", body: form });
        if (open(s) && S.previewVersion === null) shownVersion = r.site.current;
        return { rev: r.rev, updatedAt: r.site.updatedAt };
      } catch (e) {
        if (e instanceof ApiError && e.code === "edit_conflict") return "conflict";
        throw e;
      }
    },
    async read(show) {
      const r = await api<{ version: number; kind: string; data: unknown }>(`${siteApi(s)}/view`);
      if (show && open(s) && S.previewVersion === null) shownVersion = r.version;
      return r.kind === kind ? r.data : null;
    },
  };
}

/** A new page of a kind that starts empty, opened at once. */
async function newBlank(kind: WebKind) {
  try {
    const form = new FormData();
    for (const [path, text] of Object.entries(kind.blank!())) {
      form.append("file", new Blob([text]), path);
      form.append("path", path);
    }
    form.append("hint", kind.id);
    const r = await api<{ site: Site }>("/api/pages/sites", { method: "POST", body: form });
    await loadSites();
    go(`#/p/${r.site.name}`);
  } catch (e) {
    toast(t("toast.failed", { error: errorText(e) }), true);
  }
}

function renderViewer(s: Site) {
  const url = $<HTMLAnchorElement>("v-url");
  url.href = s.url;
  url.textContent = address(s);
  url.title = s.url;
  $<HTMLAnchorElement>("v-open").href = s.url;
  // Another machine's page is only looked at here.
  for (const id of ["comment-mode", "page-ask", "v-update", "v-delete"]) $(id).hidden = !!s.peer;
  const v = S.previewVersion ?? s.current;
  $("v-ver").textContent = t("ver.button", { v });
  $("v-versions").classList.toggle("old", v !== s.current);
  $("v-versions").setAttribute("aria-expanded", String(S.historyOpen));
  $("old-bar").hidden = v === s.current;
  $("old-text").textContent = t("ver.showing", { v, c: s.current });
  void mountView(s, v);
  $("history").hidden = !S.historyOpen;
  if (S.historyOpen) renderVersions(s);
  renderThreads();
}

function renderVersions(s: Site) {
  const ul = $("versions");
  ul.replaceChildren(...S.versions.map((v) => {
    const title = el("div", { class: "v-title" }, el("b", { textContent: t("ver.version", { v: v.num }) }));
    if (v.current) title.append(el("span", { class: "sp-badge ok", textContent: t("ver.current") }));
    if (S.previewVersion === v.num) title.append(el("span", { class: "sp-chip", textContent: t("act.view") }));
    const from = v.origin?.spaceAgent ? t("ver.fromAgent", { agent: agentName(v.origin.spaceAgent) }) : v.origin?.claudeSession || v.origin?.codexThread ? t("ver.fromSession") : v.edited ? t("ver.byHand") : t("ver.fromUpload");
    const sub = el("div", { class: "sp-hint", textContent: `${ago(v.createdAt)} · ${t("ver.files", { n: v.files, size: size(v.bytes) })} · ${from}` });
    const text = el("div", { class: "v-text" }, title, sub);
    if (v.note) text.append(el("div", { class: "v-note", textContent: v.note }));
    const actions = el("div", { class: "v-actions" });
    const view = el("button", { class: "sp-btn sm", type: "button", textContent: t("act.view") });
    view.addEventListener("click", () => {
      S.previewVersion = v.num === s.current ? null : v.num;
      S.historyOpen = !phone();
      renderViewer(s);
    });
    actions.append(view);
    if (!v.current && !s.peer) {
      const rb = el("button", { class: "sp-btn sm", type: "button", textContent: t("act.rollback") });
      rb.addEventListener("click", () => void rollback(s, v.num));
      actions.append(rb);
    }
    return el("li", { class: "v-row" }, text, actions);
  }));
}

async function rollback(s: Site, v: number) {
  try {
    const r = await api<{ site: SentSite }>(siteApi(s), { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ current: v }) });
    toast(t("toast.rolledBack", { name: s.name, v }));
    // Drawn here, not left to the page's live event: one that came first found the old version still shown and left it.
    const next = asSite(r.site, s.peer, location.origin);
    const i = S.sites.findIndex((x) => x.id === next.id);
    if (i >= 0) S.sites[i] = next;
    if (!open(s)) return;
    S.previewVersion = null;
    reloadFrame();
    renderViewer(next);
  } catch (e) {
    toast(t("toast.failed", { error: errorText(e) }), true);
  }
}

async function removeSite(s: Site) {
  if (!(await confirmDialog(t("confirm.deleteTitle", { name: s.name }), t("confirm.delete")))) return;
  try {
    // Closed first, or the page's own "gone" event would answer too; a page that is still there goes on hearing its events.
    closeLive();
    const { kept } = await api<{ kept?: string[] }>(siteApi(s), { method: "DELETE" }).catch((e: unknown) => {
      if (open(s)) openLive(s);
      throw e;
    });
    if (kept?.length) toast(t("toast.deletedKept", { name: s.name, dir: kept.join(", ") }), true);
    else toast(t("toast.deleted", { name: s.name }));
    await loadSites();
    go("#/");
  } catch (e) {
    toast(t("toast.failed", { error: errorText(e) }), true);
  }
}

// ---------------------------------------------------------------- publishing

function renderNew() {
  const target = S.route.view === "new" ? S.route.target : undefined;
  $("new-title").textContent = target ? t("new.update", { name: target }) : t("new.title");
  $("new-sub").textContent = t("new.sub");
  $<HTMLAnchorElement>("new-back").href = target ? `#/p/${target}` : "#/";
  if (draft) paintDraft();
}

let pickTarget: string | undefined;
function pick(kind: "files" | "folder", target?: string) {
  pickTarget = target;
  const input = $<HTMLInputElement>(kind);
  input.value = "";
  input.click();
}

function fromInput(input: HTMLInputElement): Picked[] {
  return Array.from(input.files ?? [], (file) => ({ path: file.webkitRelativePath || file.name, file }));
}

async function fromDrop(dt: DataTransfer): Promise<Picked[]> {
  const entries = Array.from(dt.items, (i) => i.webkitGetAsEntry?.()).filter((e): e is FileSystemEntry => !!e);
  if (!entries.length) return Array.from(dt.files, (file) => ({ path: file.name, file }));
  const out: Picked[] = [];
  const walk = async (entry: FileSystemEntry, prefix: string): Promise<void> => {
    if (entry.isFile) {
      const file = await new Promise<File>((ok, no) => (entry as FileSystemFileEntry).file(ok, no));
      out.push({ path: prefix + entry.name, file });
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((ok, no) => reader.readEntries(ok, no));
        if (!batch.length) break;
        for (const e of batch) await walk(e, `${prefix}${entry.name}/`);
      }
    }
  };
  for (const e of entries) await walk(e, "");
  return out;
}

function setDraft(files: Picked[], target?: string) {
  files = files.filter((f) => !/(^|\/)\.DS_Store$/.test(f.path));
  if (!files.length) return;
  draft = { files, target };
  if (S.route.view !== "new" || S.route.target !== target) go(target ? `#/new/${target}` : "#/new");
  const first = files[0]!.path;
  $<HTMLInputElement>("name").value = target ?? slug(first.includes("/") ? first.split("/")[0]! : first);
  $<HTMLInputElement>("unlisted").checked = false;
  $<HTMLInputElement>("spa").checked = target ? !!S.sites.find((s) => s.id === target)?.spa : false;
  paintDraft();
  if (!target) $<HTMLInputElement>("name").focus();
}

function paintDraft() {
  if (!draft) return;
  const total = draft.files.reduce((s, f) => s + f.file.size, 0);
  $("drop-empty").hidden = true;
  $("draft").hidden = false;
  $("drop").classList.add("has-draft");
  $("draft-files").textContent = t("draft.summary", { n: draft.files.length, size: size(total) });
  $("name-field").hidden = !!draft.target;
  $("unlisted-row").hidden = !!draft.target;
  const ex = S.config.example || "";
  const at = ex.indexOf("name");
  $("addr-head").textContent = at >= 0 ? ex.slice(0, at).replace(/^https?:\/\//, "") : "";
  $("addr-tail").textContent = at >= 0 ? ex.slice(at + 4) : "";
}

function clearDraft() {
  draft = null;
  $("draft").hidden = true;
  $("drop-empty").hidden = false;
  $("drop").classList.remove("has-draft");
}

/** The hidden files and secrets the Space did not publish, the first few by name. */
function leftOut(paths: string[]): string {
  const names = paths.slice(0, 3).join(", ");
  return paths.length > 3 ? t("warn.leftOutMore", { names, n: paths.length - 3 }) : t("warn.leftOut", { names });
}

async function publish(ev: SubmitEvent) {
  ev.preventDefault();
  if (!draft) return;
  const btn = $<HTMLButtonElement>("publish");
  btn.disabled = true;
  btn.textContent = t("draft.publishing");
  try {
    const form = new FormData();
    for (const f of draft.files) {
      form.append("file", f.file, f.file.name);
      form.append("path", f.path);
    }
    form.append("spa", $<HTMLInputElement>("spa").checked ? "1" : "0");
    let path = "/api/pages/sites";
    let method = "POST";
    if (draft.target) {
      path = `/api/pages/sites/${draft.target}`;
      method = "PUT";
    } else {
      const unlisted = $<HTMLInputElement>("unlisted").checked;
      form.append("visibility", unlisted ? "unlisted" : "public");
      const name = $<HTMLInputElement>("name").value.trim();
      // A secret link takes the name as a hint; a public page gets exactly the name typed.
      form.append(unlisted ? "hint" : "name", name);
    }
    const r = await api<{ site: Site; warnings?: { code: string; text: string; paths?: string[] }[] }>(path, { method, body: form });
    clearDraft();
    const warned = r.warnings ?? [];
    // Published either way; a kind's warnings (a chart that cannot be drawn) say what will not show as meant.
    const first = warned[0];
    if (first) toast(t("toast.publishedWarn", { url: short(r.site.url), n: warned.length, first: first.code === "left_out" && first.paths ? leftOut(first.paths) : first.text }), true);
    else toast(t("toast.published", { url: short(r.site.url) }));
    await loadSites();
    go(`#/p/${r.site.name}`);
  } catch (e) {
    toast(t("toast.failed", { error: errorText(e) }), true);
  } finally {
    btn.disabled = false;
    btn.textContent = t("draft.publish");
  }
}

// ---------------------------------------------------------------- loading and wiring

/** One machine's pages, this one's without a name; the other machines' stay as they are. */
async function loadSites(peer?: string) {
  const r = await api<{ sites: SentSite[] }>(sitesApi(peer));
  setSites(peer, r.sites.map((s) => asSite(s, peer, location.origin)));
}

function setSites(peer: string | undefined, sites: Site[]) {
  S.sites = [...S.sites.filter((s) => s.peer !== peer), ...sites].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** The other machines' pages, each as it answers: a slow or missing one holds nothing up. */
async function loadMachines() {
  const { machines } = await api<{ machines: Machine[] }>("/api/pages/machines");
  // One that was listed before stays listed while it is asked again.
  const listed = new Set(S.machines.filter((m) => m.state === "ok").map((m) => m.name));
  S.machines = machines.map((m) => ({ name: m.name, state: m.state === "ok" && !listed.has(m.name) ? "loading" : m.state }));
  S.sites = S.sites.filter((s) => !s.peer || S.machines.some((m) => m.name === s.peer && m.state === "ok"));
  if (S.machine && !S.machines.some((m) => m.name === S.machine)) S.machine = null;
  settle();
  await Promise.all(machines.filter((m) => m.state === "ok").map(async ({ name }) => {
    const m = S.machines.find((x) => x.name === name)!;
    try {
      await loadSites(name);
      m.state = "ok";
    } catch (e) {
      m.state = e instanceof ApiError && e.status === 403 ? "refused" : "offline";
      setSites(name, []);
    }
    settle();
  }));
}

/** The list changed: a link to a page on another machine opens once that machine's pages are known. */
function settle() {
  if (S.route.view === "page" ? !site() : readRoute().view === "page") onRoute();
  else if (S.route.view === "home") renderHome();
}

for (const g of all(".langs")) {
  g.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("[data-lang]");
    if (!b) return;
    ui.lang = b.dataset.lang as Lang;
    saved.set("wpages.lang", ui.lang);
    paint();
  });
}
for (const b of all(".theme-btn")) {
  b.addEventListener("click", () => {
    ui.theme = ({ system: "light", light: "dark", dark: "system" } as const)[ui.theme];
    if (ui.theme === "system") delete root.dataset.theme;
    else root.dataset.theme = ui.theme;
    saved.set("wpages.theme", ui.theme);
    paintStatic();
    syncFrame();
  });
}
$<HTMLInputElement>("search").addEventListener("input", (e) => {
  query = (e.target as HTMLInputElement).value;
  renderHome();
});

$("new-blank").addEventListener("click", () => {
  const kind = WEB_KINDS.find((k) => k.blank);
  if (kind) void newBlank(kind);
});
$("v-copy").addEventListener("click", () => {
  const s = site();
  if (s) void copy(s.url);
});
$("v-versions").addEventListener("click", () => {
  S.historyOpen = !S.historyOpen;
  if (S.historyOpen) {
    S.listOpen = false;
    if (S.selecting) setSelecting(false);
  }
  const s = site();
  if (s) renderViewer(s);
});
$("history-close").addEventListener("click", () => {
  S.historyOpen = false;
  const s = site();
  if (s) renderViewer(s);
});
$("old-back").addEventListener("click", () => {
  S.previewVersion = null;
  const s = site();
  if (s) renderViewer(s);
});
$("v-update").addEventListener("click", () => {
  const s = site();
  if (s) pick("files", s.name);
});
$("v-delete").addEventListener("click", () => {
  const s = site();
  if (s) void removeSite(s);
});
$("comment-mode").addEventListener("click", () => setSelecting(!S.selecting));
$("page-ask").addEventListener("click", askPage);
$("list-toggle").addEventListener("click", () => {
  S.listOpen = !S.listOpen;
  if (S.listOpen) {
    S.historyOpen = false;
    if (S.selecting) setSelecting(false);
  }
  const s = site();
  if (s) renderViewer(s);
});
$("list-close").addEventListener("click", () => {
  S.listOpen = false;
  renderList();
  renderDock();
});
$<HTMLInputElement>("list-resolved").addEventListener("change", (e) => {
  S.showResolved = (e.target as HTMLInputElement).checked;
  renderList();
});
// C turns comment mode on and off, as in open-artifact's editors; not while typing.
document.addEventListener("keydown", (e) => {
  if (S.route.view !== "page" || e.metaKey || e.ctrlKey || e.altKey || (e.key !== "c" && e.key !== "C")) return;
  const tgt = e.target as HTMLElement | null;
  if (tgt && (tgt.closest("input, textarea, select, [contenteditable]") || tgt.isContentEditable)) return;
  e.preventDefault();
  setSelecting(!S.selecting);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !imeKey(e)) escape();
});

const drop = $("drop");
$("drop-empty").addEventListener("click", (e) => {
  if (!(e.target as HTMLElement).closest("button")) pick("files", S.route.view === "new" ? S.route.target : undefined);
});
$("pick-files").addEventListener("click", () => pick("files", S.route.view === "new" ? S.route.target : undefined));
$("pick-folder").addEventListener("click", () => pick("folder", S.route.view === "new" ? S.route.target : undefined));
for (const id of ["files", "folder"]) {
  $<HTMLInputElement>(id).addEventListener("change", (e) => setDraft(fromInput(e.target as HTMLInputElement), pickTarget));
}
drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", (e) => {
  e.preventDefault();
  drop.classList.remove("over");
  const target = S.route.view === "new" ? S.route.target : undefined;
  if (e.dataTransfer) void fromDrop(e.dataTransfer).then((f) => setDraft(f, target));
});
drop.addEventListener("keydown", (e) => {
  if ((e.key === "Enter" || e.key === " ") && e.target === drop && !draft) { e.preventDefault(); pick("files", S.route.view === "new" ? S.route.target : undefined); }
});
$("cancel").addEventListener("click", () => {
  const target = draft?.target;
  clearDraft();
  go(target ? `#/p/${target}` : "#/");
});
$("addr").addEventListener("click", () => $<HTMLInputElement>("name").focus());
$("draft").addEventListener("submit", (e) => void publish(e as SubmitEvent));
$<HTMLInputElement>("name").addEventListener("input", (e) => {
  const i = e.target as HTMLInputElement;
  const v = i.value.toLowerCase().replace(/[^a-z0-9-]/g, "");
  if (v !== i.value) i.value = v;
});
window.addEventListener("hashchange", onRoute);
// Home stays current while it is open: another tab or an agent may publish meanwhile.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && S.route.view === "home") void loadSites().then(renderHome).then(loadMachines).catch(() => {});
});

hooks.rerender = () => {
  const s = site();
  if (s) renderViewer(s);
};

paintStatic();
try {
  const [c] = await Promise.all([api<Config & { ok: true }>("/api/pages/config"), loadSites()]);
  S.config = c;
} catch (e) {
  toast(t("toast.failed", { error: errorText(e) }), true);
}
onRoute();
paint();
// A Space whose machines cannot be read still shows its own pages.
void loadMachines().catch(() => {});
