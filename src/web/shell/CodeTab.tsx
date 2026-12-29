import { type ComponentType, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { type SessionView, loadSession, startTurn, steerTurn } from "../develop/develop-api.ts";
import { isRunning } from "../develop/develop-rules.ts";
import { type PanelProps, type PanelRequest, usePanelsApi } from "../develop/DevelopPanels.tsx";
import { type Facts, loadFacts } from "../develop/panels/api.ts";
import ChangesPanel from "../develop/panels/Changes.tsx";
import FilesPanel from "../develop/panels/Files.tsx";
import PreviewPanel from "../develop/panels/Preview.tsx";
import { useLang } from "../i18n.ts";
import { later } from "../later.tsx";
import { tellNarrow } from "../narrow.ts";
import { pollWhileVisible } from "../poll.ts";
import { EmptyState, Loading } from "../States.tsx";
import { useShell } from "./context.ts";
import { refusal } from "./ModelPill.tsx";
import type { PaneTab } from "./route.ts";
import { fileAsked, onFileAsk, started } from "./talk-state.ts";

type CodePane = Extract<PaneTab, { session: number }>;
const TerminalPanel = later(() => import("../develop/panels/Terminal.tsx"));
const BODY: Record<CodePane["kind"], ComponentType<PanelProps>> = { changes: ChangesPanel, files: FilesPanel, terminal: TerminalPanel, preview: PreviewPanel };
const KIND = { changes: "changes", files: "files", terminal: "terminal", pr: "changes" } as const;
/** As often as the Develop page reads git's facts (DevelopPanels.tsx). */
const FACTS_MS = 5_000;

/** A Develop session's changes, files, terminal or preview, in the pane: Develop's own panels (docs/develop.md#panels). */
export default function CodeTab({ tab }: { tab: CodePane }) {
  const { t } = useLang();
  const shell = useShell();
  const id = tab.session;
  const row = shell.conversations.find((c) => c.source === "develop" && c.ref === id && !c.machine);
  const [session, setSession] = useState<SessionView | null>(null);
  const [facts, setFacts] = useState<Facts | null>(null);
  const [error, setError] = useState("");
  const loads = useRef(0);
  const reloadFacts = useCallback(() => {
    const n = ++loads.current;
    loadFacts(id).then((f) => n === loads.current && setFacts(f), () => n === loads.current && setFacts(null));
  }, [id]);
  useEffect(() => {
    loadSession(id).then((d) => (setSession(d.session), setError("")), (e: Error) => setError(e.message));
    reloadFacts();
  }, [id, row?.state, row?.lastActiveAt]);
  useEffect(() => pollWhileVisible(reloadFacts, FACTS_MS), [reloadFacts]);
  const { api, request } = usePanelsApi((name) => shell.openTab({ kind: KIND[name], session: id }));
  const asked = useSyncExternalStore(onFileAsk, () => fileAsked(id), () => undefined);
  const file: PanelRequest | null = asked ? { kind: "file", path: asked.path, ...(asked.line !== undefined ? { line: asked.line } : {}), at: asked.at } : null;
  const newest = file && (!request || file.at > request.at) ? file : request;
  const say = async (text: string): Promise<string | null> => {
    if (!session) return null;
    try {
      const turn = { message: text, images: [] };
      if (isRunning(session) && session.runId) {
        const refused = await steerTurn(session.runId, turn);
        if (refused) return refused;
      }
      else {
        const run = await startTurn(session, turn);
        if (row) started(row.id, run, row.runId);
      }
      shell.reload();
      return null;
    } catch (e) {
      return refusal((e as Error).message, t);
    }
  };
  if (!session) return <div className="tk-code">{error ? <EmptyState title={t("talk.noSession", { error })} small /> : <Loading />}</div>;
  const Body = BODY[tab.kind];
  return (
    <div className="tk-code develop-tabbody" ref={tellNarrow}>
      <Body key={`${id}-${tab.kind}`} session={session} facts={facts} request={newest} api={api} onSend={say} reloadFacts={reloadFacts} />
    </div>
  );
}
