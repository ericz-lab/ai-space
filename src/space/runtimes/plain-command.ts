/**
 * Whether a shell command a runtime asks about is one plain call of a named command and nothing else
 * (docs/runtimes.md#space-commands): one simple command, every word literal, so what is read here is
 * what the shell runs. Anything the shell would expand, chain or redirect is not plain; the one
 * exception is a here-document with a quoted delimiter, whose body is the command's input as it stands.
 */

/** The words of `line`, or null when the shell would do more with it than split and unquote. */
function words(line: string): string[] | null {
  const out: string[] = [];
  let word: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (c === " " || c === "\t") {
      if (word !== null) out.push(word);
      word = null;
    } else if (c === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) return null;
      word = (word ?? "") + line.slice(i + 1, end);
      i = end;
    } else if (c === '"') {
      word ??= "";
      for (i++; line[i] !== '"'; i++) {
        const q = line[i];
        if (q === undefined || q === "$" || q === "`") return null;
        // Inside double quotes a backslash escapes these only; before a newline it joins lines.
        if (q === "\\" && '\\"$`'.includes(line[i + 1] ?? " ")) i++;
        else if (q === "\\" && line[i + 1] === "\n") return null;
        word += line[i];
      }
    } else if (/[A-Za-z0-9_@%+:,./-]/.test(c) || (c === "=" && word !== null) || c > "\u009f") {
      // zsh expands a word that begins with "=".
      word = (word ?? "") + c;
    } else return null;
  }
  if (word !== null) out.push(word);
  return out;
}

const HEREDOC = /^([^\n]*?)[ \t]<<[ \t]?'([A-Za-z_]+)'\n([\s\S]*)$/;

/** The words of a plain call, its here-document aside. */
function plainWords(script: string): string[] | null {
  const doc = HEREDOC.exec(script);
  if (!doc) return words(script.replace(/\n+$/, ""));
  const [, line, end, rest] = doc;
  // The delimiter's own line ends the body; anything after it would be another command.
  const lines = rest!.replace(/\n+$/, "").split("\n");
  return lines.indexOf(end!) === lines.length - 1 ? words(line!) : null;
}

/** `command` as a runtime names it, `/bin/zsh -lc '…'` around it or not, calls one of `allowed` (`space app build`) and does nothing more. Naming another Space or a token is more. */
export function isPlainCall(command: string, allowed: readonly string[]): boolean {
  const outer = words(command);
  const wrapped = outer?.length === 3 && /^(?:\/(?:usr\/)?bin\/)?(?:ba|z|da)?sh$/.test(outer[0]!) && /^-l?c$/.test(outer[1]!);
  const call = wrapped ? plainWords(outer[2]!) : plainWords(command);
  return !!call && !call.some((w) => /^--(?:url|token)(?:=|$)/.test(w)) && allowed.some((a) => a.split(" ").every((w, i) => call[i] === w));
}
