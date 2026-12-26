import { existsSync } from "node:fs";
import { join } from "node:path";
import { isFields, type Fields } from "../decode.ts";
import type { Manifest, ManifestAgent } from "../manifest/manifest.ts";
import { type AgentView, agentView, appI18n } from "../panel/view.ts";
import type { Workspace } from "../workspace.ts";

/**
 * An app's own assistant when the app declares no agent (docs/panel.md#an-app-without-an-agent):
 * `<app>/assistant`, so every app can be talked to. It is the platform's agent with what the app says
 * about itself; `agentOf` is the one place that knows of it, and everything keyed on an agent's name
 * (chat, sessions, model, avatar) goes through that. Also here: where an app's source is and how a
 * change to it is finished, which the agents an app declares are told too.
 */

export const IMPLICIT_NAME = "assistant";

/**
 * Whether `name` is the platform's assistant for the app, not one it declares. An app with agents of its own lists
 * none and begins no conversation with it, but one begun before (it may have added those agents) goes on.
 */
export const isImplicit = (m: Pick<Manifest, "agents"> | undefined, name: string): boolean => !!m && name === IMPLICIT_NAME && !m.agents.some((a) => a.name === name);

/** The app's agent called `name`: a declared one, else its implicit assistant. */
export function agentOf(m: Manifest | undefined, name: string): ManifestAgent | undefined {
  if (isImplicit(m, name)) return implicitAgent(m!);
  return m?.agents.find((a) => a.name === name);
}

const implicitAgent = (m: Manifest): ManifestAgent => ({
  name: IMPLICIT_NAME,
  title: m.title ?? m.app,
  ...(m.description !== undefined ? { description: m.description } : {}),
  cwd: ".",
  tools: [],
  skills: [],
  memory: "none",
});

/** The implicit assistant as `GET /api/agents?implicit=1` lists it, named and translated as its app; undefined for an app with agents of its own. */
export function implicitView(m: Manifest, chat: Pick<AgentView, "runtime" | "defaultModel" | "modelOptions" | "gateway">): AgentView | undefined {
  return m.agents.length ? undefined : { ...agentView(m, implicitAgent(m), chat), ...appI18n(m), implicit: true };
}

/**
 * An app's source on this machine, `<workspace>/app-src/<app>/`. `finish`: `build` for a package source
 * installed from here with `space app build`; `channel` for one that reaches a machine another way
 * (a `deploy:` section, a deploy remote, a release), which is never done without asking.
 */
export type AppSource = { dir: string; finish: "build" | "channel" };

/** Where an app's source belongs, there or not. */
const sourceDir = (ws: Workspace, m: Manifest): string => join(ws.home, "app-src", m.app);

export async function appSource(ws: Workspace, m: Manifest): Promise<AppSource | undefined> {
  const dir = sourceDir(ws, m);
  const file = Bun.file(join(dir, "space.yaml"));
  const release = existsSync(join(dir, "space.release.yaml"));
  let doc: Fields = {};
  if (await file.exists()) {
    try {
      const raw: unknown = Bun.YAML.parse(await file.text());
      if (isFields(raw)) doc = raw;
    } catch {
      /* a declaration being edited: still the app's source */
    }
  } else if (!release) return undefined;
  // `space app build` upgrades a package only; a spec-1 app of the same name is installed by its channel.
  const packaged = m.spec === 2 && (release || doc.spec === 2);
  return { dir, finish: packaged && doc.deploy === undefined ? "build" : "channel" };
}

/** What an app's agent is told about changing the app's own code, whoever declared the agent. */
export function codePrompt(ws: Workspace, m: Manifest, source: AppSource | undefined): string {
  const lines = ["--- Changing this app's code ---"];
  if (!source) {
    lines.push(
      m.repo
        ? `The source is not on this machine yet: clone ${m.repo} to ${sourceDir(ws, m)} and change it there.`
        : `The source is not on this machine and the app names no repository: say so when a request needs a code change.`,
    );
  } else {
    lines.push(`Source: ${source.dir}. Read its AGENTS.md and follow its rules and checks.`);
    lines.push(
      source.finish === "build"
        ? `Finish with \`space app build ${m.app}\`: it installs the change and keeps the previous version; a refusal says what to fix. Then commit in ${source.dir}; push only when asked.`
        : `Finish by committing in ${source.dir}. Do not deploy: say what deploying needs (its AGENTS.md, its \`deploy:\` section or its remotes tell) and do it only after the person agrees.`,
    );
    lines.push(`Run a dev copy with \`eval "$(space app env ${m.app} --dev)"\`: your own environment points at the app's real data. When a sandbox keeps \`space\` from reaching the Space, ask to run it outside.`);
  }
  lines.push(`Never edit the installed copy in ${m.dir}: the next install replaces it.`);
  return lines.join("\n");
}

/** The implicit assistant's own words, before the app's AGENTS.md and the capability catalogue. */
export function implicitPrompt(ws: Workspace, m: Manifest, source: AppSource | undefined): string {
  return [
    [
      `You are the assistant of the app "${m.title ?? m.app}" (\`${m.app}\`) in an ai-space workspace.${m.description ? ` ${m.description}` : ""}`,
      "The person talks to you about this app: what is in it, how it works, what should change. Do what they ask instead of describing how, and say briefly what changed.",
      "Find out yourself what the files, the app's commands and its data can tell; ask only for a decision that is theirs, and before deleting anything they may want back.",
    ].join("\n"),
    [
      "--- Changing what is in this app ---",
      `Use its capabilities (listed below when it has any), else the commands its AGENTS.md names, run from ${m.dir}. Your environment holds the installed app's variables (SPACE_APP_DATA_DIR and the rest), so they act on the person's real data. Do not write to its database or files by hand while the app offers a way.`,
    ].join("\n"),
    codePrompt(ws, m, source),
    `When there is something to look at, show the app: run \`echo '[[show app:${m.app}]]'\`.`,
  ].join("\n\n");
}
