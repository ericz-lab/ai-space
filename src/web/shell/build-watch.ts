/**
 * Whether the Server serves a newer page than the one that is open (docs/unified-shell.md#updates). A
 * build is known by its files: Bun names each by its content, and the page's HTML names them. So the
 * page asks for its own address again and compares; a development Server names none, and nothing is said.
 */
import { useEffect, useState } from "react";
import { pollWhileVisible } from "../poll.ts";

/** Besides each return of the news stream, which a Server that was just updated brings. */
const EVERY_MS = 10 * 60_000;

/** The files a page of the panel is made of. */
export const filesIn = (html: string): string[] => [...new Set(html.match(/\/chunk-[\w-]+\.(?:js|css)\b/g))].sort();

/** The served page is made of other files than the open one. One without any is not the panel (a sign-in page, an error). */
export const isNewer = (open: readonly string[], served: readonly string[]): boolean => open.length > 0 && served.length > 0 && open.some((f) => !served.includes(f));

const drawn = () => (typeof document === "undefined" ? "" : [...document.querySelectorAll("script[src], link[rel=stylesheet][href]")].map((e) => e.getAttribute("src") ?? e.getAttribute("href")).join("\n"));
/** Taken as the page loads, before anything adds to the document. */
const OPEN = filesIn(drawn());

/** Null when it cannot be told now: no connection, a sign-in in between. */
async function served(): Promise<string[] | null> {
  try {
    const res = await fetch(location.pathname, { cache: "no-store", redirect: "error", headers: { accept: "text/html" } });
    return res.ok && res.headers.get("content-type")?.startsWith("text/html") ? filesIn(await res.text()) : null;
  } catch {
    return null;
  }
}

const RELOADED = "space-reloaded-for-parts";
/** A part of this page could not be had (later.tsx): when the Server serves a newer one, load that, once for each. */
export async function reloadIfNewer(): Promise<boolean> {
  const files = await served();
  if (!files || !isNewer(OPEN, files)) return false;
  const build = files.join(" ");
  try {
    if (sessionStorage.getItem(RELOADED) === build) return false;
    sessionStorage.setItem(RELOADED, build);
  } catch {
    return false;
  }
  location.reload();
  return true;
}

/** `returns`: how often the news stream came back (`ShellApi.returns`). */
export function useNewerBuild(returns = 0): boolean {
  const [newer, setNewer] = useState(false);
  useEffect(() => {
    if (!OPEN.length) return;
    let gone = false;
    const look = async () => {
      const files = await served();
      if (files && !gone) setNewer(isNewer(OPEN, files));
    };
    if (returns > 0) void look();
    const stop = pollWhileVisible(look, EVERY_MS);
    return () => {
      gone = true;
      stop();
    };
  }, [returns]);
  return newer;
}
