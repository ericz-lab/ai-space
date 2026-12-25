import { builtinAgentViews } from "../agents/builtin.ts";
import { type Overrides, applyToAgent, applyToApp } from "../panel/icons.ts";
import type { RegisteredApp } from "../panel/registry.ts";
import { agentView, appView } from "../panel/view.ts";
import type { PolicySubject } from "./types.ts";

/** Everything of this Space a policy can be set for, named and drawn as the panel does: ai-space's agents, the apps with theirs, the Develop projects. */
export function policySubjects(d: { apps: RegisteredApp[]; projects: { id: number; name: string }[]; icons: Overrides }): PolicySubject[] {
  const apps = d.apps.filter(({ manifest }) => manifest.status !== "archived");
  const agents = [...builtinAgentViews(), ...apps.flatMap(({ manifest }) => manifest.agents.map((a) => agentView(manifest, a)))].map((a) => applyToAgent(d.icons, a));
  const named = (v: { title: string; i18n?: PolicySubject["i18n"] }) => ({ title: v.title, ...(v.i18n ? { i18n: v.i18n } : {}) });
  return [
    ...agents.map((a) => ({ scope: { kind: "agent" as const, ref: a.id }, ...named(a), icon: a.avatar })),
    ...apps.map((e) => applyToApp(d.icons, appView(e, { hidden: false }))).map((a) => ({ scope: { kind: "app" as const, ref: a.id }, ...named(a), icon: a.icon })),
    ...d.projects.map((p) => ({ scope: { kind: "project" as const, ref: String(p.id) }, title: p.name, icon: null })),
  ];
}
