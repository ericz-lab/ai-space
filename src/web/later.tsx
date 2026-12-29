// The bundler gives a later part's stylesheet a file that nothing asks for, so the page has it from the start.
import "@xterm/xterm/css/xterm.css";
import { type ComponentType, useEffect, useState } from "react";
import { useLang } from "./i18n.ts";
import { reloadIfNewer } from "./shell/build-watch.ts";
import { EmptyState, Loading } from "./States.tsx";

/**
 * A part of the page that comes when it is opened (docs/panel.md#parts-that-come-later). `load` is an
 * `import()`, which the bundler makes a file of its own. The file may be gone: the Server was updated since
 * this page was loaded, and only the new page names the new one. Then the page is loaded again, at the same
 * address. A failed `import()` stays failed in some browsers, so trying again by hand loads the page too.
 */
export function later<P extends object>(load: () => Promise<{ default: ComponentType<P> }>): ComponentType<P> {
  let here: ComponentType<P> | null = null;
  return function Later(props: P) {
    const { t } = useLang();
    const [Part, setPart] = useState<ComponentType<P> | null>(() => here);
    const [failed, setFailed] = useState(false);
    useEffect(() => {
      if (Part) return;
      let gone = false;
      load().then(
        (m) => {
          here = m.default;
          if (!gone) setPart(() => m.default);
        },
        async () => {
          if (!gone && !(await reloadIfNewer())) setFailed(true);
        },
      );
      return () => {
        gone = true;
      };
    }, []);
    if (Part) return <Part {...props} />;
    return failed ? <EmptyState title={t("common.partFailed")} action={{ label: t("widget.reload"), onClick: () => location.reload() }} /> : <Loading />;
  };
}
