import type { Lang } from "../i18n.ts";

/** The shell (docs/unified-shell.md): the rail, one page in the middle, and what it is about on the right. */
export default function Shell(_: { onLang: (lang: Lang) => void }) {
  return <div className="shell" />;
}
