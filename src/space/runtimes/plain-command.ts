/**
 * Whether a shell command a runtime asks about is plain calls of named commands and nothing else
 * (docs/runtimes.md#space-commands): simple commands joined by `&&`, each of them a named one, every
 * word literal, so what is read here is what the shell runs. Anything the shell would expand, redirect
 * or join in another way is not plain; the exceptions are the two ways to give the command its input as it stands: a here-document with a
 * quoted delimiter, and `printf` or `echo` of literal words piped into it.
 */

/** The words of `line`: one pipeline for each part that `&&` joins, one list for each command of it. Null when the shell would do more with it than split, join and unquote. */
function pipelines(line: string): string[][][] | null {
  let out: string[] = [];
  let all: string[][] = [out];
  const chain = [all];
  let word: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (c === " " || c === "\t") {
      if (word !== null) out.push(word);
      word = null;
    } else if (c === "|" && line[i + 1] !== "|" && line[i + 1] !== "&") {
      if (word !== null) out.push(word);
      word = null;
      all.push((out = []));
    } else if (c === "&" && line[i + 1] === "&") {
      if (word !== null) out.push(word);
      word = null;
      chain.push((all = [(out = [])]));
      i++;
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
  return chain;
}

/** The words of a pipeline's one command, what only prints its input aside. */
function wordsOf([first, second, ...more]: string[][]): string[] | null {
  if (!second) return first ?? null;
  return !more.length && (first![0] === "printf" || first![0] === "echo") ? second : null;
}

/** The words of the one command `line` is. */
function words(line: string): string[] | null {
  const chain = pipelines(line);
  return chain?.length === 1 ? wordsOf(chain[0]!) : null;
}

const HEREDOC = /^([^\n]*?)[ \t]<<[ \t]?'([A-Za-z_]+)'\n([\s\S]*)$/;

/** The words of each plain call of a script; one with a here-document is a single call, the document aside. */
function plainCalls(script: string): (string[] | null)[] | null {
  const doc = HEREDOC.exec(script);
  if (!doc) return pipelines(script.replace(/\n+$/, ""))?.map(wordsOf) ?? null;
  const [, line, end, rest] = doc;
  // The delimiter's own line ends the body; anything after it would be another command.
  const lines = rest!.replace(/\n+$/, "").split("\n");
  return lines.indexOf(end!) === lines.length - 1 ? [words(line!)] : null;
}

/** `command` as a runtime names it, `/bin/zsh -lc '…'` around it or not, calls only `allowed` ones (`space app build`) and does nothing more. Naming another Space or a token is more. */
export function isPlainCall(command: string, allowed: readonly string[]): boolean {
  const outer = words(command);
  const wrapped = outer?.length === 3 && /^(?:\/(?:usr\/)?bin\/)?(?:ba|z|da)?sh$/.test(outer[0]!) && /^-l?c$/.test(outer[1]!);
  const calls = plainCalls(wrapped ? outer[2]! : command);
  return !!calls && calls.every((call) => !!call && !call.some((w) => /^--(?:url|token)(?:=|$)/.test(w)) && allowed.some((a) => a.split(" ").every((w, i) => call[i] === w)));
}
