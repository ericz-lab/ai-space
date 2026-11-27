import { useState } from "react";
import type { Problem, Result } from "../../shared/types.ts";
import { useApp } from "../app-context.ts";

/** A problem in plain words for a line under what failed. */
export function problemWords(p: Problem, t: ReturnType<typeof useApp>["t"]): string {
  if (p.kind === "signin") return t("status.signin.title");
  if (p.kind === "not-found" || p.kind === "offline") return t("status.offline.title");
  if (p.kind === "gone") return p.message ?? t("status.gone.title");
  if (p.kind === "unsupported") return t("status.unsupported.title");
  return p.message ?? t("status.error.title");
}

/** Run an action through the bridge; its failure is said in plain words where it was asked for. */
export function useAction(onDone: () => void) {
  const { t } = useApp();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const run = async (fn: () => Promise<Result<unknown>>): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    setErr("");
    const r = await fn();
    setBusy(false);
    if (!r.ok) setErr(t("action.failed", { error: problemWords(r.problem, t) }));
    onDone();
    return r.ok;
  };
  return { busy, err, run, clear: () => setErr("") };
}
