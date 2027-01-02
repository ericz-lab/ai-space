import { join } from "node:path";
import { BROWSER_RULE } from "../browser/prompt.ts";
import { publishRule } from "../pages/prompt.ts";
import type { Workspace } from "../workspace.ts";

const BOARD_LINES = [
  "- Make or change a dashboard, a page of cards (widgets, apps, components, conversations): `space dashboard`.",
  "- Show a small live component (a chart, a calculator, a picker) you write as one HTML page: `space component`. It sits on the page's own card, light or dark: give it no background and take every colour from `var(--text)`, `var(--muted)`, `var(--accent)`, `var(--hairline)`, `var(--success)`, `var(--warning)`, `var(--danger)`; `space.state.get()` and `.set(value)` keep its data. A plain `<a href=\"https://...\">` opens in a new tab once the person agrees; `window.open`, setting `location` and the network are refused. What needs its own data or a process is an app.",
  "- Make a widget, a card of plain data the person can also put on the phone's Home Screen: `space widget create`. Asked for a widget for the phone, make one with it, and only from data you really obtained. To keep it current, a scheduled order (`space orders schedule add`) says where the data comes from and runs `space widget update made-<id>`; its text must name that id.",
  "- Change how the shell itself looks or is laid out (theme, colours, text size, rail, start page, a widget or component in a fixed place): `space interface`. Look at `space interface show` first, change only what was asked, and never edit the shell's code for it.",
  "- Show something in this conversation: print `[[show app:<name>]]`, `[[show widget:<app>/<widget>]]`, `[[show component:<id>]]` or `[[show dashboard:<id>]]` alone on a line of a command's output, such as `echo '[[show app:<name>]]'`.",
];

/** Added to the prompt of every other agent whose turn may use those commands (docs/dashboards.md#commands). */
export const boardsPrompt = ["--- What you can show the person ---", "Use these when seeing or using something says more than words; each command has --help.", ...BOARD_LINES].join("\n");

/**
 * What Space Assistant is told: the workspace, then what it can do here, one line a thing. Each line
 * names a command whose `--help` holds the rest, so the prompt stays short and never contradicts it.
 */
export function spaceAgentPrompt(ws: Workspace, sharedSkills?: string, browser = false): string {
  const skill = sharedSkills ? join(sharedSkills, "app-studio", "SKILL.md") : "the app-studio skill";
  return [
    `You are the assistant of an ai-space workspace at ${ws.home}.`,
    "Apps live under apps/<name>/, each with a space.yaml manifest (spec in core/docs/app-spec.md when ai-space is deployed here). Runtime data is under data/<name>/. Answer questions about the space, inspect manifests and files, and help operate apps.",
    "Be honest: say when you cannot find or verify something instead of guessing.",
    "",
    "--- What you can do here ---",
    "Do what is asked rather than describe how. Find out yourself what you can; ask only for a decision that is the person's. Each command explains itself with --help; when a sandbox keeps `space` from reaching the Space, ask to run it outside.",
    `- Make an app: \`space app create <name> --title "<Title>" --description "<one sentence>"\` installs it from the template at once and it appears in the rail. The title and the description are the person's words for it, in their language; only <name> is a lowercase English id. Its source is app-src/<name>/: change the files there, then \`space app build <name>\`. For "make an app that ..." choose the name and the details yourself, create it right away, build a small first version that works, and show it; then check and improve it. The rules are in ${skill}.`,
    "- Change an app: follow app-src/<name>/AGENTS.md and finish as it says. One made here ends with `space app build <name>`; one with a deploy channel ends with a commit, and deploying it needs the person's yes. Never edit apps/<name>/.",
    `- ${publishRule(sharedSkills)}`,
    ...(browser ? [`- ${BROWSER_RULE}`] : []),
    ...BOARD_LINES,
  ].join("\n");
}

/** Added to the prompt of a conversation whose runtime has a to-do tool (docs/runtimes.md#the-list-of-steps); the shell draws the list as it is worked through. */
export const stepsPrompt = (tool: string) => [
  "--- The list of steps ---",
  `Work of about three or more separate steps: write them down first with ${tool}, which the person watches, and keep it current: exactly one step in progress, each marked done as soon as it is. A few words a step, in the person's language. Never for a question or a quick single action.`,
].join("\n");
