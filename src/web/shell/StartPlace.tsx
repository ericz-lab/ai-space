import { useCallback, useEffect, useRef, useState } from "react";
import type { ConversationMachine } from "../../space/conversations/types.ts";
import type { AgentInfo } from "../api.ts";
import { DirectoryPicker, NewProject } from "../develop/DirectoryPicker.tsx";
import { type ProjectView, loadProjects } from "../develop/develop-api.ts";
import { Glyph } from "../Glyph.tsx";
import { useLang } from "../i18n.ts";
import { TalkMenu, type TalkMenuItem } from "./TalkMenu.tsx";
import { offlineLast } from "../offline-last.ts";
import { parentOf, recentProjects, shortPath } from "./start-rules.ts";

/** How many projects the list shows before "More", and with how many it can be searched. */
const FIRST = 5;

type Read = { machine: string | null; projects: ProjectView[] | null; old?: boolean; error?: string };

/** A machine's projects; what was read stays while they are read again. */
export function useProjects(machine: string | null): { read: Read; reload: () => void } {
  const [held, setHeld] = useState<Read>({ machine, projects: null });
  const newest = useRef(0);
  const reload = useCallback(() => {
    const n = ++newest.current;
    void loadProjects(machine).then((r) => {
      if (n !== newest.current) return;
      setHeld((h) => ("projects" in r ? { machine, projects: r.projects } : { machine, projects: h.machine === machine ? h.projects : null, ...("old" in r ? { old: true } : { error: r.error }) }));
    });
  }, [machine]);
  useEffect(reload, [reload]);
  return { read: held.machine === machine ? held : { machine, projects: null }, reload };
}

/** Where a first message goes: the project it is about, or none, and the machine. Two quiet menus under the box. */
export default function StartPlace({ read, reload, machines, agents, machine, project, fixed, open, onOpen, onMachine, onProject }: {
  /** The projects of `machine`. */
  read: Read;
  reload: () => void;
  machines: ConversationMachine[];
  agents: AgentInfo[];
  machine: string | null;
  project: ProjectView | null;
  /** A copy stays where the original is, and in no other project. */
  fixed: boolean;
  /** The project menu, opened from elsewhere (the start's "Project"). */
  open: string | null;
  onOpen: (at: string | null) => void;
  onMachine: (machine: string | null) => void;
  onProject: (p: ProjectView | null) => void;
}) {
  const { t } = useLang();
  const [dialog, setDialog] = useState<"new" | "folder" | null>(null);
  // Another window, or an agent, may have added one since.
  useEffect(() => {
    if (open !== null) reload();
  }, [open !== null]);
  // The one just made is chosen before the list has it.
  const all = read.projects ?? [];
  const listed = recentProjects(project && !all.some((p) => p.id === project.id) ? [project, ...all] : all, project?.id ?? null, FIRST);
  const items: TalkMenuItem[] = [
    { key: "none", label: t("talk.noProject"), selected: !project, onPick: () => onProject(null) },
    ...listed.map((p) => ({
      key: String(p.id),
      label: p.name,
      title: p.path,
      hint: p.missing ? t("talk.folderGone") : shortPath(parentOf(p.path)),
      selected: project?.id === p.id,
      disabled: p.missing,
      onPick: () => onProject(p),
    })),
  ];
  const tail: TalkMenuItem[] = [
    { key: "new", label: t("talk.newProject"), disabled: read.old, onPick: () => setDialog("new") },
    { key: "folder", label: t("talk.otherFolder"), disabled: read.old, onPick: () => setDialog("folder") },
  ];
  const foot = read.old ? t("talk.projectsOld", { name: machine ?? t("talk.thisMachine") }) : read.error ? t("talk.projectsFailed", { error: read.error }) : read.projects ? undefined : t("talk.readingProjects");
  const taken = (p: ProjectView) => {
    setDialog(null);
    onProject(p);
    reload();
  };
  const place = (m: ConversationMachine): TalkMenuItem => {
    const shares = !agents.length || agents.some((a) => a.peer === m.name);
    return { key: m.name, label: m.name, selected: machine === m.name, disabled: !m.online || !shares, ...(m.online ? (shares ? {} : { hint: t("talk.notShared") }) : { hint: t("talk.offline") }), onPick: () => onMachine(m.name) };
  };
  const away = machines.some((m) => m.name === machine && !m.online);
  if (fixed && !machines.length) return null;
  // With none to choose there is nothing to be without.
  const none = t(read.projects && !listed.length ? "talk.openFolder" : "talk.noProject");
  return (
    <div className="tk-place">
      {!fixed && (
        <TalkMenu
          label={`${t("talk.project")}: ${project?.name ?? none}`}
          button={<><Glyph name="folder" size={14} /><span>{project?.name ?? none}</span><Glyph name="chevron" size={10} /></>}
          items={items}
          first={FIRST + 1}
          tail={tail}
          foot={foot}
          search={listed.length > FIRST ? { label: t("talk.findProject"), none: t("talk.noneFound") } : undefined}
          at={open}
          onAt={onOpen}
        />
      )}
      {machines.length > 0 && (
        <TalkMenu
          label={`${t("talk.machine")}: ${machine ?? t("talk.thisMachine")}`}
          button={<><Glyph name="screen" size={14} /><span>{machine ?? t("talk.thisMachine")}</span>{away && <small>{t("talk.offline")}</small>}<Glyph name="chevron" size={10} /></>}
          items={[{ key: "", label: t("talk.thisMachine"), selected: machine === null, onPick: () => onMachine(null) }, ...offlineLast(machines, (m) => m.online).map(place)]}
          disabled={fixed}
        />
      )}
      {dialog === "folder" && <DirectoryPicker machine={machine} known={all} onCancel={() => setDialog(null)} onAdded={taken} />}
      {dialog === "new" && <NewProject machine={machine} start={listed[0] && !listed[0].missing ? parentOf(listed[0].path) : undefined} onCancel={() => setDialog(null)} onMade={taken} />}
    </div>
  );
}
