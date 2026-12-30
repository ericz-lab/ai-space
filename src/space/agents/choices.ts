/**
 * The answers a reply that ends with a question offers (docs/unified-shell.md#answers-to-press): the
 * agent writes them on the reply's last line, `[[choices: Commit and deploy | Only commit]]`. The
 * shell draws them as buttons, and a press sends the words as the person's next message. Pure, and
 * shared with the web. The turn is over by then: a question it waits on is the runtime's own
 * (docs/runtimes.md#live-chat).
 */

const LINE = /(?:^|\n)[ \t]*\[\[choices:([^\n]*)\]\]\s*$/;
/** The line while it is still written: any beginning of `[[choices:`, or all of it and some answers. */
const BEGUN = /(?:^|\n)[ \t]*\[(?:\[(?:c(?:h(?:o(?:i(?:c(?:e(?:s(?::[^\n]*)?)?)?)?)?)?)?)?)?$/;
/** More are not a choice but a list. */
const MAX_CHOICES = 6;

const FENCE = /^\s*(?:(?:[-+*]|\d+[.)])\s+)?(`{3,}(?=[^`]*$)|~{3,})(.*)$/;
/** Whether the words end inside a code block: a line there is shown, not meant. */
function inCode(text: string): boolean {
  let open = "";
  for (const line of text.split("\n")) {
    const [, marks = "", rest = ""] = FENCE.exec(line) ?? [];
    if (!open) open = marks;
    else if (marks.startsWith(open) && !rest.trim()) open = "";
  }
  return !!open;
}

/** A reply without its line of answers, and the answers; a press says words, so none is a slash command. `live`: its end is still being written. */
export function splitChoices(text: string, live = false): { text: string; choices: string[] } {
  const line = LINE.exec(text);
  if (line && !inCode(text.slice(0, line.index))) {
    const choices = [...new Set(line[1]!.split("|").map((s) => s.trim()).filter((s) => s && !s.startsWith("/")))].slice(0, MAX_CHOICES);
    return { text: text.slice(0, line.index).trimEnd(), choices };
  }
  const begun = live ? BEGUN.exec(text) : null;
  return { text: begun && !inCode(text.slice(0, begun.index)) ? text.slice(0, begun.index) : text, choices: [] };
}

/** Added to the prompt of an agent whose turn a person reads. */
export const choicesPrompt = [
  "--- When your reply ends with a question ---",
  "When your reply ends by asking the person to choose, or to say yes to a next step, write the answers alone on its last line:",
  "[[choices: Commit and deploy | Only commit]]",
  "They become buttons, and a press sends those words as the person's next message. One to four answers, the one you recommend first; each a few words in the person's language that say by themselves what you will do, not \"Yes\" or \"Option A\". Ask the question in the words above the line as usual, and do not mention the line. Leave it out when nothing is asked or the answer is open.",
].join("\n");
