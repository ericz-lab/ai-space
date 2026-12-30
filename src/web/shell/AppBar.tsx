/**
 * The controls an app's page puts in the system bar (docs/app-spec.md#the-system-bar): one bar over the
 * app, the shell's, in the shell's look. What the page says comes from another origin: it is drawn as
 * text and masks, and a press is sent back to the page.
 */
import { type RefObject, useContext, useEffect, useRef, useState } from "react";
import { type BarItem, PRESS_MS, type MicLending, type BarOption, type PageMessage, type ShellMessage, readPage, shellMessage } from "../../space/app-bar.ts";
import { Glyph } from "../Glyph.tsx";
import { useLang } from "../i18n.ts";
import { useAppearance } from "../theme.ts";
import { IconButton } from "../Window.tsx";
import { imeKey } from "../ime-keys.ts";
import { ShellContext } from "./context.ts";

export type AppBar = { items: BarItem[]; send: (m: ShellMessage) => void };

/** What the page asks of the microphone (AppMic.tsx), over the same messages. */
type Mic = { lending: MicLending; hear: (m: Extract<PageMessage, { type: "mic" | "refused" }>, origin: string) => void; gone: () => void };

/** The bar of the page in `frame`; empty until the page says it has one. `on`: this place draws it. `mic` is filled in by the place, after this. */
export function useAppBar(frame: RefObject<HTMLIFrameElement | null>, on: boolean, mic?: RefObject<Mic | null>): AppBar {
  const { lang } = useLang();
  const { scheme } = useAppearance();
  const shell = useContext(ShellContext);
  const [items, setItems] = useState<BarItem[]>([]);
  const page = useRef<{ window: MessageEventSource; origin: string } | null>(null);
  const pressedAt = useRef(Number.NEGATIVE_INFINITY);
  const send = (m: ShellMessage) => {
    if (m.type === "press" || m.type === "enter") pressedAt.current = performance.now();
    const to = page.current;
    // Only the page that is in the frame now, at the origin it spoke from.
    if (to && to.window === frame.current?.contentWindow) to.window.postMessage(shellMessage(m), { targetOrigin: to.origin });
  };
  const welcome = () => send({ type: "welcome", lang: lang.startsWith("zh") ? "zh" : "en", theme: scheme, ...(mic?.current ? { mic: mic.current.lending } : {}) });
  const hear = useRef((_e: MessageEvent<unknown>) => {});
  hear.current = (e) => {
    if (!e.source || e.source !== frame.current?.contentWindow) return;
    const m = readPage(e.data);
    if (!m) return;
    if (m.type === "items") return setItems(m.items);
    if (m.type === "mic" || m.type === "refused") return void (page.current?.origin === e.origin && mic?.current?.hear(m, e.origin));
    // Only from the page the person is in: one that is kept behind presses nothing.
    if (m.type === "key") return void (page.current?.origin === e.origin && document.activeElement === frame.current && shell?.pressKey?.(m.key));
    // Only for a control the person pressed in this bar just now.
    const pressed = page.current?.origin === e.origin && performance.now() - pressedAt.current < PRESS_MS;
    if (m.type === "focus") {
      // Not once they have gone on to something else.
      const at = document.activeElement;
      return void (pressed && (!at || at === document.body || at.closest(".sh-bar-items")) && frame.current?.focus());
    }
    if (m.type === "pick" || m.type === "copy" || m.type === "open") {
      // Once for each press.
      pressedAt.current = Number.NEGATIVE_INFINITY;
      return void allow(m, pressed, send);
    }
    setItems([]);
    mic?.current?.gone();
    page.current = m.type === "hello" ? { window: e.source, origin: e.origin } : null;
    welcome();
  };
  useEffect(() => {
    if (!on) return;
    const listen = (e: MessageEvent<unknown>) => hear.current(e);
    addEventListener("message", listen);
    return () => removeEventListener("message", listen);
  }, [on]);
  useEffect(welcome, [lang, scheme]);
  return { items, send };
}

/** Does for a page what the browser lets only the clicked page do. The person still chooses the files, and nothing on this side is read. */
async function allow(m: Extract<PageMessage, { type: "pick" | "copy" | "open" }>, pressed: boolean, send: AppBar["send"]) {
  if (m.type === "open") return void (pressed && window.open(m.href, "_blank", "noopener,noreferrer"));
  if (m.type === "copy") {
    const ok = pressed && (await navigator.clipboard.writeText(m.text).then(() => true, () => false));
    return send({ type: "copied", id: m.id, ok });
  }
  if (!pressed) return send({ type: "files", id: m.id, files: [] });
  const field = document.createElement("input");
  field.type = "file";
  field.accept = m.accept;
  field.multiple = m.multiple;
  const done = () => send({ type: "files", id: m.id, files: [...(field.files ?? [])] });
  field.addEventListener("change", done);
  field.addEventListener("cancel", done);
  field.click();
}

const Icon = ({ svg }: { svg: string }) => {
  const url = `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
  return <span className="sh-bar-icon" aria-hidden="true" style={{ maskImage: url, WebkitMaskImage: url }} />;
};

export function BarItems({ items, send }: AppBar) {
  if (!items.length) return null;
  // Where one is, then what one looks for, then what one does; each in the page's own order.
  const of = (kind: BarItem["kind"], back = false) => items.filter((i) => i.kind === kind && (i.role === "back") === back);
  return (
    <div className="sh-bar-items">
      {of("button", true).map((i) => <Button key={i.id} item={i} send={send} />)}
      {of("note").map((i) => <span key={i.id} className="sh-bar-note" title={i.label}>{i.label}</span>)}
      {of("tabs").map((i) => (
        <span key={i.id} className="sh-bar-tabs" role="group" aria-label={i.label || undefined}>
          {(i.options ?? []).map((o: BarOption) => (
            <button key={o.id} type="button" aria-pressed={!!o.on} disabled={o.disabled} onClick={() => send({ type: "press", id: o.id })}>{o.label}</button>
          ))}
        </span>
      ))}
      <span className="sh-bar-gap" />
      {[...of("search"), ...of("field")].map((i) => <Field key={i.id} item={i} send={send} />)}
      {of("select").map((i) => (
        <select key={i.id} className="sh-bar-select" aria-label={i.label} title={i.label} disabled={i.disabled} value={i.options?.find((o) => o.on)?.id ?? ""} onChange={(e) => send({ type: "value", id: i.id, value: e.target.value })}>
          {(i.options ?? []).map((o) => <option key={o.id} value={o.id} disabled={o.disabled}>{o.label}</option>)}
        </select>
      ))}
      {of("button").map((i) => <Button key={i.id} item={i} send={send} />)}
    </div>
  );
}

function Button({ item, send }: { item: BarItem; send: AppBar["send"] }) {
  if (item.role === "back") return <IconButton icon="back" label={item.label} disabled={item.disabled} onClick={() => send({ type: "press", id: item.id })} />;
  const inside = <>{item.icon && <Icon svg={item.icon} />}{(item.text || !item.icon) && <span>{item.text || item.label}</span>}</>;
  const look = { className: item.text || !item.icon ? `btn2 sm${item.role === "main" ? " primary" : " ghost"}` : "icon-btn", title: item.label, "aria-label": item.label };
  // Read again here: the page says it, and only an address of the web may be opened.
  if (item.href && /^https?:\/\//.test(item.href)) return <a {...look} href={item.href} target="_blank" rel="noopener noreferrer">{inside}</a>;
  return <button type="button" {...look} aria-pressed={item.on} disabled={item.disabled} onClick={() => send({ type: "press", id: item.id })}>{inside}</button>;
}

/** How long after Enter the page may change what the person typed: it took the words, so its cleared field shows. */
const TAKEN_MS = 2000;

function Field({ item, send }: { item: BarItem; send: AppBar["send"] }) {
  const { t } = useLang();
  const [words, setWords] = useState(item.value ?? "");
  const search = item.kind === "search", hint = item.hint || item.label || (search ? t("shell.search") : "");
  const entered = useRef(Number.NEGATIVE_INFINITY);
  const composing = useRef(false), box = useRef<HTMLInputElement>(null);
  // The page's own change (a cleared search) shows here, but not under the person's typing.
  useEffect(() => {
    if (document.activeElement !== box.current || performance.now() - entered.current < TAKEN_MS) setWords(item.value ?? "");
  }, [item]);
  const say = (value: string) => send({ type: "value", id: item.id, value });
  return (
    <span className="sh-bar-search">
      {search && <Glyph name="search" size={14} />}
      <input ref={box} type={search ? "search" : "text"} value={words} maxLength={500} placeholder={hint} aria-label={item.label || hint} disabled={item.disabled}
        onChange={(e) => {
          setWords(e.target.value);
          entered.current = Number.NEGATIVE_INFINITY;
          if (!composing.current) say(e.target.value);
        }}
        onCompositionStart={() => (composing.current = true)}
        onCompositionEnd={(e) => {
          composing.current = false;
          say(e.currentTarget.value);
        }}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || imeKey(e)) return;
          entered.current = performance.now();
          send({ type: "enter", id: item.id });
        }} />
    </span>
  );
}
