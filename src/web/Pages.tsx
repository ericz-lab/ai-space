import { useLang } from "./i18n.ts";
import { useAccentParam, useAppearance } from "./theme.ts";
import { Window } from "./Window.tsx";

// W-Pages window (docs/pages.md#the-page): the pages published on this machine, one page in a
// browser-like view with its comments and the conversation that changes it, versions and rollback.
// The view is W-Pages' own page (src/web/pages/, served at /pages/ on the panel's origin), framed
// here as it was written for the app; the panel hands it the language, the scheme in effect and
// the accent, and it hides its own switches for them (`embed=1`). The published pages themselves
// open on the pages listener's address, another origin.

/** The view's address: `#/p/<name>` opens one page. */
export function pagesSrc(opts: { lang: string; scheme: string; accent: string; page?: string | null }): string {
  const q = new URLSearchParams({ embed: "1", lang: opts.lang, theme: opts.scheme });
  if (opts.accent) q.set("accent", opts.accent);
  return `/pages/?${q}${opts.page ? `#/p/${encodeURIComponent(opts.page)}` : ""}`;
}

export default function Pages({ open, onClose, page = null }: { open: boolean; onClose: () => void; page?: string | null }) {
  const { t, lang } = useLang();
  const { scheme } = useAppearance();
  const accent = useAccentParam();
  const src = pagesSrc({ lang, scheme, accent, page });
  return (
    <Window open={open} onClose={onClose} keepMounted bareInTab size="xl" className="pages-win" title={t("pages.title")}>
      {/* A new address (another language or scheme) loads the view again; the page shown is in its hash. */}
      <iframe key={src} className="pages-frame" src={src} title={t("pages.title")} />
    </Window>
  );
}
