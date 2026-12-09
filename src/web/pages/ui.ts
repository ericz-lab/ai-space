// Helpers every part of the app page uses: elements, icons, the API, words, toasts, dialogs.
import { isKey, translate, type Key, type Lang } from "./i18n.ts";

export type Theme = "system" | "light" | "dark";

export const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
export const all = <T extends HTMLElement = HTMLElement>(sel: string) => Array.from(document.querySelectorAll<T>(sel));
export const root = document.documentElement;
export const saved = {
  get(k: string): string | null {
    try { return localStorage.getItem(k); } catch { return null; }
  },
  set(k: string, v: string | null) {
    try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* private mode: lasts this visit */ }
  },
};

/** The page's language and theme. */
export const ui: { lang: Lang; theme: Theme } = {
  lang: root.lang.startsWith("zh") ? "zh" : "en",
  theme: (root.dataset.theme as Theme | undefined) ?? "system",
};
export const t = (k: Key | (string & {}), vars?: Record<string, string | number>) => translate(ui.lang, k, vars);

export class ApiError extends Error {
  constructor(readonly code: string, readonly detail?: string) { super(code); }
}

export function errorText(e: unknown): string {
  const code = e instanceof ApiError ? e.code : "network";
  const k = `err.${code}`;
  return isKey(k) ? t(k) : code;
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch {
    throw new ApiError("network");
  }
  const body = (await res.json().catch(() => ({ ok: false, error: "internal" }))) as T & { ok: boolean; error?: string; detail?: string };
  if (!res.ok || !body.ok) throw new ApiError(body.error || "internal", body.detail);
  return body;
}

export function size(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

export function ago(iso: string): string {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 60) return t("time.now");
  if (s < 3600) return t("time.min", { n: Math.floor(s / 60) });
  if (s < 86400) return t("time.hour", { n: Math.floor(s / 3600) });
  if (s < 86400 * 30) return t("time.day", { n: Math.floor(s / 86400) });
  return new Date(iso).toLocaleDateString(ui.lang === "zh" ? "zh-CN" : "en");
}

export function slug(s: string): string {
  const base = s.replace(/\.(html?|zip)$/i, "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return base.slice(0, 40).replace(/-+$/, "") || "page";
}

export const short = (url: string) => url.replace(/^https?:\/\//, "").replace(/\/$/, "");

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { class?: string } = {}, ...kids: (Node | string | null)[]) {
  const e = document.createElement(tag);
  const { class: cls, ...rest } = props;
  if (cls) e.className = cls;
  Object.assign(e, rest);
  for (const k of kids) if (k !== null) e.append(k);
  return e;
}

export function icon(path: string): SVGSVGElement {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 24 24");
  s.setAttribute("class", "ic");
  s.setAttribute("aria-hidden", "true");
  s.innerHTML = path;
  return s;
}

export const ICON_OPEN = '<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>';
export const ICON_X = '<path d="M6 6l12 12M18 6 6 18"/>';
export const ICON_COMMENT = '<path d="M5.5 4.5h13A2.5 2.5 0 0 1 21 7v8a2.5 2.5 0 0 1-2.5 2.5H13L8.5 21v-3.5h-3A2.5 2.5 0 0 1 3 15V7a2.5 2.5 0 0 1 2.5-2.5Z"/>';

let toastTimer = 0;
export function toast(text: string, err = false, action?: { label: string; run: () => void }) {
  const box = $("toast");
  $("toast-text").textContent = text;
  box.querySelector(".toast-act")?.remove();
  if (action) {
    const b = el("button", { type: "button", class: "sp-btn ghost sm toast-act", textContent: action.label });
    b.addEventListener("click", () => {
      box.classList.remove("show");
      action.run();
    });
    box.append(b);
  }
  box.classList.toggle("err", err);
  box.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => box.classList.remove("show"), err ? 6000 : 4000);
}

export async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = el("textarea", { value: text });
    document.body.append(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
  toast(t("toast.copied"));
}

export function confirmDialog(title: string, text: string): Promise<boolean> {
  const d = $<HTMLDialogElement>("confirm");
  $("confirm-title").textContent = title;
  $("confirm-text").textContent = text;
  d.returnValue = "";
  d.showModal();
  return new Promise((ok) => d.addEventListener("close", () => ok(d.returnValue === "ok"), { once: true }));
}


export function agentName(id: string | null): string {
  if (!id) return "";
  if (id === "wpages/editor") return ui.lang === "zh" ? "W-Pages 网页编辑" : "W-Pages Editor";
  return id;
}
