import type { Scope, SessionDiff, GitFacts } from "../../../space/develop/changes.ts";
import type { DevelopCommentView } from "../../../space/develop/comments.ts";
import type { FileView, TreeListing } from "../../../space/develop/files.ts";
import type { GrepResult } from "../../../space/develop/files-search.ts";
import type { HandInKind, HandInOp, HandInView } from "../../../space/develop/handin.ts";
import type { SessionPr } from "../../../space/develop/panels.ts";
import type { ChecksState } from "../../../space/worktrees/pr.ts";
import { getJson, sendJson } from "../../api.ts";

/**
 * The panels' reads and writes (docs/develop.md#panels): the routes under
 * `/api/develop/sessions/:id/…` that `src/space/develop/panels-api.ts` serves. Types come from the
 * server as type-only imports, so the page's bundle carries none of its code.
 */

export type { Scope, SessionDiff, DevelopCommentView, FileView, TreeListing, SessionPr, HandInKind, HandInOp, HandInView };
export type Facts = GitFacts & { pr: { number: number | null; checks: ChecksState } | null };

const at = (id: number) => `/api/develop/sessions/${id}`;
const q = (params: Record<string, string | number | undefined>) => {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") s.set(k, String(v));
  const out = s.toString();
  return out ? `?${out}` : "";
};

export const loadFacts = (id: number) => getJson<Facts>(`${at(id)}/git`);
export const loadDiff = (id: number, scope: Scope, turn?: number) => getJson<{ diff: SessionDiff }>(`${at(id)}/diff${q({ scope, turn })}`).then((d) => d.diff);
/** The lines of the session's files that hold `text` (Files' search; docs/develop.md#taken-from-orca). */
export const grepFiles = (id: number, text: string) => getJson<GrepResult>(`${at(id)}/grep${q({ q: text })}`);
export const loadTree = (id: number, path: string) => getJson<{ tree: TreeListing }>(`${at(id)}/tree${q({ path })}`).then((d) => d.tree);
export const loadFile = (id: number, path: string) => getJson<{ file: FileView }>(`${at(id)}/file${q({ path })}`).then((d) => d.file);
export const rawUrl = (id: number, path: string) => `${at(id)}/file${q({ path, raw: 1 })}`;
export const downloadUrl = (id: number, path: string) => `${at(id)}/file${q({ path, download: 1 })}`;

export const loadComments = (id: number) => getJson<{ comments: DevelopCommentView[] }>(`${at(id)}/comments`).then((d) => d.comments);
export const addComment = (id: number, c: { scope: Scope; turn?: number; path: string; oldPath?: string; side: "old" | "new"; start: number; end: number; body: string; seen?: string }) => sendJson<{ comment: DevelopCommentView }>("POST", `${at(id)}/comments`, c).then((d) => d.comment);
export const editComment = (id: number, cid: number, body: string) => sendJson<{ comment: DevelopCommentView }>("PATCH", `${at(id)}/comments/${cid}`, { body }).then((d) => d.comment);
export const deleteComment = (id: number, cid: number) => sendJson("DELETE", `${at(id)}/comments/${cid}`);
export const commentsMessage = (id: number) => getJson<{ message: string; ids: number[] }>(`${at(id)}/comments/message`);
export const commentsSent = (id: number, ids: number[]) => sendJson<{ sent: number; comments: DevelopCommentView[] }>("POST", `${at(id)}/comments/sent`, { ids });

export const loadPr = (id: number) => getJson<SessionPr>(`${at(id)}/pr`);
export const refreshPr = (id: number) => sendJson<SessionPr>("POST", `${at(id)}/pr/refresh`);
/** `checks` sends only those failing checks (the ones ticked). */
export const prMessage = (id: number, what: "checks" | "comments", checks?: { name: string; workflow: string }[]) => sendJson<{ message: string; count: number }>("POST", `${at(id)}/pr/message`, { what, ...(checks?.length ? { checks } : {}) });

// Handing in: commit, push, create the pull request (docs/develop.md#hand-in-commit-push-pull-request). An operation still running is read again with `loadHandIn`.
type Seen = { branch: string; head: string | null };
const act = (id: number, path: string, body: object) => sendJson<{ op: HandInOp }>("POST", `${at(id)}/${path}`, body).then((d) => d.op);
export const loadHandIn = (id: number) => getJson<HandInView>(`${at(id)}/handin`);
export const sendCommit = (id: number, c: Seen & { files: { path: string; stamp: string }[]; message: string }) => act(id, "commit", c);
export const draftMessage = (id: number, paths: string[]) => sendJson<{ message: string }>("POST", `${at(id)}/commit/draft`, { paths }).then((d) => d.message);
export const pushBranch = (id: number, p: Seen & { toDefault: boolean }) => act(id, "push", p);
export const createPr = (id: number, p: Seen & { title: string; body: string; base: string; draft: boolean }) => act(id, "pr/create", p);
