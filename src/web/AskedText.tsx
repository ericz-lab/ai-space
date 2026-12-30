import { useEffect, useRef, useState } from "react";
import { useLang } from "./i18n.ts";

/**
 * What the person is asked to allow (a command, the text of a file), whole, in a box that scrolls.
 * A phone and macOS draw no scroll bar, so the line under it says that there is more.
 */
export function AskedText({ text, className, title }: { text: string; className?: string; title?: string }) {
  const { t } = useLang();
  const box = useRef<HTMLPreElement>(null);
  const [more, setMore] = useState(false);
  useEffect(() => {
    const pre = box.current;
    if (!pre) return;
    const measure = () => setMore(pre.scrollHeight > pre.clientHeight + 1);
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(pre);
    return () => seen.disconnect();
  }, [text]);
  return <>
    <pre ref={box} className={className} title={title} tabIndex={more ? 0 : undefined}>{text}</pre>
    {more && <small className="chat-asked-more">{t("chat.approval.more")}</small>}
  </>;
}
