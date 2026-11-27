import type { Key } from "../../shared/i18n.ts";
import type { StepLine } from "../../shared/thread.ts";
import type { useApp } from "../app-context.ts";

type T = ReturnType<typeof useApp>["t"];

/** A done step in plain words: 读了「name」, 运行了 3 条命令, 查了网页 … */
export function stepWords(s: StepLine, t: T): string {
  if (s.kind === "command") return s.n && s.n > 1 ? t("step.command.n", { n: s.n }) : t("step.command");
  if ((s.kind === "web-search" || s.kind === "web-open") && s.name) return t(`step.${s.kind}.named` as Key, { name: s.name });
  if (s.kind === "web-search" || s.kind === "web-open") return t(`step.${s.kind}` as Key);
  return t(`step.${s.kind}` as Key, { name: s.name ?? "" });
}

/** What is being done now: 正在读「name」…, 正在运行一条命令… */
export function nowWords(s: StepLine | null, t: T): string {
  if (!s) return t("thread.working");
  if (s.kind === "command") return t("now.command");
  if ((s.kind === "web-search" || s.kind === "web-open") && s.name) return t(`now.${s.kind}.named` as Key, { name: s.name });
  if (s.kind === "web-search" || s.kind === "web-open") return t(`now.${s.kind}` as Key);
  return t(`now.${s.kind}` as Key, { name: s.name ?? "" });
}
