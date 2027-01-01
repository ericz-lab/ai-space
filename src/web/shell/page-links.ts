/**
 * The pages published on this machine, for a conversation (docs/pages.md#beside-a-conversation): which
 * page a link leads to, a page's title and address, and what a turn published. Another machine's
 * loopback link names a page there, so only a conversation of this machine is asked about.
 */
import { useEffect, useRef, useState } from "react";
import { array, decodeValue, object, oneOf, optional, string } from "../../space/decode.ts";
import { parseUrl } from "../../space/parse-url.ts";
import { getJson } from "../api.ts";

/** Where pages are opened: `example` is the address of a page called `name`. */
export type PageAddress = { mode: "path" | "subdomain"; domain: string; example: string };
const address = object({ mode: oneOf(["path", "subdomain"]), domain: string, example: string });
const PAGE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** `localhost` and `127.0.0.1` are one listener. */
const hostOf = (u: URL) => u.host.replace(/^localhost(?=:|$)/, "127.0.0.1");

/** The page a link opens; null for anything else, a file or a place inside a page included. */
export function pageOfLink(href: string, at: PageAddress | null): string | null {
  const u = parseUrl(href), base = at && parseUrl(at.example);
  if (!u || !base || u.protocol !== base.protocol || u.search || u.hash) return null;
  let name: string;
  if (at.mode === "subdomain") {
    if (u.port !== base.port || u.pathname !== "/" || !u.hostname.endsWith(`.${at.domain}`)) return null;
    name = u.hostname.slice(0, -at.domain.length - 1);
  } else {
    const before = base.pathname.replace(/name\/$/, "");
    if (hostOf(u) !== hostOf(base) || !u.pathname.startsWith(before)) return null;
    name = u.pathname.slice(before.length).replace(/\/$/, "");
  }
  return PAGE_NAME.test(name) ? name : null;
}

let asked: Promise<PageAddress> | null = null;
/** Asked once for the page's life; again after a failure. */
const readAddress = () => {
  const path = "/api/pages/config";
  asked ??= getJson<unknown>(path).then((d) => decodeValue(d, address, path));
  asked.catch(() => (asked = null));
  return asked;
};

export function usePageAddress(on: boolean): PageAddress | null {
  const [at, setAt] = useState<PageAddress | null>(null);
  useEffect(() => {
    if (!on) return setAt(null);
    let gone = false;
    readAddress().then((a) => !gone && setAt(a), () => {});
    return () => {
      gone = true;
    };
  }, [on]);
  return at;
}

const site = object({ site: object({ title: optional(string), url: string }) });

/** A page's title and address. */
export function usePageAt(name: string | null): { title?: string | undefined; url: string } | null {
  const [held, setHeld] = useState<{ name: string; title?: string | undefined; url: string } | null>(null);
  useEffect(() => {
    if (!name) return;
    let gone = false;
    const path = `/api/pages/sites/${encodeURIComponent(name)}`;
    getJson<unknown>(path).then((d) => !gone && setHeld({ name, ...decodeValue(d, site, path).site }), () => {});
    return () => {
      gone = true;
    };
  }, [name]);
  return held?.name === name ? held : null;
}

const published = object({ names: array(string) });

/**
 * Tells once which pages the turns that ended published: turns that ran while the conversation was on
 * the page, or the last one of a conversation opened unread. Times are the Server's.
 */
export function usePublished({ sid, running, unread, liveSince, lastSince }: { sid: string | null; running: boolean; unread: boolean; liveSince: number | undefined; lastSince: number | undefined }, tell: (names: string[]) => void): void {
  const due = useRef(unread);
  const since = useRef<number | null>(null);
  const told = useRef(tell);
  told.current = tell;
  if (running) {
    due.current = true;
    // Of several turns in a row, the first.
    since.current ??= liveSince ?? null;
  }
  const from = running ? undefined : (since.current ?? lastSince);
  useEffect(() => {
    if (running || !due.current || !sid || from === undefined) return;
    due.current = false;
    since.current = null;
    const path = `/api/pages/published?${new URLSearchParams({ session: sid, since: String(Math.floor(from)) })}`;
    getJson<unknown>(path).then((d) => {
      const { names } = decodeValue(d, published, path);
      if (names.length) told.current(names);
    }, () => {});
  }, [running, sid, from]);
}
