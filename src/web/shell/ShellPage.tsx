/**
 * The shell as the page draws it (docs/interface.md#the-way-back): once the interface document is
 * known, inside a guard. A document the shell cannot be drawn with is left out and the page drawn
 * again with the defaults, so it never leaves the person without a way back.
 */
import { useEffect, useState } from "react";
import type { Lang } from "../i18n.ts";
import Guard from "./Guard.tsx";
import { followInterface, interfaceBroken, interfaceNow, loadInterface } from "./interface-data.ts";
import { isDefault } from "./interface-rules.ts";
import Shell from "./Shell.tsx";

/** A browser that keeps no document waits this long for the first one, rather than draw the defaults and change them. */
const WAIT_MS = 1_000;

export default function ShellPage({ onLang }: { onLang: (lang: Lang) => void }) {
  const [ready, setReady] = useState(() => interfaceNow().view !== null);
  useEffect(() => {
    const go = () => setReady(true), timer = setTimeout(go, WAIT_MS);
    void loadInterface().then(go);
    const stop = followInterface();
    return () => {
      clearTimeout(timer);
      stop();
    };
  }, []);
  return ready ? (
    <Guard onError={interfaceBroken} again={() => !isDefault(interfaceNow().now)}>
      <Shell onLang={onLang} />
    </Guard>
  ) : null;
}
