import { useEffect, useRef, useState } from "react";
import { lookQuery, readFrameMessage } from "../../space/components/bridge.ts";
import { useLang } from "../i18n.ts";
import { EmptyState, Loading, Notice } from "../States.tsx";
import { useConfirm } from "../Window.tsx";
import { resolveTokens, toCssVars, useAppearance } from "../theme.ts";
import { sharedState, useComponents } from "./board-data.ts";
import { useShell } from "./context.ts";

/**
 * A component an agent made, in its sandboxed frame. The frame has no origin and no network; what it
 * may ask arrives as messages, taken only from its own window and in the known shapes (bridge.ts).
 */
export default function ComponentFrame({ id, onHeight }: { id: string; /** The height its content wants, in px. */ onHeight?: (px: number) => void }) {
  const { t, lang } = useLang();
  const { putDraft, pressKey } = useShell();
  const { data, error } = useComponents();
  const c = data?.find((x) => x.id === id);
  const { saved, scheme, look: over } = useAppearance();
  const frame = useRef<HTMLIFrameElement>(null);
  const [unsaved, setUnsaved] = useState<string | null>(null);
  const { ask, dialog } = useConfirm();
  // The address is all a component could carry its data away in, so the person reads the whole of it first.
  const open = async (url: string) => {
    if (await ask({ title: t("board.leave", { site: new URL(url).host }), body: url, confirmLabel: t("board.open") })) window.open(url, "_blank", "noopener,noreferrer");
  };
  const on = useRef({ onHeight, putDraft, pressKey, open, conversation: c?.conversationId ?? null });
  on.current = { onHeight, putDraft, pressKey, open, conversation: c?.conversationId ?? null };
  const shown = c !== undefined;

  useEffect(() => {
    if (!shown) return;
    const key = {};
    // The component sits one frame deeper than ours, so that it cannot navigate itself (frame.ts).
    const inside = () => {
      const outer = frame.current?.contentWindow;
      // Reading a frame of another origin that is not there yet throws.
      return outer?.length ? outer[0] : undefined;
    };
    const state = sharedState(id);
    const leave = state.add(key, { state: (v) => inside()?.postMessage({ space: 1, type: "state", state: v }, "*"), error: setUnsaved });
    const hear = (e: MessageEvent<unknown>) => {
      if (!e.source || e.source !== inside()) return;
      const m = readFrameMessage(e.data);
      if (m?.type === "ready") state.ready(key, m.rev);
      else if (m?.type === "state") state.set(key, m.state);
      else if (m?.type === "height") on.current.onHeight?.(m.height);
      // A draft only while the person is in the frame: a component never writes by itself.
      else if (m?.type === "send" && document.activeElement === frame.current) on.current.putDraft?.(m.text, on.current.conversation);
      else if (m?.type === "key" && document.activeElement === frame.current) on.current.pressKey?.(m.key);
      // Nor does it ask to open anything unless the person has just pressed something in it.
      else if (m?.type === "open" && document.activeElement === frame.current && navigator.userActivation?.isActive !== false) void on.current.open(m.url);
    };
    addEventListener("message", hear);
    return () => {
      removeEventListener("message", hear);
      leave();
    };
  }, [id, shown]);

  if (!c) {
    if (data) return <EmptyState small title={t("board.gone")} />;
    return error ? <Notice tone="danger">{t("common.loadFailed", { error })}</Notice> : <Loading small />;
  }
  const look = lookQuery({ lang, scheme, vars: toCssVars(resolveTokens(saved, scheme, over)) });
  const src = `/api/components/${encodeURIComponent(id)}/frame?v=${c.version}&${look}`;
  return (
    <div className="bd-component">
      <iframe key={src} ref={frame} title={c.title} src={src} sandbox="allow-scripts allow-forms" />
      {unsaved && (
        <Notice tone="danger" action={{ label: t("board.retry"), onClick: () => void sharedState(id).send() }}>
          {t("board.unsaved")}
        </Notice>
      )}
      {dialog}
    </div>
  );
}

/** A component as tall as its content, within a card's reason. */
export function TallComponent({ id }: { id: string }) {
  const [height, setHeight] = useState(160);
  return (
    <div style={{ height: Math.max(48, Math.min(480, height)) }}>
      <ComponentFrame id={id} onHeight={setHeight} />
    </div>
  );
}
