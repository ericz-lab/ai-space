import { getJson, sendJson } from "./api.ts";

/**
 * Checkpoints and rewind (docs/develop.md#checkpoints-and-rewind): the page's reads and writes, and
 * the types mirroring the Server's (src/space/develop/rewind.ts, rewind-service.ts), kept here so the
 * page's bundle does not import the server.
 */

export type RewindWhat = "files" | "conversation" | "both";
export type FileAction = "change" | "remove" | "restore";

export type RestorePoint = { kind: "turn" | "undo"; n: number; id: string; head: string | null; branch?: string | null; runId: string | null; at: string; trigger: string | null };

export type RewindRecord = {
  id: number;
  sessionId: number;
  /** Unix ms. */
  at: number;
  turnUuid: string | null;
  turnText: string;
  point: string | null;
  what: RewindWhat | "undo" | "restore";
  undo: string | null;
  commitsAfter: number;
  counts: Record<FileAction, number> | null;
  exact: boolean;
  conversation: unknown;
  open: boolean;
  undoneAt: number | null;
};

export type Ability = { ok: true; how?: "fork" | "new" } | { ok: false; reason: string; message: string };

export type PlannedFile = { path: string; action: FileAction; mode: string | null; oldMode: string | null; additions: number | null; deletions: number | null; binary: boolean };

export type RewindPreview = {
  turn: { uuid: string; text: string; snapshot: number | null } | null;
  point: string | null;
  files: Ability;
  conversation: Ability;
  plan: { prefix: string; now: string; files: PlannedFile[]; counts: Record<FileAction, number>; staged: string[]; commitsAfter: number; refusal: { reason: string; message: string } | null } | null;
  target: { id: string; kind: "turn" | "undo"; n: number; at: string; trigger: string | null } | null;
};

export type RewindState = { git: boolean; points: RestorePoint[]; rewinds: RewindRecord[]; open: RewindRecord | null };
export type RewindDone = { record: RewindRecord; exact: boolean; differ: string[] };

const base = (id: number) => `/api/develop/sessions/${id}`;
export const loadRewind = (id: number) => getJson<RewindState>(`${base(id)}/rewind`);
export const previewRewind = (id: number, req: { turn: string } | { point: string }) => sendJson<{ preview: RewindPreview }>("POST", `${base(id)}/rewind/preview`, req);
export const doRewind = (id: number, turn: string, what: RewindWhat, expect?: string) => sendJson<RewindDone>("POST", `${base(id)}/rewind`, { turn, what, ...(expect ? { expect } : {}) });
export const undoRewind = (id: number) => sendJson<RewindDone>("POST", `${base(id)}/rewind/undo`);
export const restorePoint = (id: number, point: string, expect?: string) => sendJson<RewindDone>("POST", `${base(id)}/restore`, { point, ...(expect ? { expect } : {}) });

/** The choices a turn's dialog offers, in order, with the first one that can be done picked. */
export function choices(p: RewindPreview): { what: RewindWhat; ok: boolean; why: string }[] {
  const why = (a: Ability) => (a.ok ? "" : a.message);
  const both = p.files.ok && p.conversation.ok;
  return [
    { what: "files", ok: p.files.ok, why: why(p.files) },
    { what: "conversation", ok: p.conversation.ok, why: why(p.conversation) },
    { what: "both", ok: both, why: both ? "" : !p.files.ok ? why(p.files) : why(p.conversation) },
  ];
}

/** The default choice: both when it can, else whichever can. */
export function defaultChoice(p: RewindPreview): RewindWhat | null {
  const c = choices(p);
  return c.find((x) => x.what === "both" && x.ok)?.what ?? c.find((x) => x.ok)?.what ?? null;
}
