import { awayOf } from "../../space/agents/away.ts";
import type { AgentInfo } from "../api.ts";
import { useLang } from "../i18n.ts";
import type { TalkMenuItem } from "./TalkMenu.tsx";

/**
 * Where a conversation with an app's agent runs (docs/model-machines.md#the-app-there-the-conversation-here): on the
 * machine the app is on, or on this one for an app that is elsewhere. Here that is another agent, `topics@hub/assistant`,
 * which no list shows: the person sees one agent, and a choice in its model menu.
 */

/** Whom a message goes to, as a start and a conversation name them. */
export type At = { agent: string; machine: string | null };

/** The agent on its app's own machine, whichever of the two `at` is. */
export function atApp(at: At): At {
  const [app = "", name = ""] = at.agent.split("/");
  const away = at.machine === null ? awayOf(app) : undefined;
  return away ? { agent: `${away.app}/${name}`, machine: away.peer } : at;
}

/** The same agent as it runs on this machine for an app elsewhere; undefined where that is not offered. */
export function runHere(agents: AgentInfo[], at: At): AgentInfo | undefined {
  const { agent, machine } = atApp(at);
  return machine === null ? undefined : agents.find((a) => a.away?.peer === machine && `${a.away.app}/${a.name}` === agent);
}

/** The row of the model menu that says where the conversation runs, and moves it while none has begun (`onMove`). */
export function useRunsOn(agents: AgentInfo[], at: At, onMove?: (to: At) => void): TalkMenuItem | undefined {
  const { t } = useLang();
  const here = runHere(agents, at);
  if (!here) return undefined;
  const app = atApp(at), now = at.machine === null, there = app.machine ?? "";
  const row = (key: string, label: string, selected: boolean, to: At, hint?: string): TalkMenuItem => ({ key, label, selected, ...(hint ? { hint } : {}), disabled: !selected && (!onMove || !!here.stale), onPick: () => onMove?.(to) });
  return {
    key: "where",
    label: t("talk.runsOn"),
    hint: now ? t("talk.thisMachine") : there,
    sub: {
      items: [
        row("there", there, !now, app, t("talk.appIsThere")),
        row("here", t("talk.thisMachine"), now, { agent: here.id, machine: null }),
      ],
      foot: t(onMove ? "talk.runsOnSays" : "talk.runsOnStays"),
    },
  };
}
