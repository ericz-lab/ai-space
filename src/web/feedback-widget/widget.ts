import type { DockAction } from "../dock/core.ts";
import { spaceDock } from "../dock/dock.ts";
import { imeKey } from "../ime-keys.ts";
import { base64Of, describe, pageTheme, type Picked } from "./capture.ts";
import { startFramed } from "./frame.ts";
import { type Key, type Lang, pageLang, tr } from "./i18n.ts";
import { createPicker } from "./picker.ts";
import css from "./widget.css";

/** Where this script came from, read while it runs for the first time: in a frame it asks that Space about the parent (frame.ts). */
const SCRIPT_ORIGIN = (() => {
  try {
    const src = (document.currentScript as HTMLScriptElement | null)?.src;
    return src ? new URL(src).origin : location.origin;
  } catch {
    return location.origin;
  }
})();

/**
 * The feedback button an app page loads with `/_space/feedback.js` (docs/feedback.md#the-button).
 * It asks `/_space/feedback/config` whether this app shows it; off, it adds nothing to the page.
 * On, it registers the "fix" action with the page's shared floating button (src/web/dock/, one
 * button for every widget: Fix this alone is the button, beside the assistant it is a satellite);
 * a click or Alt+Shift+F opens a card, in its own closed shadow root: a sentence, picked
 * elements, a screenshot or a picture, "fix now" or "fix later", the machine the fix runs on (when
 * the space has peers), the model it runs on (what that machine offers), and the page's context
 * shown in one grey line. Everything is sent to `/_space/feedback` on the page's own origin; the
 * router names the app. Colours and language follow the page.
 */

type ModelOption = { value: string; runtime: string; tier: string; model: string };
type Config = {
  ok: boolean;
  enabled: boolean;
  mode?: "auto" | "later";
  errors?: boolean;
  app?: { name: string; title: string; zh: string };
  client?: { kind: string; en: string; zh: string };
  shortcut?: string;
  /** Where the fix may run, sent only when the space has peers: "" is the space itself. */
  machine?: string;
  machines?: { value: string; label: string }[];
  /** Settings' model, and the models each machine offers ("" is the space itself); absent from an older space. */
  model?: string;
  models?: Record<string, ModelOption[]>;
};
type Recent = { id: number; text: string; status: string; todoId: number | null; todoUrl: string | null; orderUrl?: string | null };
type Image = { name: string; type: string; data: string; bytes: number };

const BASE = "/_space/feedback";
const MAX_IMAGE = 3 * 1024 * 1024;

const ICONS = {
  // A speech bubble with a small wrench.
  fab: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11.5a7.5 7.5 0 0 1-11 6.6L4 19.5l1.4-4.3A7.5 7.5 0 1 1 20 11.5Z"/><path d="M13.6 9.1a1.9 1.9 0 0 0-2.5 2.5l-2 2 .9.9 2-2a1.9 1.9 0 0 0 2.5-2.5l-1 1-.9-.9 1-1Z"/></svg>',
  close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>',
  pick: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="7"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/></svg>',
  shot: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h3l1.6-2.4h6.8L17 8h3v11H4Z"/><circle cx="12" cy="13" r="3.4"/></svg>',
  attach: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m20 11.5-7.6 7.6a4.6 4.6 0 0 1-6.5-6.5l8-8a3.1 3.1 0 0 1 4.4 4.4l-8 8a1.5 1.5 0 0 1-2.2-2.2l7.3-7.3"/></svg>',
  x: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7 7 17"/></svg>',
  check: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m8 12.5 2.7 2.7L16.5 9"/></svg>',
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: (Node | string | null | false)[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") e.className = String(v);
    else if (k === "html") e.innerHTML = String(v); // only the static icons above
    else if (k.startsWith("on") && typeof v === "function") e.addEventListener(k.slice(2), v as EventListener);
    else e.setAttribute(k, v === true ? "" : String(v));
  }
  for (const k of kids) if (k !== null && k !== false) e.append(k);
  return e;
}

function start(): void {
  const w = window as Window & { __spaceFeedback?: boolean };
  if (w.__spaceFeedback) return;
  w.__spaceFeedback = true;
  // In a frame there is no button: only picking for the Develop page's Preview tab, once it proves itself.
  if (window.top !== window) return startFramed(SCRIPT_ORIGIN);

  // Script errors from now on, kept until the person sends (only when Settings lets them go).
  const errors: string[] = [];
  const keep = (s: string) => {
    errors.push(s.slice(0, 300));
    if (errors.length > 10) errors.shift();
  };
  window.addEventListener("error", (e) => {
    if (e.message) keep(`${e.message}${e.filename ? ` (${e.filename.replace(location.origin, "")}:${e.lineno})` : ""}`);
  });
  window.addEventListener("unhandledrejection", (e) => {
    const r = e.reason as { message?: string } | string | undefined;
    keep(`Unhandled rejection: ${typeof r === "string" ? r : r?.message ?? String(r)}`);
  });

  fetch(`${BASE}/config`, { credentials: "same-origin", headers: { accept: "application/json" } })
    .then((r) => (r.ok ? (r.json() as Promise<Config>) : null))
    .then((cfg) => {
      if (cfg?.ok && cfg.enabled && cfg.app) mount(cfg, errors);
    })
    .catch(() => {
      /* no router, an older Space or the page's own rules: no button */
    });
}

function mount(cfg: Config, errors: string[]): void {
  const app = cfg.app!;
  const HIDE_KEY = `space-feedback.hidden.${app.name}`;
  const MACHINE_KEY = `space-feedback.machine.${app.name}`;
  const MODEL_KEY = `space-feedback.model.${app.name}`;
  const store = {
    get: (s: Storage | undefined, k: string) => {
      try { return s?.getItem(k) ?? null; } catch { return null; }
    },
    set: (s: Storage | undefined, k: string, v: string | null) => {
      try { if (v === null) s?.removeItem(k); else s?.setItem(k, v); } catch { /* blocked */ }
    },
  };
  const local = (() => { try { return window.localStorage; } catch { return undefined; } })();
  const session = (() => { try { return window.sessionStorage; } catch { return undefined; } })();

  const host = document.createElement("space-feedback");
  host.style.cssText = "all: initial; position: fixed; z-index: 2147483000; inset: 0; pointer-events: none;";
  const shadow = host.attachShadow({ mode: "closed" });
  shadow.append(el("style", {}, css));
  const root = el("div", { class: "root" });
  shadow.append(root);
  (document.body ?? document.documentElement).append(host);

  let lang: Lang = pageLang(document);
  const t = (k: Key, vars?: Record<string, string | number>) => tr(lang, k, vars);
  const coarse = () => window.matchMedia?.("(pointer: coarse)").matches ?? false;
  const narrow = () => window.innerWidth <= 520;

  // ---- state
  let open = false;
  let sending = false;
  let mode: "now" | "later" = cfg.mode === "later" ? "later" : "now";
  let picked: Picked[] = [];
  let images: Image[] = [];
  let message: { text: string; ok?: boolean } | null = null;
  let sent: { todoId: number | null; todoUrl: string | null; later: boolean } | null = null;
  let recent: Recent[] = [];
  let hidden = store.get(session, HIDE_KEY) === "1";
  // The machine the fix runs on: the last one picked for this app while the space still has it, else the space's default.
  const machines = cfg.machines && cfg.machines.length > 1 ? cfg.machines : [];
  let machine: string | null = machines.length
    ? (() => {
        const kept = store.get(local, MACHINE_KEY);
        return kept !== null && machines.some((m) => m.value === kept) ? kept : cfg.machine ?? "";
      })()
    : null;
  // The model, among what that machine offers: the last one picked for this app while that machine
  // has it, else Settings' model while it has that, else its default (""); null when nothing is known.
  const modelsOn = () => cfg.models?.[machine ?? ""] ?? [];
  const pickModel = (): string | null => {
    const list = modelsOn();
    if (!list.length) return null;
    const offered = (v: string | null | undefined): v is string => typeof v === "string" && (v === "" || list.some((o) => o.value === v));
    const kept = store.get(local, MODEL_KEY);
    return offered(kept) ? kept : cfg.model && offered(cfg.model) ? cfg.model : "";
  };
  let model = pickModel();

  // ---- the button: the page's shared dock draws it (its spot stays under `space-feedback.pos.<app>`)
  const dock = spaceDock();
  const size = () => (coarse() ? 44 : 36);
  const margin = () => (coarse() ? 20 : 16);

  // ---- the card
  const card = el("div", { class: "card", role: "dialog", "aria-modal": "false" });
  root.append(card);
  const textarea = el("textarea", { rows: 3, maxlength: 4000 });
  const file = el("input", { type: "file", accept: "image/png,image/jpeg,image/webp", hidden: true });

  const canCapture = () => !coarse() && !!navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === "function";

  /** The grey footer: app and theme on one line, page and client on the next. */
  const contextFoot = () => {
    const theme = pageTheme(document, window);
    const client = cfg.client ? (lang === "zh" ? cfg.client.zh : cfg.client.en) : "";
    const page = `${location.pathname}${location.search}`;
    const meta = el(
      "ul",
      { class: "meta" },
      el("li", {}, lang === "zh" ? app.zh : app.title),
      el("li", {}, t(theme)),
      el("li", { title: page }, page.length > 60 ? `${page.slice(0, 59)}…` : page),
      el("li", {}, client),
    );
    return el("div", { class: "foot" }, meta, el("button", { class: "link", type: "button", onclick: () => hideHere() }, t("hide")));
  };

  const placeCard = () => {
    root.classList.toggle("sheet", narrow());
    if (narrow()) { card.style.cssText = ""; return; }
    const a = dock.anchor();
    const p = a ?? { right: margin(), bottom: margin() };
    const s = a?.size ?? size();
    const cw = Math.min(320, window.innerWidth - 16);
    const ch = card.offsetHeight || 300;
    // Above the button when there is room, else below; aligned to the button's side.
    const btnTop = window.innerHeight - p.bottom - s;
    const above = btnTop - 8 >= ch + 8;
    const top = above ? btnTop - 8 - ch : Math.min(window.innerHeight - ch - 8, window.innerHeight - p.bottom + 8);
    let left = window.innerWidth - p.right - cw;
    left = Math.max(8, Math.min(window.innerWidth - cw - 8, left));
    card.style.cssText = `left:${left}px; top:${Math.max(8, top)}px;`;
  };

  const render = () => {
    const hadFocus = shadow.activeElement === textarea;
    root.dataset.theme = pageTheme(document, window);
    root.classList.toggle("coarse", coarse());
    dock.update();
    card.hidden = !open || picker.active;
    card.setAttribute("aria-label", t("title"));
    card.replaceChildren();
    picker.draw();
    if (!open || picker.active) return;
    textarea.placeholder = t("placeholder");
    textarea.setAttribute("aria-label", t("placeholder"));
    const head = el("div", { class: "head" }, el("b", {}, t("title")), el("button", { class: "icon-btn", type: "button", "aria-label": t("close"), title: t("close"), html: ICONS.close, onclick: () => close() }));
    const body = el("div", { class: "body" });
    if (sent) {
      const label = sent.todoId ? t("saved", { n: sent.todoId }) : t("savedPlain");
      body.append(
        el("p", { class: "note", role: "status" }, el("span", { class: "ok", html: ICONS.check }), el("span", {}, `${label} · ${t(sent.later ? "fixLater" : "fixingNow")}`), sent.todoUrl ? el("a", { class: "link", href: sent.todoUrl, target: "_blank", rel: "noopener" }, t("open")) : null),
      );
      renderRecent(body);
      card.append(head, body, contextFoot());
      placeCard();
      return;
    }
    const tool = (icon: string, label: string, onclick: () => void) => {
      const b = el("button", { class: "ghost", type: "button", html: icon, onclick });
      b.append(label);
      return b;
    };
    const tools = el(
      "div",
      { class: "tools" },
      tool(ICONS.pick, t("pick"), () => startPick()),
      canCapture() ? tool(ICONS.shot, t("shot"), () => void screenshot()) : null,
      tool(ICONS.attach, t("attach"), () => file.click()),
    );
    const chips = el("div", { class: "chips" });
    picked.forEach((p, i) => chips.append(chip(p.selector, () => { picked.splice(i, 1); render(); })));
    images.forEach((img, i) => chips.append(chip(`${img.name} · ${Math.max(1, Math.round(img.bytes / 1024))} KB`, () => { images.splice(i, 1); render(); })));
    const seg = el(
      "div",
      { class: "seg", role: "group", "aria-label": t("mode") },
      el("button", { type: "button", "aria-pressed": String(mode === "now"), onclick: () => { mode = "now"; render(); } }, t("now")),
      el("button", { type: "button", "aria-pressed": String(mode === "later"), onclick: () => { mode = "later"; render(); } }, t("later")),
    );
    const where = machine === null
      ? null
      : (() => {
          // Another machine offers other models: the model menu follows.
          const select = el("select", { "aria-label": t("machine"), onchange: (e: Event) => { machine = (e.target as HTMLSelectElement).value; store.set(local, MACHINE_KEY, machine); model = pickModel(); render(); } });
          for (const m of machines) {
            const o = el("option", { value: m.value }, m.value ? m.label : t("thisMachine", { name: m.label }));
            o.selected = m.value === machine;
            select.append(o);
          }
          return el("label", { class: "machine" }, el("span", {}, t("machine")), select);
        })();
    const which = model === null
      ? null
      : (() => {
          const select = el("select", { "aria-label": t("model"), onchange: (e: Event) => { model = (e.target as HTMLSelectElement).value; store.set(local, MODEL_KEY, model); } });
          for (const m of [{ value: "", label: t("defaultModel") }, ...modelsOn().map((o) => ({ value: o.value, label: `${o.runtime} · ${t(`tier.${o.tier}` as Key)} · ${o.model}` }))]) {
            const o = el("option", { value: m.value }, m.label);
            o.selected = m.value === model;
            select.append(o);
          }
          return el("label", { class: "machine" }, el("span", {}, t("model")), select);
        })();
    const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
    const send = el("button", { class: "primary", type: "button", disabled: sending, onclick: () => void submit() }, sending ? t("sending") : t("send"));
    const parts: (Node | null)[] = [
      textarea,
      tools,
      file,
      picked.length || images.length ? chips : null,
      seg,
      where || which ? el("div", { class: "pickers" }, where, which) : null,
      el("div", { class: "send-row" }, coarse() ? null : el("kbd", {}, isMac ? "⌘ Enter" : "Ctrl+Enter"), send),
      message ? el("p", { class: `note${message.ok ? "" : " err"}`, role: message.ok ? "status" : "alert" }, message.text) : null,
    ];
    body.append(...parts.filter((p): p is Node => p !== null));
    renderRecent(body);
    card.append(head, body, contextFoot());
    placeCard();
    if (hadFocus) textarea.focus();
  };

  const chip = (label: string, remove: () => void) =>
    el("span", { class: "chip", title: label }, el("span", {}, label), el("button", { class: "icon-btn", type: "button", "aria-label": t("remove", { name: label }), html: ICONS.x, onclick: remove }));

  const renderRecent = (into: HTMLElement) => {
    const items = recent.slice(0, 3);
    if (!items.length) return;
    const list = el("ul", { class: "recent" });
    for (const r of items) {
      const kids = [el("span", { class: "recent-id" }, r.todoId ? `#${r.todoId}` : "·"), el("span", { class: "recent-t", title: r.text }, r.text), el("span", { class: "badge", "data-s": r.status }, t(`status.${r.status}` as Key))];
      // A fix on a peer has an ai-todo task; one on the app's own machine is an order in the panel.
      const href = r.todoUrl ?? r.orderUrl;
      list.append(el("li", {}, href ? el("a", { class: "recent-row", href, target: "_blank", rel: "noopener" }, ...kids) : el("div", { class: "recent-row" }, ...kids)));
    }
    into.append(el("p", { class: "recent-h" }, t("recent")), list);
  };

  // ---- picking (picker.ts, shared with the framed mode in frame.ts)
  const picker = createPicker({
    root,
    host,
    words: () => ({ click: t("pickClick"), tap: t("pickTap"), toCancel: t("toCancel"), cancel: t("cancel") }),
    coarse,
    onPick: (hit) => {
      if (picked.length >= 5) message = { text: t("maxElements") };
      else picked.push(describe(hit));
    },
    onStop: () => {
      render();
      textarea.focus();
    },
  });
  const startPick = () => {
    picker.start();
    render();
  };

  // ---- pictures
  // Pictures still being read count too: one paste can bring several at once.
  let reading = 0;
  const addImage = (blob: Blob, name: string) => {
    if (images.length + reading >= 2) { message = { text: t("maxImages") }; render(); return; }
    if (blob.size > MAX_IMAGE) { message = { text: t("imageTooLarge") }; render(); return; }
    message = null;
    const reader = new FileReader();
    reading++;
    reader.onloadend = () => { reading--; };
    reader.onload = () => {
      const { data, bytes } = base64Of(String(reader.result));
      images.push({ name, type: blob.type, data, bytes });
      render();
    };
    reader.readAsDataURL(blob);
  };
  file.addEventListener("change", () => {
    const f = file.files?.[0];
    if (f) addImage(f, f.name);
    file.value = "";
  });
  textarea.addEventListener("paste", (e) => {
    for (const item of e.clipboardData?.items ?? []) {
      if (item.kind === "file" && /^image\//.test(item.type)) {
        const f = item.getAsFile();
        if (f) { e.preventDefault(); addImage(f, f.name || "pasted.png"); }
      }
    }
  });
  /** One frame of this tab (the browser asks which surface to share), with the card out of the way. */
  const screenshot = async () => {
    let stream: MediaStream | undefined;
    root.style.visibility = "hidden";
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: { displaySurface: "browser" }, audio: false, preferCurrentTab: true, selfBrowserSurface: "include" } as DisplayMediaStreamOptions);
      const video = document.createElement("video");
      video.muted = true;
      video.srcObject = stream;
      await video.play();
      await new Promise((r) => setTimeout(r, 250));
      const scale = Math.min(1, 1600 / (video.videoWidth || 1600));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round((video.videoWidth || 1) * scale);
      canvas.height = Math.round((video.videoHeight || 1) * scale);
      canvas.getContext("2d")!.drawImage(video, 0, 0, canvas.width, canvas.height);
      const png = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/png"));
      const blob = png && png.size <= MAX_IMAGE ? png : await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", 0.85));
      if (blob) addImage(blob, `screenshot.${blob.type === "image/png" ? "png" : "jpg"}`);
    } catch {
      message = { text: t("shotCancelled") };
    } finally {
      stream?.getTracks().forEach((tr) => tr.stop());
      root.style.visibility = "";
      render();
    }
  };

  // ---- open, close, hide
  const loadRecent = () =>
    fetch(`${BASE}/recent`, { credentials: "same-origin", headers: { accept: "application/json" } })
      .then((r) => (r.ok ? (r.json() as Promise<{ items?: Recent[] }>) : null))
      .then((d) => { recent = d?.items ?? []; if (open) render(); })
      .catch(() => {});
  const openCard = () => {
    open = true;
    hidden = false;
    store.set(session, HIDE_KEY, null);
    sent = null;
    render();
    void loadRecent();
    textarea.focus();
  };
  /** Closes the card; the keyboard goes back to the button unless another panel is taking over. */
  const close = (focusButton = true) => {
    open = false;
    if (picker.active) picker.stop();
    render();
    if (focusButton) dock.focus();
  };
  // Through the dock, so opening the card closes another widget's panel (one at a time).
  const toggle = () => dock.toggle("fix");
  const hideHere = () => {
    hidden = true;
    store.set(session, HIDE_KEY, "1");
    close();
  };
  const action: DockAction = {
    id: "fix",
    icon: ICONS.fab,
    label: () => t("title"),
    shortcut: "Alt+Shift+F",
    priority: 10,
    open: () => openCard(),
    close: () => close(false),
    isOpen: () => open,
    hidden: () => hidden && !open,
    hidesDock: () => picker.active,
    moved: () => { if (open) placeCard(); },
  };

  // ---- send
  const submit = async () => {
    if (sending) return;
    const text = textarea.value.trim();
    if (!text) { message = { text: t("empty") }; render(); textarea.focus(); return; }
    sending = true;
    message = null;
    render();
    const vp = { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio || 1 };
    const body = {
      text,
      mode,
      ...(machine !== null ? { machine } : {}),
      ...(model !== null ? { model } : {}),
      context: {
        url: location.href,
        title: document.title,
        viewport: vp,
        touch: coarse(),
        theme: pageTheme(document, window),
        lang: document.documentElement.lang || lang,
        elements: picked,
        errors: cfg.errors ? errors.slice() : [],
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
      images: images.map((i) => ({ name: i.name, type: i.type, data: i.data })),
    };
    try {
      const r = await fetch(BASE, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body) });
      const d = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string; todoId?: number | null; todoUrl?: string | null; status?: string };
      if (!r.ok || !d.ok) {
        message = { text: r.status === 403 ? t("errOff") : r.status === 413 ? t("errTooLarge") : r.status === 429 ? t("errTooMany") : t("errGeneric", { msg: d.error ?? `HTTP ${r.status}` }) };
        return;
      }
      sent = { todoId: d.todoId ?? null, todoUrl: d.todoUrl ?? null, later: d.status === "later" };
      textarea.value = "";
      picked = [];
      images = [];
      void loadRecent();
      // By now the person may be typing in the page: the keyboard goes to the button only from the card.
      setTimeout(() => { if (sent && open) close(card.contains(shadow.activeElement)); }, 4000);
    } catch {
      message = { text: t("errNetwork") };
    } finally {
      sending = false;
      render();
    }
  };
  textarea.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !imeKey(e)) { e.preventDefault(); void submit(); }
  });

  // ---- keys: Alt+Shift+F anywhere (by the physical key, so a Mac's Option layer does not matter); Esc closes.
  window.addEventListener("keydown", (e) => {
    if (e.code === "KeyF" && e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && !imeKey(e)) {
      e.preventDefault();
      e.stopPropagation();
      toggle();
      return;
    }
    if (e.key === "Escape" && (open || picker.active) && !imeKey(e)) {
      e.preventDefault();
      if (picker.active) picker.stop();
      else dock.close("fix");
      if (!open) dock.focus();
    }
  }, true);

  // ---- follow the page: theme, language, size, full screen
  let seen = "";
  const refresh = () => {
    lang = pageLang(document);
    const now = `${lang}|${pageTheme(document, window)}|${Boolean(document.fullscreenElement)}`;
    if (now === seen) return;
    seen = now;
    render();
  };
  const watch = new MutationObserver(refresh);
  watch.observe(document.documentElement, { attributes: true, attributeFilter: ["lang", "data-theme", "class", "data-color-scheme", "data-mode"] });
  if (document.body) watch.observe(document.body, { attributes: true, attributeFilter: ["data-theme", "class"] });
  window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener?.("change", refresh);
  window.addEventListener("resize", () => { if (open) placeCard(); });
  document.addEventListener("fullscreenchange", refresh);

  refresh();
  dock.register(action, { app: app.name });
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
else start();
