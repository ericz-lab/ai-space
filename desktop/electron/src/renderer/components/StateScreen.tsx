import { useEffect, useState } from "react";
import type { Problem } from "../../shared/types.ts";
import { useApp } from "../app-context.ts";

/** What a page shows instead of its data: loading (after a short delay), or why there is none. */
export function Loading() {
  const { t } = useApp();
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const id = setTimeout(() => setShown(true), 300);
    return () => clearTimeout(id);
  }, []);
  return <div className="as-state">{shown && <p className="as-loading">{t("status.loading")}</p>}</div>;
}

export function ProblemScreen({ problem, onRetry }: { problem: Problem; onRetry: () => void }) {
  const { info, t } = useApp();
  const vars = { url: info.baseUrl };
  let title: string;
  let body: string;
  switch (problem.kind) {
    case "not-found":
      title = info.local ? t("status.not-found.title") : t("status.offline.title");
      body = info.local ? t("status.not-found.body") : t("status.not-found.remote", vars);
      break;
    case "not-a-space":
      title = t("status.not-a-space.title");
      body = t("status.not-a-space.body", vars);
      break;
    case "signin":
      title = t("status.signin.title");
      body = t("status.signin.body");
      break;
    case "unsupported":
      title = t("status.unsupported.title");
      body = t("status.unsupported.body");
      break;
    case "gone":
      title = t("status.gone.title");
      body = t("status.gone.body");
      break;
    case "offline":
      title = t("status.offline.title");
      body = t("status.offline.body");
      break;
    default:
      title = t("status.error.title");
      body = t("status.error.body", { message: problem.message ?? "" });
  }
  return (
    <div className="as-state" role="status">
      <h1 className="as-state__title">{title}</h1>
      <p className="as-state__body">{body}</p>
      {(problem.kind === "not-found" || problem.kind === "offline" || problem.kind === "not-a-space") && <p className="as-state__detail">{info.baseUrl}</p>}
      <button className="as-btn as-btn--quiet" onClick={onRetry}>
        {t("status.retry")}
      </button>
    </div>
  );
}
