import { type ReactNode, type SyntheticEvent, useEffect, useState } from "react";
import { LEVELS } from "../../space/permissions/types.ts";
import type { AgentInfo } from "../api.ts";
import DevelopComposer, { type ComposerSession, type ComposerTools, type ComposerUsage, type PlainBar } from "../develop/DevelopComposer.tsx";
import { type Permission, type Turn, type TurnSettings, loadCommands, searchFiles } from "../develop/develop-api.ts";
import type { SessionReport } from "../develop/develop-composer-rules.ts";
import { useLang } from "../i18n.ts";
import { useShell } from "./context.ts";
import ModelPill, { refusal } from "./ModelPill.tsx";

/**
 * The shell's message box: Develop's (docs/develop.md#composer) with one permission, voice and one
 * round button. A Develop session keeps its files and commands; another agent has its runtime's commands.
 */

const NO_REPORT: SessionReport = { commands: null };

export default function TalkComposer({ session, develop, settings, agent, running, report = NO_REPORT, usage, placeholder, before, prefill, queueTitle, heldBy, rows, autoFocus, going = false, onWriting, onSend, onQueue, onStop, stopping = false, onSettings, modelAsked = 0, runsOn = null, queue, onQueueChange, prompts, onNew, onFork, onAside }: {
  /** What the box is of: its draft and pictures are kept under `id`. */
  session: Pick<ComposerSession, "id" | "sid" | "missing" | "runtime">;
  /** The Develop session behind it, by its number. */
  develop: number | null;
  settings: TurnSettings;
  agent: AgentInfo | undefined;
  running: boolean;
  report?: SessionReport;
  usage?: ComposerUsage;
  placeholder: string;
  before?: ReactNode;
  prefill?: PlainBar["prefill"];
  queueTitle?: ReactNode;
  heldBy?: string;
  rows?: number;
  autoFocus?: boolean;
  /** The words in the box are on their way, and shown as sent: the box looks empty, and has them again if they are refused. */
  going?: boolean;
  /** The person writes a message, or is about to: again when what it would go with changes. */
  onWriting?: () => void;
  onSend: (turn: Turn) => Promise<string | null>;
  onQueue?: (turn: Turn) => void;
  onStop?: () => void;
  stopping?: boolean;
  onSettings: (patch: { model?: string | null; permission?: Permission; effort?: string | null }) => void;
  /** Rises when something else asks for the model menu. */
  modelAsked?: number;
  /** The model the conversation's session keeps, once read. */
  runsOn?: { runtime?: string | null; model?: string | null } | null;
  queue?: Turn[];
  onQueueChange?: (queue: Turn[] | ((now: Turn[]) => Turn[])) => void;
  prompts?: string[];
  onNew?: () => void;
  onFork?: () => void;
  onAside?: (question: string) => void;
}) {
  const { t } = useLang();
  const { reload } = useShell();
  // A message refused because its model left the gateway: the box then says so too.
  const send = async (turn: Turn) => {
    const failed = await onSend(turn);
    const said = failed && refusal(failed, t);
    if (said !== failed) reload();
    return said;
  };
  // A finger in the box, the microphone or the first letter: a message is coming. (A box a page focuses by itself says nothing.)
  const [writing, setWriting] = useState<unknown>(null);
  const begins = (e: SyntheticEvent) => {
    if (!(e.target instanceof Element) || !e.target.closest(e.type === "input" ? "textarea" : "textarea, .develop-mic")) return;
    if (writing === session.id && !running) onWriting?.();
    setWriting(session.id);
  };
  useEffect(() => {
    if (writing === session.id && !running) onWriting?.();
  }, [writing, session.id, running, settings.model, settings.permission, settings.effort]);
  const [modelAt, setModelAt] = useState<"model" | "effort" | null>(null);
  useEffect(() => {
    if (modelAsked) setModelAt("model");
  }, [modelAsked]);
  const tools: ComposerTools = { ...(develop !== null ? { files: (q) => searchFiles(develop, q), commands: () => loadCommands(develop) } : { files: null, commands: null }), features: agent?.chat };
  const plain: PlainBar = {
    placeholder,
    permissions: LEVELS.map((value) => ({ value, label: t(`perms.level.${value}`), hint: t(`perms.says.${value}`) })),
    onPill: setModelAt,
    model: <ModelPill agent={agent} settings={settings} session={runsOn} begun={!!session.sid} onSettings={onSettings} at={modelAt} onAt={setModelAt} />,
    before,
    prefill,
    queueTitle,
    heldBy,
    autoFocus,
    rows,
  };
  return (
    <div className={`tk-compose${going ? " going" : ""}`} onPointerDown={begins} onInput={begins}>
      <DevelopComposer
        session={{ ...session, ...settings, state: running ? "working" : "idle" }}
        report={report}
        usage={usage}
        models={agent?.modelOptions ?? []}
        defaultModel={agent?.runtime ?? ""}
        onSend={send}
        onQueue={onQueue ?? (() => {})}
        onStop={onStop ?? (() => {})}
        stopping={stopping}
        onSettings={onSettings}
        queue={queue}
        onQueueChange={onQueueChange}
        prompts={prompts}
        onNewSession={onNew}
        onFork={onFork}
        onAside={onAside}
        tools={tools}
        plain={plain}
      />
    </div>
  );
}
