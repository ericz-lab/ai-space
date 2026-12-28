import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { OpsAnswer, OpsView, Problem } from "../space/ops/types.ts";
import { OpsParts, problemRows, problemText } from "./OpsStatus.tsx";
import { translate } from "./i18n.ts";
import type { Key } from "./messages.ts";

const zh = (key: Key, vars?: Record<string, string | number>) => translate("zh", key, vars);
const problem = (over: Partial<Problem> = {}): Problem => ({ id: 1, check: "service:notes", kind: "service", app: "notes", name: "记事", code: "service_down", detail: "Notes is not answering", openedAt: "2026-12-26T00:00:00.000Z", ...over });
const view = (over: Partial<OpsView> = {}): OpsView => ({ scannedAt: "2026-12-26T00:00:00.000Z", watching: 4, problems: [], recent: [], inspections: [], backups: true, outbound: true, ...over });
const answer = (over: Partial<OpsAnswer> = {}): OpsAnswer => ({ ok: true, name: "mac", ...view(), settings: { notify: true, diskPercent: 90, memoryPercent: 95, cpuPercent: 90 }, machines: [], asOf: "", ...over });
const html = (a: OpsAnswer, onAsk?: () => void) => renderToStaticMarkup(<OpsParts answer={a} busy="" error="" lang="zh" t={zh} onMark={() => {}} onScan={() => {}} onNotify={() => {}} {...(onAsk ? { onAsk } : {})} />);

test("a problem is worded in the panel's language; an unknown one keeps the sender's sentence", () => {
  expect(problemText(problem(), zh)).toBe("记事 没有响应");
  expect(problemText(problem({ kind: "task", code: "task_errors", name: "sync", value: 9 }), zh)).toBe("notes / sync 连续失败 9 次");
  expect(problemText(problem({ code: "from_the_future" }), zh)).toBe("Notes is not answering");
});

test("ignored problems come last, and a peer's view of its own peers stays out", () => {
  const peer = view({ problems: [problem({ check: "host:disk", kind: "host" }), problem({ check: "peer:mac", kind: "peer" })] });
  const rows = problemRows(answer({ problems: [problem({ ignored: true })], machines: [{ name: "david", health: "ok", sleeps: false, ops: peer }] }));
  expect(rows.map((r) => [r.machine, r.problem.check])).toEqual([["david", "host:disk"], [undefined, "service:notes"]]);
});

test("the page says when nothing is wrong, and offers the Operator only where a conversation can open", () => {
  expect(html(answer())).toContain("一切正常");
  // Before the first look nothing is known, so nothing is said to be fine.
  expect(html(answer({ scannedAt: undefined }))).not.toContain("一切正常");
  const wrong = answer({ problems: [problem()] });
  expect(html(wrong)).not.toContain("问运维助手");
  expect(html(wrong, () => {})).toContain("问运维助手");
});

test("a peer that may sleep is grey while it is away, another one red", () => {
  const away = (sleeps: boolean) => html(answer({ machines: [{ name: "laptop", health: "down", sleeps }] }));
  expect(away(true)).toContain("休眠中");
  expect(away(false)).toContain("宕机");
});
