import type { AutocompleteItem, AutocompleteProvider, AutocompleteSuggestions } from "@earendil-works/pi-tui";
import type { Strings } from "./strings.ts";
import { clean } from "./theme.ts";

/** The commands of the terminal chat, and what the editor completes: their names, their values, files after `@`. */

export const COMMANDS = ["help", "model", "permission", "effort", "compact", "new", "resume", "stop", "exit"] as const;
export type Command = (typeof COMMANDS)[number];

/** A message that is one of our commands; any other `/word` is the agent's own (a skill) and is sent. */
export function commandOf(text: string): { name: Command; arg: string } | null {
  const m = /^\/([a-z]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  const name = COMMANDS.find((c) => c === m?.[1]);
  return name ? { name, arg: (m![2] ?? "").trim() } : null;
}

/** The `@` word the cursor is at the end of: `@src/a`, or `@"a name with sp` once a quote opened. */
const AT = /(?:^|[\s(（【「，。：；、])(@(?:"[^"]*|[^\s"]*))$/;

/** What completes `prefix`; without the ones that cannot be written into the editor as they are, such as a file named with an escape sequence. */
const offer = (items: AutocompleteItem[], prefix: string): AutocompleteSuggestions | null => {
  const safe = items.filter(({ value }) => clean(value) === value && !value.includes("\n"));
  return safe.length ? { items: safe, prefix } : null;
};

export class Completion implements AutocompleteProvider {
  /** The text the open list answers; the editor's may be newer, since a list comes a moment after its key. */
  private answered = "";

  constructor(private readonly t: Strings, private readonly has: (command: Command) => boolean, private readonly values: (command: Command) => string[], private readonly files: (query: string) => Promise<string[]>) {}

  private named(start: string): Command[] {
    return COMMANDS.filter((c) => c.startsWith(start) && this.has(c));
  }

  /**
   * The command Enter means when `/st` and Enter came in one burst, before the list for them did: the
   * list still open is an older one, and what it has selected would run instead.
   */
  overtaken(text: string): Command | undefined {
    return /^\/[a-z]+$/.test(text) && text !== this.answered ? this.named(text.slice(1))[0] : undefined;
  }

  async getSuggestions(lines: string[], cursorLine: number, cursorCol: number): Promise<AutocompleteSuggestions | null> {
    const before = (this.answered = (lines[cursorLine] ?? "").slice(0, cursorCol));
    const at = AT.exec(before)?.[1];
    if (at !== undefined) {
      const found = await this.files(at.replace(/^@"?/, "")).catch(() => []);
      return offer(found.map((path) => ({ value: /\s/.test(path) ? `@"${path}"` : `@${path}`, label: path })), at);
    }
    if (cursorLine) return null;
    const name = /^\/([a-z]*)$/.exec(before);
    if (name) {
      return offer(this.named(name[1]!).map((c) => ({ value: c, label: `/${c}`, description: `${c === "compact" ? `${this.t.keep} ` : ""}${this.t.cmd[c]}` })), before);
    }
    const value = /^\/([a-z]+) (\S*)$/.exec(before);
    const command = COMMANDS.find((c) => c === value?.[1]);
    if (!value || !command) return null;
    const all = this.values(command);
    // A value written out needs no list: Enter then sends it at once.
    return offer(all.includes(value[2]!) ? [] : all.filter((v) => v.startsWith(value[2]!)).map((v) => ({ value: v, label: v })), value[2]!);
  }

  applyCompletion(lines: string[], cursorLine: number, cursorCol: number, item: AutocompleteItem, prefix: string) {
    const line = lines[cursorLine] ?? "";
    const start = line.slice(0, cursorCol - prefix.length);
    const command = prefix.startsWith("/") && !start;
    // A directory stays open: the next word goes on inside it.
    const word = `${command ? "/" : ""}${item.value}${item.value.endsWith("/") ? "" : " "}`;
    const next = [...lines];
    next[cursorLine] = start + word + line.slice(cursorCol);
    return { lines: next, cursorLine, cursorCol: start.length + word.length };
  }

  /** Tab completes nothing by itself. */
  shouldTriggerFileCompletion(lines: string[], cursorLine: number, cursorCol: number): boolean {
    return AT.test((lines[cursorLine] ?? "").slice(0, cursorCol));
  }
}
