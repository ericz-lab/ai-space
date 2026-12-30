/**
 * The assistant widget's rules that need no browser (docs/assistant.md#the-widget): what the
 * Space's answers say, the conversation's page context, drafts, image limits, the machine and model
 * menu, dictation into the box, and the chat request. Tested in rules.test.ts.
 */
import { offlineLast } from "../offline-last.ts";
import { isFields } from "../../space/decode.ts";
import { GATEWAY_RUNTIME, gatewayModelName, gatewayModelOf } from "../../space/runtimes/gateway-models.ts";
import { MAX_CHAT_IMAGE_BYTES, MAX_CHAT_IMAGES, MAX_CHAT_IMAGES_BYTES, CHAT_IMAGE_TYPES } from "../../space/agents/images.ts";

type Fields = Record<string, unknown>;
const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const obj = (v: unknown): Fields => (isFields(v) ? v : {});

// ---------------------------------------------------------------- the Space's answers

export type Preset = { label: string; prompt: string; send: boolean; i18n?: Record<string, { label?: string; prompt?: string }> };
export type SpeechState = { available: boolean; reason?: string };
export type Speech = { live: SpeechState; transcribe: SpeechState };
export type AssistantConfig = {
  enabled: boolean;
  app: { name: string; title: string; zh?: string };
  agent: { id: string; title: string; avatar?: string; i18n?: Record<string, { title?: string }> };
  placement: "launcher" | "inline";
  presets: Preset[];
  permission: string;
  speech: Speech;
};

const speechState = (v: unknown): SpeechState => {
  const o = obj(v);
  return { available: o.available === true, ...(typeof o.reason === "string" ? { reason: o.reason } : {}) };
};

export const parseSpeech = (v: unknown): Speech => ({ live: speechState(obj(v).live), transcribe: speechState(obj(v).transcribe) });

/** A manifest's translations by language tag, only the string fields named. */
function texts(raw: Fields, keys: string[]): Record<string, Record<string, string>> {
  return Object.fromEntries(Object.entries(raw).flatMap(([lang, v]) => {
    const f = obj(v);
    const kept = Object.fromEntries(keys.flatMap((k) => (typeof f[k] === "string" && f[k] ? [[k, f[k]]] : [])));
    return Object.keys(kept).length ? [[lang, kept]] : [];
  }));
}

/** The agent's title and the presets in the page's language: the manifest's translation, else as written. */
export function localizeConfig(c: AssistantConfig, lang: string): { title: string; presets: { label: string; prompt: string; send: boolean }[] } {
  return {
    title: c.agent.i18n?.[lang]?.title || c.agent.title,
    presets: c.presets.map((p) => ({ label: p.i18n?.[lang]?.label || p.label, prompt: p.i18n?.[lang]?.prompt || p.prompt, send: p.send })),
  };
}

/** `GET /_space/assistant/config`, read leniently: null when it is not an answer that turns the widget on. */
export function parseConfig(raw: unknown): AssistantConfig | null {
  const o = obj(raw);
  if (o.ok !== true || o.enabled !== true) return null;
  const app = isFields(o.app) ? o.app : typeof o.app === "string" ? { name: o.app } : {};
  const agent = obj(o.agent);
  const appName = str(app.name);
  if (!appName) return null;
  return {
    enabled: true,
    app: { name: appName, title: str(app.title, appName), ...(typeof app.zh === "string" ? { zh: app.zh } : {}) },
    agent: {
      id: str(agent.id, `${appName}/${str(agent.name)}`),
      title: str(agent.title, str(app.title, appName)),
      ...(typeof agent.avatar === "string" && agent.avatar ? { avatar: agent.avatar } : {}),
      ...(isFields(agent.i18n) ? { i18n: texts(agent.i18n, ["title"]) } : {}),
    },
    placement: o.placement === "inline" ? "inline" : "launcher",
    presets: list(o.presets).flatMap((p) => {
      const f = obj(p);
      const label = str(f.label).trim();
      const prompt = str(f.prompt).trim();
      return label && prompt ? [{ label, prompt, send: f.send === true, ...(isFields(f.i18n) ? { i18n: texts(f.i18n, ["label", "prompt"]) } : {}) }] : [];
    }).slice(0, 8),
    permission: str(o.permission),
    speech: parseSpeech(o.speech),
  };
}

export type ModelOpt = { value: string; runtime: string; tier: string; model: string; images: boolean; unavailable?: string; /** A model of the machine's model gateway: whose it is. */ vendor?: string };
export type MachineOpt = {
  machine: string;
  name: string;
  local: boolean;
  online: boolean;
  reason?: string;
  runtime: string;
  default: { runtime: string; model?: string; source: string };
  models: ModelOpt[] | null;
};
export type Effective = { machine: string; runtime: string; model: string; source: string; fallback?: { machine: string; model: string; reason: string } };
export type AssistantOptions = { machines: MachineOpt[]; choice: { machine: string; model: string } | null; effective: Effective };

/** `GET /_space/assistant/options` (and `PUT …/choice`'s answer), docs/assistant.md#choices-and-options; null when it is not one. */
export function parseOptions(raw: unknown): AssistantOptions | null {
  const o = obj(raw);
  if (o.ok === false || !Array.isArray(o.machines)) return null;
  const machines = o.machines.flatMap((m): MachineOpt[] => {
    const f = obj(m);
    if (typeof f.machine !== "string") return [];
    const d = obj(f.default);
    const models = Array.isArray(f.models)
      ? f.models.flatMap((x): ModelOpt[] => {
          const g = obj(x);
          const value = str(g.value);
          if (!value) return [];
          return [{ value, runtime: str(g.runtime, value.split("/")[0]), tier: str(g.tier), model: str(g.model), images: g.images === true, ...(typeof g.unavailable === "string" ? { unavailable: g.unavailable } : {}) }];
        })
      : null;
    // The gateway's own models are picks like any (docs/model-gateway.md#in-a-conversation); Claude Code runs them, and takes images.
    const gateway = list(obj(f.gateway).models).flatMap((x): ModelOpt[] => {
      const g = obj(x);
      const id = gatewayModelOf(str(g.value));
      return id ? [{ value: str(g.value), runtime: GATEWAY_RUNTIME, tier: "", model: gatewayModelName(id), images: true, vendor: str(g.vendor) }] : [];
    });
    return [{
      machine: f.machine,
      name: str(f.name, f.machine || "this"),
      local: f.local === true || f.machine === "",
      online: f.online !== false,
      ...(typeof f.reason === "string" ? { reason: f.reason } : {}),
      runtime: str(f.runtime),
      default: { runtime: str(d.runtime, str(f.runtime)), ...(typeof d.model === "string" ? { model: d.model } : {}), source: str(d.source, "default") },
      models: models || gateway.length ? [...(models ?? []), ...gateway] : null,
    }];
  });
  const e = obj(o.effective);
  const fb = obj(e.fallback);
  const c = isFields(o.choice) ? o.choice : null;
  return {
    machines,
    choice: c ? { machine: str(c.machine), model: str(c.model) } : null,
    effective: {
      machine: str(e.machine),
      runtime: str(e.runtime, machines[0]?.runtime ?? ""),
      model: str(e.model),
      source: str(e.source, "default"),
      ...(isFields(e.fallback) ? { fallback: { machine: str(fb.machine), model: str(fb.model), reason: str(fb.reason) } } : {}),
    },
  };
}

export type Session = { sid: string; title: string; ts: number };
export const parseSessions = (raw: unknown): Session[] =>
  list(obj(raw).sessions).flatMap((s) => {
    const f = obj(s);
    return typeof f.sid === "string" ? [{ sid: f.sid, title: str(f.title), ts: typeof f.ts === "number" ? f.ts : 0 }] : [];
  });

// ---------------------------------------------------------------- page context

/** An item on the page, by its metadata (src/space/agents/anchor.ts `AnchorItem`). */
export type AnchorItem = { kind: string; id: string | number; title: string; [field: string]: string | number | boolean | undefined };
export type Anchor = { summary: string; items?: AnchorItem[]; view?: Record<string, unknown>; more?: number };
export type Attach = { items?: AnchorItem[]; selection?: string };

const SELECTION_MAX = 2_000;

/** The page's answer, waited for `ms` at most: the signal tells the page, and one that does not listen to it holds nothing up. */
export function askWithin<T>(ask: (signal: AbortSignal) => T | Promise<T>, ms: number, tooSlow: string): Promise<T> {
  const ctrl = new AbortController();
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(tooSlow));
      ctrl.abort();
    }, ms);
    void (async () => ask(ctrl.signal))().then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** What stays in the box when `sent` leaves it: what was typed since. */
export const withoutSent = (now: string, sent: string): string => (now.startsWith(sent) ? now.slice(sent.length).trimStart() : now);

/**
 * What the app's `context()` answered, as the widget uses it: the anchor (a summary always: the
 * page's title when the app gave none) and the selection it offers, apart. Throws on an answer
 * that is not an object, so the turn is not sent.
 */
export function readContext(raw: unknown, title: string): { anchor: Anchor; selection?: string } {
  if (raw === undefined || raw === null) return { anchor: defaultAnchor(title) };
  if (!isFields(raw)) throw new Error("context() must return an object");
  const summary = str(raw.summary).trim() || defaultAnchor(title).summary;
  const items = list(raw.items).filter((i): i is AnchorItem => isFields(i) && (typeof i.id === "string" || typeof i.id === "number"));
  const anchor: Anchor = {
    summary,
    ...(items.length ? { items } : {}),
    ...(isFields(raw.view) ? { view: raw.view } : {}),
    ...(typeof raw.more === "number" && raw.more > 0 ? { more: raw.more } : {}),
  };
  const selection = typeof raw.selection === "string" && raw.selection.trim() ? raw.selection.trim().slice(0, SELECTION_MAX) : undefined;
  return { anchor, ...(selection ? { selection } : {}) };
}

/** The anchor of a page whose app wrote no `context()`: its title. */
export const defaultAnchor = (title: string): Anchor => ({ summary: title.trim() || "Untitled page" });

/** On another machine the page's ids name nothing there: only the summary goes. */
export const anchorFor = (anchor: Anchor, remote: boolean): Anchor => (remote ? { summary: anchor.summary } : anchor);

/** Whether the page now shows something other than the conversation's anchor. */
export function pageMoved(anchor: Anchor | null, now: Anchor | null): boolean {
  if (!anchor || !now) return false;
  if (anchor.summary !== now.summary) return true;
  const ids = (a: Anchor) => (a.items ?? []).map((i) => `${i.kind}:${i.id}`).join("|");
  return ids(anchor) !== ids(now);
}

/** "Attach to next message": the current page's items (at most 3), or the page itself by its summary. */
export function attachOf(now: Anchor): Attach {
  const items = (now.items ?? []).slice(0, 3);
  return { items: items.length ? items : [{ kind: "page", id: now.summary.slice(0, 200), title: now.summary.slice(0, 200) }] };
}

/** The small mark under a sent message: what it carried, as the transcript's `attached` says. */
export function carriedParts(m: { context?: boolean; attached?: Attach | null }): ("context" | "items" | "selection")[] {
  const out: ("context" | "items" | "selection")[] = [];
  if (m.context) out.push("context");
  if (m.attached?.items?.length) out.push("items");
  if (m.attached?.selection) out.push("selection");
  return out;
}

export const parseAttached = (v: unknown): Attach | null => {
  if (!isFields(v)) return null;
  const items = list(v.items).filter((i): i is AnchorItem => isFields(i) && (typeof i.id === "string" || typeof i.id === "number"));
  const selection = typeof v.selection === "string" ? v.selection : "";
  return items.length || selection ? { ...(items.length ? { items } : {}), ...(selection ? { selection } : {}) } : null;
};

export const parseAnchor = (v: unknown): Anchor | null => (isFields(v) && typeof v.summary === "string" && v.summary ? readContext(v, v.summary).anchor : null);

// ---------------------------------------------------------------- the chat request

export type ChatImage = { name: string; mediaType: string; data: string };
export type Turn = { message: string; images?: ChatImage[]; context?: Anchor; attach?: Attach; /** The id it was sent under when nobody heard the answer: sent again, it is the same message (send-once.ts). */ requestId?: string };

/**
 * The body of `POST …/chat` (docs/panel.md#page-context): the panel's, without a permission, an
 * agent or a prompt (the Space fixes them). `context` only on a conversation's first turn.
 */
export function chatBody(turn: Turn, sessionId: string | null, model: string): Record<string, unknown> {
  return {
    message: turn.message,
    ...(turn.images?.length ? { images: turn.images } : {}),
    ...(sessionId ? { sessionId } : turn.context ? { context: turn.context } : {}),
    ...(turn.attach && (turn.attach.items?.length || turn.attach.selection) ? { attach: turn.attach } : {}),
    ...(model ? { model } : {}),
    interactive: true,
  };
}

/**
 * The conversation routes' base: the app's assistant with the machine the conversation runs on,
 * named on every call (`machine=` empty is this machine): without it the Space would use the pick in
 * effect now, which may have moved since the conversation began.
 */
export const baseFor = (machine: string): string => `/_space/assistant?machine=${encodeURIComponent(machine)}`;

// ---------------------------------------------------------------- drafts

/** Where the text being written is kept: per app, and per scope when the app names one. */
export const draftKey = (app: string, scope?: string | null): string => `space-assistant.draft.${app}${scope ? `.${scope}` : ""}`;

// ---------------------------------------------------------------- images

export type ImageProblem = "count" | "type" | "size" | "total";
export const IMAGE_LIMITS = { count: MAX_CHAT_IMAGES, each: MAX_CHAT_IMAGE_BYTES, total: MAX_CHAT_IMAGES_BYTES, types: CHAT_IMAGE_TYPES } as const;

/** Whether files may join the images already attached (4 at most, 5 MiB each, 10 MiB together); the first problem, and which file. */
export function checkImages(files: { name: string; type: string; size: number }[], current: { bytes: number }[]): { problem: ImageProblem; name?: string } | null {
  if (current.length + files.length > IMAGE_LIMITS.count) return { problem: "count" };
  for (const f of files) {
    if (!IMAGE_LIMITS.types.includes(f.type)) return { problem: "type", name: f.name };
    if (f.size > IMAGE_LIMITS.each) return { problem: "size", name: f.name };
  }
  const total = current.reduce((n, i) => n + i.bytes, 0) + files.reduce((n, f) => n + f.size, 0);
  return total > IMAGE_LIMITS.total ? { problem: "total" } : null;
}

// ---------------------------------------------------------------- machine and model

export type MenuItem = { machine: string; model: string; label: { runtime: string; tier: string; model: string; vendor?: string }; isDefault: boolean; images: boolean | null; disabled: boolean; selected: boolean; note?: string };
export type MenuGroup = { machine: string; name: string; local: boolean; online: boolean; reason?: string; items: MenuItem[] };
export type ChipModel = { machine: string; runtime: string; tier: string; /** The gateway's model in effect, by its name. */ model?: string; images: boolean | null; remote: boolean; groups: MenuGroup[] };

const tierOf = (value: string | undefined): string => (value && value.includes("/") ? value.slice(value.indexOf("/") + 1) : "");

/**
 * The chip (`machine · runtime · tier`) and its menu, from an options answer: grouped by machine,
 * this machine first; an offline machine greyed with its reason; each machine's default first, then
 * its models; the pick in effect selected; `images` whether a turn on it may carry pictures
 * (null when nobody said: a peer's default).
 */
export function chipModel(o: AssistantOptions): ChipModel {
  const ordered = offlineLast(o.machines, (m) => m.online).sort((a, b) => Number(b.local) - Number(a.local));
  const groups = ordered.map((m): MenuGroup => {
    const dflt = m.models?.find((x) => x.value === m.default.model);
    const items: MenuItem[] = [
      {
        machine: m.machine,
        model: "",
        label: { runtime: m.default.runtime || m.runtime, tier: tierOf(m.default.model), model: dflt?.model ?? "" },
        isDefault: true,
        images: dflt ? dflt.images : null,
        disabled: false,
        selected: o.effective.machine === m.machine && o.effective.model === "",
      },
      ...(m.models ?? []).map((x): MenuItem => ({
        machine: m.machine,
        model: x.value,
        label: { runtime: x.runtime, tier: x.tier, model: x.model, ...(x.vendor !== undefined ? { vendor: x.vendor } : {}) },
        isDefault: false,
        images: x.images,
        disabled: !!x.unavailable,
        selected: o.effective.machine === m.machine && o.effective.model === x.value,
        ...(x.unavailable ? { note: x.unavailable } : {}),
      })),
    ];
    return { machine: m.machine, name: m.name, local: m.local, online: m.online, ...(m.reason ? { reason: m.reason } : {}), items };
  });
  const here = o.machines.find((m) => m.machine === o.effective.machine);
  const sel = groups.find((g) => g.machine === o.effective.machine)?.items.find((i) => i.selected);
  const value = o.effective.model || here?.default.model;
  const model = gatewayModelOf(o.effective.model);
  return {
    machine: here?.name ?? o.effective.machine,
    runtime: o.effective.runtime || here?.runtime || "",
    tier: model ? "" : tierOf(value),
    ...(model ? { model: gatewayModelName(model) } : {}),
    images: sel ? sel.images : null,
    remote: !!o.effective.machine && !here?.local,
    groups,
  };
}

/** Whether a pick starts a new conversation: another machine or another runtime than the one it runs on. */
export function startsOver(from: { machine: string; runtime: string }, to: { machine: string; runtime: string }): boolean {
  return from.machine !== to.machine || from.runtime !== to.runtime;
}

// ---------------------------------------------------------------- dictation

/**
 * The box while dictation goes on: what was before the caret, the dictated text (partials replace
 * themselves, finals stay), what was after. A space joins Latin words; Chinese and Japanese join as
 * they are. Answers the text and the caret, at the end of what was dictated.
 */
export function spliceDictation(before: string, dictated: string, after: string): { text: string; caret: number } {
  const said = dictated.trim();
  if (!said) return { text: before + after, caret: before.length };
  const wide = /[　-鿿＀-￯]/;
  const gap = (a: string, b: string) => (!a || !b || /\s$/.test(a) || /^\s/.test(b) || wide.test(a.slice(-1)) || wide.test(b[0]!) ? "" : " ");
  const head = before + gap(before, said) + said;
  const text = head + gap(said, after) + after;
  return { text, caret: head.length };
}
