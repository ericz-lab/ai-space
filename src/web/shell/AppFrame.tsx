/**
 * An installed package's page in a frame (docs/app-packages.md#in-a-frame). The panel's entry gives the frame a session
 * made for this page, and the gateway's own pages inside say how it went: kept, not kept by this browser, or over. One
 * that is over is opened again where it was. When the Server came back, and well before the session's term, it is renewed
 * in a second, unseen frame, so the page and what is written in it stay.
 */
import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { FRAME_PATH, readFrameState } from "../../space/packages/frame-protocol.ts";
import { useShell } from "./context.ts";
import { frameHref } from "./shell-rules.ts";

/** An app does as it likes in its frame and in tabs it opens, but never sends this page elsewhere. */
export const SANDBOX = "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads";
/** What a package is lent. `*`: the frame's address is this panel's and leads to the app's origin, which a plain name would not cover. */
const ALLOW = "clipboard-write *; fullscreen *";
/** A frame that has said nothing for this long shows the way to a tab: an access layer refused it, or nothing answers. */
const QUIET_MS = 20_000;
/** Half a session's term. */
const RENEW_MS = 6 * 3600_000;
/** A page may be opened again by itself this often a minute; then the person is asked. */
const AGAIN = 3;

/** Why there is no page: `blocked`, this browser keeps no session for it; else it did not open now, and `again` tries once more. */
export type NoFrame = { blocked: boolean; again: () => void };

export default function AppFrame({ url, title, stale, className, frameRef, name, fallback }: {
  /** The app's entry in this panel (`isPackage`). */
  url: string;
  title: string;
  /** Its machine does not answer now. */
  stale?: boolean;
  className?: string;
  /** The frame shown, for a place that talks with the page (AppBar.tsx). */
  frameRef?: RefObject<HTMLIFrameElement | null>;
  /** What the page finds as its window's name. */
  name?: string;
  fallback: (no: NoFrame) => ReactNode;
}) {
  const { returns } = useShell();
  const [page, setPage] = useState<{ n: number; path?: string }>({ n: 0 });
  const [state, setState] = useState<"opening" | "ready" | "blocked" | "failed">("opening");
  const [renewal, setRenewal] = useState(0);
  const own = useRef<HTMLIFrameElement>(null), frame = frameRef ?? own;
  const unseen = useRef<HTMLIFrameElement>(null);
  const times = useRef<number[]>([]);

  const open = (path?: string) => {
    setState("opening");
    setPage((p) => ({ n: p.n + 1, ...(path ? { path } : {}) }));
  };
  const said = useRef((_e: MessageEvent<unknown>) => {});
  said.current = (e) => {
    const m = e.source ? readFrameState(e.data) : null;
    if (!m) return;
    if (e.source === unseen.current?.contentWindow) return setRenewal(0);
    if (e.source !== frame.current?.contentWindow) return;
    if (m.state !== "ended") return setState(m.state);
    const now = Date.now();
    times.current = [...times.current.filter((at) => now - at < 60_000), now];
    if (times.current.length > AGAIN) setState("failed");
    else open(m.path);
  };
  useEffect(() => {
    const hear = (e: MessageEvent<unknown>) => said.current(e);
    addEventListener("message", hear);
    return () => removeEventListener("message", hear);
  }, []);
  useEffect(() => {
    if (state !== "opening") return;
    const timer = setTimeout(() => setState("failed"), QUIET_MS);
    return () => clearTimeout(timer);
  }, [state, page.n]);

  const renew = () => setRenewal((n) => n + 1);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) first.current = false;
    else if (!stale && state === "ready") renew();
  }, [returns, stale]);
  useEffect(() => {
    const timer = setInterval(renew, RENEW_MS);
    return () => clearInterval(timer);
  }, []);

  if (state === "blocked" || state === "failed") return fallback({ blocked: state === "blocked", again: () => open(page.path) });
  return (
    <>
      <iframe
        key={page.n}
        ref={frame}
        name={name}
        className={className}
        src={frameHref(url, page.path)}
        title={title}
        sandbox={SANDBOX}
        allow={ALLOW}
        onLoad={(e) => {
          // The app is on an origin of its own: a page this one can read is the entry's refusal (the app is gone, the gateway is off).
          if (e.currentTarget.contentDocument && e.currentTarget.contentDocument.URL !== "about:blank") setState("failed");
        }}
      />
      {renewal > 0 && <iframe key={`renew ${renewal}`} ref={unseen} hidden title="" aria-hidden="true" src={frameHref(url, FRAME_PATH)} sandbox="allow-scripts allow-same-origin" />}
    </>
  );
}
