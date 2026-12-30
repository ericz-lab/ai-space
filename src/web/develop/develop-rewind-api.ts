import type { FileAction, RestorePoint } from "../../space/develop/rewind.ts";
import type { Ability, MissedSnapshot, RewindPreview as ServicePreview, RewindRecord, RewindService, RewindWhat } from "../../space/develop/rewind-service.ts";
import { getJson, sendJson } from "../api.ts";

/**
 * Checkpoints and rewind (docs/develop.md#checkpoints-and-rewind): the page's reads and writes. The
 * types come from the Server (src/space/develop/rewind.ts, rewind-service.ts) as type-only imports,
 * so the page's bundle carries none of its code.
 */

export type { FileAction, MissedSnapshot, RestorePoint, RewindRecord, RewindWhat };

/** The preview as the route answers it: the service's, with the restore point it would go to (rewind-api.ts). */
export type RewindPreview = ServicePreview & { target: Pick<RestorePoint, "id" | "kind" | "n" | "at" | "trigger"> | null };

export type RewindState = Awaited<ReturnType<RewindService["points"]>>;
export type RewindDone = Awaited<ReturnType<RewindService["rewind"]>>;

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
