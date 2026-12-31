import { existsSync, lstatSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { shellPath, slashed } from "./shell-path.ts";
import type { PermissionMode } from "./types.ts";

const WINDOWS = process.platform === "win32";

/**
 * What a shell command is, read without running it: its parts, whether they only read, and which files. The
 * shell is bash (sandbox.ts). The reader is strict: what it does not know (`case`, functions, arithmetic,
 * arrays) makes the whole command "not understood", and that is never read-only.
 */

/** `dynamic`: known only when it runs. `glob`: where the first unquoted `*`, `?` or `[` is, or -1. */
export type Word = { text: string; dynamic: boolean; glob: number; raw: string; secret?: boolean };
type Redirect = { op: string; target: Word };
/** One simple command. `op` joins it to the one before; `inner` are the substitutions and groups in it. */
export type Item = { op: string; assigns: string[]; words: Word[]; redirects: Redirect[]; inner: Item[][]; /** A variable that looks like a key is in its here-document, or in the words of its loop. */ secret?: boolean };
export type Parsed = { items: Item[]; /** Some part may run more than once. */ loops: boolean; /** What was not understood. */ why?: string };

class Unknown extends Error {}

/** Words that only steer what runs next: the command after them is read like any other. */
const STEER = new Set(["if", "then", "elif", "else", "while", "until", "do", "!", "{", "time"]);
const CLOSE = new Set(["fi", "done", "}"]);
const REFUSE = new Set(["case", "esac", "function", "coproc", "[[", "select"]);
/** Variables that bash itself goes by; so does every program by those of its environment. */
const STEERS = /^(BASH\w*|CDPATH|ENV|GLOBIGNORE|HOME|IFS|OLDPWD|PATH|PS4|PWD)$/;
const SECRET = /key|token|secret|passw|auth|cred/i;

class Reader {
  private i = 0;
  /** In `$(…)`: there bash 3 joins lines in comments and in every here-document, too. */
  private nested = false;
  private heredocs: { end: string; quoted: boolean; tabs: boolean; item: Item }[] = [];
  constructor(
    private readonly src: string,
    private readonly home: string,
  ) {}

  /** Commands up to `end` or the end of the text. */
  list(end: "" | ")"): Item[] {
    const items: Item[] = [];
    let op = "";
    for (;;) {
      this.blanks();
      const c = this.src[this.i];
      if (c === undefined) {
        if (end) throw new Unknown("an unclosed bracket");
        if (this.heredocs.length) throw new Unknown("a here-document without its end");
        return items;
      }
      if (c === ")") {
        if (!end) throw new Unknown("an unexpected bracket");
        this.i++;
        return items;
      }
      if (c === "\n") {
        this.i++;
        this.bodies();
        op = "\n";
        continue;
      }
      if (this.src.startsWith(";;", this.i)) throw new Unknown("case");
      const joint = this.src.startsWith("&>", this.i) ? undefined : ["&&", "||", "|&", "|", ";", "&"].find((o) => this.src.startsWith(o, this.i));
      if (joint) {
        this.i += joint.length;
        op = joint;
        continue;
      }
      items.push(this.command(op));
      op = "";
    }
  }

  private blanks(): void {
    for (;;) {
      const c = this.src[this.i];
      if (c === " " || c === "\t") this.i++;
      else if (c === "\\" && this.src[this.i + 1] === "\n") this.join();
      else if (c === "#") {
        while (this.i < this.src.length && this.src[this.i] !== "\n") this.i++;
        if (this.nested && this.src[this.i - 1] === "\\") throw new Unknown("a comment that may go on in the next line");
      } else return;
    }
  }

  /** At a backslash before a line's end. bash joins the lines first, so `$`, `<` or `&` there may go on in the next one: only between two words it is plain. */
  private join(): void {
    if (!/(?:^|\s|&&|\|\|)$/.test(this.src.slice(Math.max(0, this.i - 2), this.i)) && !/^\s/.test(this.src.slice(this.i + 2, this.i + 3))) throw new Unknown("a line that goes on in the middle of a word");
    this.i += 2;
  }

  /** What `$(` and `<(` run, from behind the bracket to its end. */
  private substitution(item: Item): void {
    const start = this.i, outer = this.heredocs, { nested } = this;
    this.heredocs = [];
    this.nested = true;
    item.inner.push(this.list(")"));
    if (this.heredocs.length || (outer.length && this.src.slice(start, this.i).includes("\n"))) throw new Unknown("a here-document that goes on behind a bracket");
    this.heredocs = outer;
    this.nested = nested;
    for (const comments of [true, false]) if (![-1, this.i - 1].includes(countedEnd(this.src, start, ")", comments))) throw new Unknown("a substitution whose end is not clear");
  }

  private command(op: string): Item {
    const item: Item = { op, assigns: [], words: [], redirects: [], inner: [] };
    let closed = false;
    for (;;) {
      this.blanks();
      const c = this.src[this.i];
      if (c === undefined || c === "\n" || c === ")" || c === ";" || c === "|" || (c === "&" && this.src[this.i + 1] !== ">")) return item;
      if (this.redirect(item)) continue;
      if (c === "(") {
        if (item.words.length || item.assigns.length || closed || this.src[this.i + 1] === "(") throw new Unknown("a bracket");
        this.i++;
        item.inner.push(this.list(")"));
        closed = true;
        continue;
      }
      const word = this.word(item);
      if (closed) throw new Unknown("words after a closed group");
      if (!item.words.length) {
        // As written: a quoted "if" is a program's name, not the shell's word.
        if (REFUSE.has(word.raw)) throw new Unknown(word.raw);
        if (!item.assigns.length && STEER.has(word.raw)) continue;
        if (!item.assigns.length && CLOSE.has(word.raw)) {
          closed = true;
          continue;
        }
        if (!item.assigns.length && word.raw === "for") {
          this.loop(item);
          return item;
        }
        if (/^[A-Za-z_]\w*\+?=/.test(word.raw)) {
          item.assigns.push(word.raw);
          continue;
        }
      }
      item.words.push(word);
    }
  }

  /** `for name in words`: the words run nothing, except the substitutions in them. The name is set as `name=…` would. */
  private loop(item: Item): void {
    this.blanks();
    const name = this.word(item).raw;
    if (!/^[A-Za-z_]\w*$/.test(name)) throw new Unknown("for");
    if (STEERS.test(name) || (name !== "_" && name in process.env)) throw new Unknown(`a loop that sets ${name}`);
    for (;;) {
      this.blanks();
      const c = this.src[this.i];
      if (c === undefined || c === ";" || c === "\n") return;
      if ("()|&<>".includes(c)) throw new Unknown("for");
      if (this.word(item).secret) item.secret = true;
    }
  }

  private redirect(item: Item): boolean {
    const m = /^(?:\d*(<<<|<<-|<<|<&|<>|<(?!\()|>>|>&|>\||>(?!\())|(&>>|&>))/.exec(this.src.slice(this.i, this.i + 24));
    if (!m) return false;
    const op = (m[1] ?? m[2])!;
    this.i += m[0].length;
    while (this.src[this.i] === " " || this.src[this.i] === "\t") this.i++;
    const target = this.word(item);
    if (!target.raw) throw new Unknown("a redirection to nothing");
    if (op === "<<" || op === "<<-") {
      // Its end is the word as it stands there: bash expands nothing in it, this reader did.
      if (/[$`\n]|^~/.test(target.raw)) throw new Unknown("a here-document with an unusual end");
      this.heredocs.push({ end: target.text, quoted: /['"\\]/.test(target.raw), tabs: op === "<<-", item });
    } else item.redirects.push({ op, target });
    return true;
  }

  /** The here-documents announced on the line that just ended. */
  private bodies(): void {
    for (const doc of this.heredocs.splice(0)) {
      const body: string[] = [];
      const own = (line: string) => (doc.tabs ? line.replace(/^\t+/, "") : line);
      /** The lines before this one that go on in it, when there are any. */
      let before: string | null = null;
      for (;;) {
        if (this.i >= this.src.length) throw new Unknown("a here-document without its end");
        const stop = this.src.indexOf("\n", this.i);
        const line = this.src.slice(this.i, stop < 0 ? undefined : stop);
        this.i = stop < 0 ? this.src.length : stop + 1;
        const ends = own(line) === doc.end;
        // Joined by a backslash two lines can be the end, and the end can be a part of the text.
        if (before !== null && (ends || own(before + line) === doc.end)) throw new Unknown("a here-document whose end is not clear");
        if (ends) break;
        body.push(line);
        before = (!doc.quoted || this.nested) && /(?<!\\)(?:\\\\)*\\$/.test(line) ? (before ?? "") + line.slice(0, -1) : null;
      }
      if (doc.quoted) continue;
      const inside = new Reader(body.join("\n"), this.home);
      while (inside.i < inside.src.length) {
        const c = inside.src[inside.i];
        if (c === "\\") inside.i += 2;
        else if (c === "$") doc.item.secret = inside.dollar(doc.item, true)?.secret || doc.item.secret;
        else if (c === "`") inside.backtick(doc.item);
        else inside.i++;
      }
    }
  }

  private word(item: Item): Word {
    const start = this.i;
    const out: Word = { text: "", dynamic: false, glob: -1, raw: "" };
    const { src } = this;
    /** Where the first `{` outside quotes is. */
    let brace = -1;
    const add = (part: Word | null) => {
      out.text += part ? part.text : "$";
      if (part?.dynamic) out.dynamic = true;
      if (part?.secret) out.secret = true;
    };
    if (src[this.i] === "~") {
      const user = /^~[\w.+-]*/.exec(src.slice(this.i))![0];
      this.i += user.length;
      if (user === "~" && this.home) out.text = this.home;
      else {
        out.text = user;
        out.dynamic = true;
      }
    } else if (/^[<>]\(/.test(src.slice(this.i, this.i + 2))) {
      this.i += 2;
      this.substitution(item);
      out.dynamic = true;
    }
    for (;;) {
      const c = src[this.i];
      if (c === undefined || " \t\n|&;<>)".includes(c)) break;
      if (c === "(") throw new Unknown("a bracket in a word");
      if (c === "\\") {
        if (this.i + 1 >= src.length) throw new Unknown("a backslash at the end");
        if (src[this.i + 1] === "\n") this.join();
        else {
          out.text += src[this.i + 1];
          this.i += 2;
        }
      } else if (c === "'") {
        const stop = src.indexOf("'", this.i + 1);
        if (stop < 0) throw new Unknown("an unclosed quote");
        out.text += src.slice(this.i + 1, stop);
        this.i = stop + 1;
      } else if (c === '"') {
        this.i++;
        for (;;) {
          const d = src[this.i];
          if (d === undefined) throw new Unknown("an unclosed quote");
          if (d === '"') break;
          if (d === "\\" && this.i + 1 < src.length) {
            const next = src[this.i + 1]!;
            if (next !== "\n") out.text += '$`"\\'.includes(next) ? next : `\\${next}`;
            this.i += 2;
          } else if (d === "$") add(this.dollar(item, true));
          else if (d === "`") add(this.backtick(item, true));
          else {
            out.text += d;
            this.i++;
          }
        }
        this.i++;
      } else if (c === "$") add(this.dollar(item, false));
      else if (c === "`") add(this.backtick(item));
      else {
        if ("*?[".includes(c) && out.glob < 0) out.glob = out.text.length;
        if (c === "{" && brace < 0) brace = this.i;
        out.text += c;
        this.i++;
      }
    }
    out.raw = src.slice(start, this.i);
    // `{a,"b c"}` and `{1..3}` are several words. A comma in quotes counts too: too much is only asked about.
    if (brace >= 0 && /,|\.\./.test(src.slice(brace, this.i))) out.dynamic = true;
    return out;
  }

  /** At a `$`: what it stands for, or null for a plain dollar sign. */
  private dollar(item: Item, quoted: boolean): Word | null {
    const rest = this.src.slice(this.i);
    const dynamic: Word = { text: "", dynamic: true, glob: -1, raw: "" };
    if (/^\$(?:\\\n|\w+(?:\\\n)+\w)/.test(rest)) throw new Unknown("a line that goes on in the middle of a word");
    if (rest.startsWith("$((") || rest.startsWith("$[")) throw new Unknown("arithmetic");
    if (rest.startsWith("$(")) {
      this.i += 2;
      this.substitution(item);
      return dynamic;
    }
    if (!quoted && rest[1] === "'") {
      const m = /^\$'(?:[^'\\]|\\[\s\S])*'/.exec(rest);
      if (!m) throw new Unknown("an unclosed quote");
      this.i += m[0].length;
      return dynamic;
    }
    if (!quoted && rest[1] === '"') throw new Unknown("a translated text");
    if (rest[1] === "{") {
      // `${x:y}` works out what is in `y`, which may run something.
      const m = /^\$\{(#?)(\w+|[@*#?])((?:\[[@*\d]+\])?(?:: ?-?\d+(?::-?\d+)?|(?::?[+\-=?]|[#%/,^])[^`$(){}'"\\\n]*)?)\}/.exec(rest);
      if (!m) throw new Unknown("an expansion");
      this.i += m[0].length;
      if (m[2] === "HOME" && !m[1] && !m[3] && this.home) return { ...dynamic, dynamic: false, text: this.home };
      return { ...dynamic, secret: SECRET.test(m[2]!) };
    }
    const m = /^\$([A-Za-z_]\w*|[\d?#$!@*-])/.exec(rest);
    if (!m) {
      this.i++;
      return null;
    }
    const name = m[1]!;
    this.i += m[0].length;
    if (name === "HOME" && this.home) return { ...dynamic, dynamic: false, text: this.home };
    if (name === "?" || name === "#" || name === "$") return { ...dynamic, dynamic: false, text: "0" };
    return { ...dynamic, secret: SECRET.test(name) };
  }

  /** `quoted`: inside double quotes, where bash takes the backslash off `\"` as well. */
  private backtick(item: Item, quoted = false): Word {
    const m = /^`((?:[^`\\]|\\[\s\S])*)`/.exec(this.src.slice(this.i));
    if (!m) throw new Unknown("an unclosed backtick");
    // bash 3 joins lines in it whatever they are in, a comment or a text in quotes.
    if (/(?<!\\)(?:\\\\)*\\\n/.test(m[1]!)) throw new Unknown("a line that goes on in backticks");
    this.i += m[0].length;
    item.inner.push(new Reader(m[1]!.replace(quoted ? /\\([`\\$"])/g : /\\([`\\$])/g, "$1"), this.home).list(""));
    return { text: "", dynamic: true, glob: -1, raw: "" };
  }
}

/**
 * Where bash 3, which macOS has, sees the end of a substitution: it counts brackets and quotes, also those in a
 * here-document, and in a comment unless `comments`. -1 for nowhere: then it runs nothing of it.
 */
function countedEnd(text: string, from: number, close: string, comments: boolean): number {
  let open = 0;
  for (let i = from; i < text.length; i++) {
    const c = text[i]!;
    if (c === close) {
      if (!open--) return i;
    } else if (close === "'") continue;
    else if (c === "\\") i++;
    else if (c === "(" && close === ")") open++;
    else if (c === "$" && text[i + 1] === "(" && close === '"') i = countedEnd(text, i + 2, ")", comments);
    else if (c === '"' || c === "`" || (c === "'" && close === ")")) i = close === "`" ? i : countedEnd(text, i + 1, c, comments);
    else if (c === "#" && comments && close === ")" && (i === from || /\s/.test(text[i - 1]!))) {
      // It joins lines in comments, too.
      do i = text.indexOf("\n", i + 1);
      while (i > 0 && text[i - 1] === "\\");
    }
    if (i < 0) return -1;
  }
  return -1;
}

/** The parts of `command`. `home` is what `~` and `$HOME` stand for. */
export function parseCommand(command: string, home = ""): Parsed {
  const loops = /\b(for|while|until)\b/.test(command);
  try {
    if (/[\0\r]/.test(command)) throw new Unknown("a control character");
    return { items: new Reader(command, home).list(""), loops };
  } catch (e) {
    if (e instanceof Unknown) return { items: [], loops, why: e.message };
    throw e;
  }
}

/** Every simple command of it, also those in groups and substitutions. */
export function simpleCommands(items: Item[]): Item[] {
  return items.flatMap((item) => [...(item.words.length || item.assigns.length || item.redirects.length || item.secret ? [item] : []), ...item.inner.flatMap(simpleCommands)]);
}

/** Words as rules are written, quotes taken off: `git commit -m a message`. */
export const wordsText = (words: Word[]): string => words.map((w) => (w.dynamic ? w.raw : w.text)).join(" ");

// ---------------------------------------------------------------- reading only

/** Whether a long flag is one of `names` or an abbreviation of it, which GNU programs and git accept (`--outp=x`). */
const abbreviates = (text: string, names: string[]) => {
  const flag = /^--([\w-]+)/.exec(text)?.[1];
  return !!flag && names.some((name) => name.startsWith(flag));
};
const short = (text: string, letters: RegExp) => /^-[^-]/.test(text) && letters.test(text.slice(1));

type Reads = {
  /** The flags that write or run something. */
  short?: RegExp;
  long?: string[];
  /** Its first plain word is a pattern, unless one of these flags gave it. */
  pattern?: { short?: RegExp; long: string[] };
  /** It writes the second file it is given; this flag is followed by a word that is no file. */
  output?: RegExp;
};
/** Whether these words after `grep` send it through folders. */
const recursive = (texts: string[]) => texts.some((t, i) => short(t, /[rR]/) || abbreviates(t, ["recursive", "dereference-recursive"]) || /^(-d|--directories=)recurse$/.test(t) || (t === "recurse" && texts[i - 1] === "-d"));
/** Whether the letters of a flag hold `-e` or `-f`; behind a letter that takes a word comes that word. */
const GREP_GIVES = /^[^ABCDdefm]*[ef]/, RG_GIVES = /^[^ABCEMTdefgjmrt]*[ef]/;
/** The flags whose word comes after them. */
const GREP_TAKES = /^(-[^-ABCDdefm]*[ABCDdefm]|--(include|exclude|exclude-dir|include-dir|regexp|file|(after-|before-)?context|max-(count|depth)|binary-files|directories|devices|label|threads))$/;
const RG_TAKES = /^(-[^-ABCEMTdefgjmrt]*[ABCEMTdefgjmrt]|--(i?glob|type|type-not|type-add|type-clear|regexp|file|replace|(after-|before-)?context|max-(count|depth|columns|filesize)|threads|encoding|engine|sortr?|colors?|ignore-file|(path|(field-)?(context|match))-separator|(dfa|regex)-size-limit|hyperlink-format))$/;
const GREP: Reads = { pattern: { short: GREP_GIVES, long: ["regexp", "file"] } };
/** Programs that read files and print them, whatever their other flags. */
const READERS: Record<string, Reads> = {
  ...Object.fromEntries("cat head tail wc ls stat du df nl tac rev cut comm paste fold fmt column expand unexpand od hexdump strings md5 md5sum sha1sum sha256sum sha512sum shasum cksum realpath readlink cmp diff test [".split(" ").map((name) => [name, {}])),
  file: { short: /C/, long: ["compile"] },
  tree: { short: /[oR]/, long: ["output"] },
  sort: { short: /[oT]/, long: ["output", "compress-program", "temporary-directory", "files0-from"] },
  uniq: { output: /^(-\w*[fsw]|--(skip-fields|skip-chars|check-chars))$/ },
  xxd: { short: /r/, output: /^-(c|cols|g|groupsize|l|len|n|name|o|offset|s|seek|skip)$/ },
  base64: { short: /o/, long: ["output"] },
  grep: GREP,
  egrep: GREP,
  fgrep: GREP,
  rg: { long: ["pre", "pre-glob", "hostname-bin"], pattern: { short: RG_GIVES, long: ["regexp", "file", "files", "type-list"] } },
  fd: { short: /[xX]/, long: ["exec", "exec-batch"], pattern: { long: [] } },
};
/** Programs that touch no file at all. */
const SILENT = new Set("echo printf true false : pwd whoami id uname arch uptime nproc sw_vers sleep which type exit tr seq expr basename dirname".split(" "));
const VERSIONED = new Set("bun node deno npm pnpm yarn python python3 pip pip3 ruby go cargo rustc java gcc clang make cmake swift tsc docker gh uv git".split(" "));
const FIND_ACTS = /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls|files0-from)$/;

const GIT_READS = new Set("status log diff show rev-parse ls-files ls-tree cat-file describe blame shortlog grep rev-list merge-base name-rev for-each-ref show-ref count-objects whatchanged diff-tree diff-index diff-files check-ignore".split(" "));
const GIT_ACTS = ["output", "ext-diff", "textconv", "filters", "no-index", "open-files-in-pager", "contents"];
/** Git's own flags that take the next word. */
const GIT_VALUED = /^(-[Cc]|--git-dir|--work-tree|--namespace)$/;
const GIT_LISTS: Record<string, RegExp> = {
  branch: /^(-a|-r|-v|-vv|-av|-avv|-l|--list|--all|--remotes|--verbose|--show-current|--no-color|--sort=.*|--format=.*)$/,
  tag: /^(-l|--list|-n\d*|--sort=.*|--format=.*)$/,
  remote: /^(-v|--verbose)$/,
};

export type Judged = { readOnly: true; /** Files and directories it reads, absolute, as the shell would open them. */ paths: string[]; /** Where it finds more files than it names. */ finds: Finds[] } | { readOnly: false; why: string };
const no = (why: string): Judged => ({ readOnly: false, why });

/** Whether `command` run in `cwd` changes nothing and reaches nothing but the files it names. */
export function readsOnly(command: string, opts: { cwd: string; home?: string }): Judged {
  const { items, loops, why } = parseCommand(command, opts.home);
  if (why) return no(`it has ${why}, which is not checked`);
  const all = simpleCommands(items);
  if (!all.length) return no("it is empty");
  if (loops && all.some((item) => item.words[0]?.text === "cd")) return no("it changes directory in a loop");
  const paths: string[] = [];
  const finds: Finds[] = [];
  const verdict = walk(items, new Set([opts.cwd]), paths, finds);
  return verdict ? no(verdict) : { readOnly: true, paths: [...new Set(paths)], finds };
}

/** Whether a command surely changes nothing, wherever it runs; which files it reads is not judged here. */
export const isReadOnlyCommand = (command: string): boolean => readsOnly(command, { cwd: "/" }).readOnly;

/**
 * Judges the items in order and collects their paths; returns why not, or null. A `cd` moves what follows: after
 * `&&` surely, after anything else perhaps, and then a relative path counts from every place it may be in.
 */
function walk(items: Item[], start: Set<string>, paths: string[], finds: Finds[]): string | null {
  let sure = start;
  let maybe = new Set(start);
  for (const item of items) {
    if (item.op !== "&&") sure = maybe;
    for (const inner of item.inner) {
      const why = walk(inner, new Set(sure), paths, finds);
      if (why) return why;
    }
    if (item.assigns.some((a) => !/^(LC_\w+|LANG|TZ|NO_COLOR|FORCE_COLOR|CI)=/.test(a)) || (item.assigns.length && !item.words.length)) return "it sets a variable";
    const add = (word: Word) => {
      const found = pathsOf(word, sure);
      if (found) paths.push(...found);
      return !!found;
    };
    if (item.secret || item.redirects.some(({ op, target }) => op === "<<<" && target.secret)) return "it prints a secret";
    for (const { op, target } of item.redirects) {
      if (op === "<<<" || ((op === ">&" || op === "<&") && /^(\d+-?|-)$/.test(target.text))) continue;
      if (op === "<" || op === "<&") {
        if (!add(target)) return "it reads a file whose name is not known before it runs";
      } else if (target.dynamic || target.text !== "/dev/null") return "it writes to a file";
    }
    const [name, ...args] = item.words;
    if (!name) continue;
    if (name.text === "cd" && !name.dynamic) {
      const to = args[0];
      if (args.length !== 1 || !to?.text || to.dynamic || to.glob >= 0 || to.text.startsWith("-")) return "it changes to a directory that is not known before it runs";
      const there = pathsOf(to, sure);
      if (!there) return "it changes to a directory that is not known before it runs";
      sure = new Set(there);
      maybe = new Set([...maybe, ...sure]);
    } else {
      const why = program(name, args, sure, add);
      if (why) return why;
      finds.push(...findsOf(item, sure));
    }
    paths.push(...sure);
  }
  return null;
}

const allKnown = <T>(list: (T | null)[]): T[] | null => (list.some((x) => x === null) ? null : list.flatMap((x) => (x === null ? [] : [x])));

const standsForParent = (name: string) => name.startsWith(".") && new Bun.Glob(name).match("..");

/** The paths a word names from each directory; a pattern counts as its directory and the links in it. Null when unknown. */
function pathsOf(word: Word, cwds: Set<string>): string[] | null {
  if (word.dynamic) return null;
  if (word.glob < 0) return allKnown([...cwds].map((cwd) => shellPath(word.text, cwd)));
  if (WINDOWS && word.text.includes("\\")) return null;
  const cut = word.text.lastIndexOf("/", word.glob) + 1;
  const rest = word.text.slice(cut);
  // bash 3 takes `.*` for `..`, too.
  if (rest.split("/").some((name, i, all) => name === ".." || (i < all.length - 1 && standsForParent(name)))) return null;
  const dirs = allKnown([...cwds].map((cwd) => shellPath(word.text.slice(0, cut), cwd)));
  return dirs && dirs.flatMap((dir) => {
    try {
      const links = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isSymbolicLink() && (rest.includes("/") || new Bun.Glob(rest).match(e.name)));
      return [dir, ...links.map((e) => join(dir, e.name))];
    } catch {
      return [dir];
    }
  });
}

/** How many of a program's words name files, when a word after a flag of `valued` is none. */
function filesIn(texts: string[], valued: RegExp): number {
  let n = 0;
  for (let i = 0; i < texts.length; i++) {
    if (texts[i] === "--") return n + texts.length - i - 1;
    if (valued.test(texts[i]!)) i++;
    else if (!/^-./.test(texts[i]!)) n++;
  }
  return n;
}

/** Why the program does more than read, or null; `add` notes a path it reads and says whether it is known. */
function program(word: Word, args: Word[], cwds: Set<string>, add: (word: Word) => boolean): string | null {
  const name = word.text.replace(/^(\/usr)?\/bin\//, "");
  if (word.dynamic || (word.glob >= 0 && name !== "[")) return "the program is not known before it runs";
  const texts = args.map((a) => a.text);
  const unknown = `the words after ${name} are not known before it runs`;
  if (args.length === 1 && VERSIONED.has(name) && !args[0]!.dynamic && /^(--version|-v|-V|version)$/.test(texts[0]!)) return null;
  // `-v 'a[$(id)]'` runs what is in the brackets.
  if ((name === "printf" || name === "test" || name === "[") && args.some((a) => a.text === "-v" || (name === "printf" && a.text.startsWith("-v")) || (a.dynamic && (name === "printf" ? a === args[0] : a.text.includes("{"))))) return `${name} -v may run something`;
  if (SILENT.has(name)) return args.some((a) => a.secret) ? "it prints a secret" : null;
  if (args.some((a) => a.dynamic)) return unknown;
  // A file may be called `-delete`: a pattern at the start of a word could become a flag.
  const loose = args.some((a) => a.glob === 0);
  /** A path inside a flag: `--file=x`, `-f/etc/x`. */
  const inFlag = (a: Word) => {
    const at = a.text.includes("=") ? a.text.indexOf("=") + 1 : a.text.search(WINDOWS ? /[a-z]:.|[\\/]|~|\.\./i : /\/|~|\.\./);
    return at > 0 && (WINDOWS ? /[\\/~:]|\.\./ : /[/~]|\.\./).test(a.text.slice(at)) ? add({ ...a, text: a.text.slice(at), glob: -1 }) : true;
  };
  const files = (list: Word[]) => list.every((a) => (/^-./.test(a.text) ? inFlag(a) : add(a)));

  // bash 3 takes `.*` for `..`, too, and these go into a folder they are given.
  const goesIn = READERS[name] === GREP ? recursive(texts) : name === "ls" ? !texts.some((t) => short(t, /d/) || abbreviates(t, ["directory"])) : /^(rg|fd|find|tree|du|diff)$/.test(name);
  if (goesIn && args.some((a) => a.glob >= 0 && standsForParent(a.text.replace(/^.*\//, "")))) return unknown;
  const reader = Object.hasOwn(READERS, name) ? READERS[name] : undefined;
  if (reader) {
    const bad = texts.find((t) => (reader.short && short(t, reader.short)) || (reader.long && abbreviates(t, reader.long)));
    if (bad) return `${name} ${bad} does more than read`;
    if ((loose && (reader.short || reader.long)) || (reader.output && args.some((a) => a.glob >= 0))) return unknown;
    const { pattern } = reader;
    const given = !pattern || texts.some((t) => (pattern.short && short(t, pattern.short)) || abbreviates(t, pattern.long));
    const first = given ? -1 : texts.findIndex((t) => !/^-./.test(t));
    if (reader.output && filesIn(texts, reader.output) > 1) return `${name} writes its second file`;
    return files(args.filter((_, i) => i !== first)) ? null : unknown;
  }
  if (loose) return unknown;
  switch (name) {
    case "find": {
      const act = texts.find((t) => FIND_ACTS.test(t));
      return act ? `find ${act} does more than read` : files(args) ? null : unknown;
    }
    case "command":
      return texts[0] === "-v" || texts[0] === "-V" ? null : "it runs another program";
    case "set":
      return !texts.length ? "it prints the environment" : texts.every((t) => /^([-+][euxo]+|pipefail)$/.test(t)) ? null : "it changes the shell";
    case "hostname":
      return texts.every((t) => /^-[sf]$/.test(t)) ? null : "it may set the host's name";
    case "date":
      return texts.every((t, i) => /^(\+.*|-[uRjn]+|-I\w*|--(utc|iso-8601|rfc-\w+|date)(=.*)?|-[drvf])$/.test(t) || /^-j?[drvf]$/.test(texts[i - 1] ?? "")) ? null : "it may set the clock";
    case "jq": {
      if (texts.some((t) => /\benv\b|\$ENV|\b(include|import)\b/.test(t))) return "the filter reads more than its input";
      const given = texts.some((t) => short(t, /[fL]/) || abbreviates(t, ["from-file", "library-path"]));
      const first = given ? -1 : texts.findIndex((t) => !/^-./.test(t));
      return files(args.filter((_, i) => i !== first)) ? null : unknown;
    }
    case "sed":
      return sed(args, files) ? null : "this sed script may write or run something";
    case "awk":
      return awk(args, files) ? null : "this awk program may write or run something";
    case "git":
      return git(args, cwds, add);
  }
  return `${name || "it"} is not known to only read`;
}

/** Lines printed or dropped, and plain replacements printed; not `w`, `r`, `e`, `-i` or a script from a file. */
function sed(args: Word[], files: (list: Word[]) => boolean): boolean {
  const scripts: Word[] = [];
  const rest: Word[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (/^-[nEr]+$/.test(a.text)) continue;
    if (a.text === "-e" && args[i + 1]) scripts.push(args[++i]!);
    else if (a.text.startsWith("-")) return false;
    else rest.push(a);
  }
  if (!scripts.length) scripts.push(...rest.splice(0, 1));
  // Some seds take a slash in `[…]` for the end and some do not, so a pattern has none there. A `]` right after `[` is a member.
  const pattern = String.raw`(?:[^/\\\n[]|\\[^\n]|\[(?!\^?\])[^\]/\n]+\])*`;
  const address = String.raw`(?:\d+|\$|\/${pattern}\/)`;
  const one = new RegExp(String.raw`^\s*(?:${address}(?:,\+?${address})?)?\s*!?\s*(?:[pdq=]|s\/${pattern}\/(?:[^/\\\n]|\\[^\n])*\/[gpiI\d]*)?\s*$`);
  // A `;` inside a pattern splits it into halves that do not match: refused, which is the safe side.
  return !!scripts.length && scripts.every((s) => s.text.split(/[;\n]/).every((part) => one.test(part))) && files(rest);
}

function awk(args: Word[], files: (list: Word[]) => boolean): boolean {
  const rest = [...args];
  while (rest[0]?.text.startsWith("-")) {
    const flag = rest.shift()!.text;
    if (flag === "-F" || flag === "-v") rest.shift();
    else if (!/^-F.+$/.test(flag) && !/^-v\w+=/.test(flag)) return false;
  }
  const script = rest.shift();
  // A program can open files, pipes and the environment by itself.
  return !!script && !/system|getline|ARGV|ENVIRON|PROCINFO|[>|@]/.test(script.text) && files(rest);
}

/** Where git's own command `name` is in its words, or -1: `git log -S grep` is no grep. */
function gitSubcommand(texts: string[], name: string): number {
  let at = 0;
  while (texts[at]?.startsWith("-")) at += GIT_VALUED.test(texts[at]!) ? 2 : 1;
  return texts[at] === name ? at : -1;
}

function git(args: Word[], cwds: Set<string>, add: (word: Word) => boolean): string | null {
  const rest = [...args];
  let places = [...cwds];
  while (rest[0]?.text.startsWith("-")) {
    const flag = rest.shift()!.text;
    if (flag === "--no-pager" || flag === "--no-optional-locks") continue;
    const dir = flag === "-C" ? rest.shift() : undefined;
    if (!dir || dir.glob >= 0 || !add(dir)) return `git ${flag} may run something`;
    places = pathsOf(dir, new Set(places)) ?? [];
  }
  // A project's own files can hold a bare repository, and its config can name programs that git runs.
  if (places.some(bareAbove)) return "it runs in a git repository without a work tree, whose settings can run programs";
  const [sub, ...words] = rest;
  const texts = words.map((w) => w.text);
  const first = texts[0] ?? "";
  if (!sub) return null;
  const acts = texts.find((t) => abbreviates(t, GIT_ACTS) || (sub.text === "grep" && short(t, /[Of]/)));
  if (acts) return `git ${sub.text} ${acts} does more than read the repository`;
  // Git takes a path outside the repository as a file to compare, so it is one more file read.
  for (const word of words) if ((/^(\/|~)|(^|\/)\.\.(\/|$)/.test(slashed(word.text)) || (WINDOWS && /^[a-z]:/i.test(word.text))) && !add(word)) return "it reads a file whose name is not known before it runs";
  if (GIT_READS.has(sub.text)) return null;
  const list = Object.hasOwn(GIT_LISTS, sub.text) ? GIT_LISTS[sub.text] : undefined;
  if (list && texts.every((t) => list.test(t))) return null;
  if (list && sub.text !== "remote" && /^(-l|--list|--contains|--merged|--no-merged|--points-at)$/.test(first) && texts.slice(1).every((t) => !t.startsWith("-") || list.test(t))) return null;
  const plain = texts.slice(1).every((t) => !t.startsWith("-"));
  if (sub.text === "remote" && first === "get-url" && plain) return null;
  if (sub.text === "stash" && (first === "list" || first === "show")) return null;
  if (sub.text === "worktree" && first === "list") return null;
  if (sub.text === "reflog" && (!first || first === "show")) return null;
  if (sub.text === "config" && /^(--get|--get-all|--list|-l|get|list)$/.test(first) && plain) return null;
  return `git ${sub.text} is not known to only read`;
}

// ---------------------------------------------------------------- files it prints without naming them

/** Files that a pattern stands for, or that a program finds by itself in the folders it is given. */
export type Finds = {
  /** The folder the pattern starts in, and the pattern's names below it. */
  dir: string;
  pattern: string[];
  /** Goes through the folders: into which, and which files count, both by their path. */
  deep?: { enters(path: string): boolean; prints(path: string): boolean };
  /** `git grep` goes through the files git knows and no others: those that these paths name, or all below the folder. */
  tracked?: string[];
};
/** They print names, not what is in the files. */
const NAMES_ONLY = new Set("ls stat du find fd realpath readlink tree test [".split(" "));

/** Where a program finds files to print. What a script does is not seen here. */
export function findsOf({ op, words, redirects }: Item, cwds: Iterable<string>): Finds[] {
  const name = base(words[0]);
  const args = words.slice(1);
  const texts = args.map((a) => a.text);
  // `git -C dir grep x`: the folder comes before.
  const start = name === "git" ? gitSubcommand(texts, "grep") + 1 : 0;
  const known = (word: Word) => !word.dynamic && word.text !== "";
  const silent = NAMES_ONLY.has(name) || SILENT.has(name) || (name === "rg" && texts.includes("--files"));
  const patterns = [...(silent ? [] : args), ...redirects.filter((r) => r.op === "<").map((r) => r.target)].filter((w) => known(w) && w.glob >= 0);
  const at = (word: Word, deep?: Finds["deep"]) => [...cwds].flatMap((cwd): Finds[] => {
    const cut = word.glob < 0 ? word.text.length : word.text.lastIndexOf("/", word.glob) + 1;
    const dir = shellPath(word.text.slice(0, cut) || ".", cwd);
    return dir === null ? [] : [{ dir, pattern: word.text.slice(cut).split("/").filter(Boolean), ...(deep ? { deep } : {}) }];
  });
  const found = patterns.flatMap((word) => at(word));

  const grep = /^[ef]?grep$/.test(name), rg = name === "rg" && !silent, gitGrep = start > 0;
  if (!(grep && recursive(texts)) && !rg && !gitGrep && name !== "diff") return found;
  // A word that a flag takes, and the first one left, which is what is looked for, are no folders.
  const takes = rg ? RG_TAKES : GREP_TAKES;
  const given = name === "diff" || texts.some((t) => short(t, rg ? RG_GIVES : GREP_GIVES) || abbreviates(t, ["regexp", "file"]));
  const plain = args.filter((a, i) => i >= start && known(a) && !/^-./.test(a.text) && !(i > start && takes.test(texts[i - 1]!)));
  if (gitGrep) {
    const dirs = args.slice(0, start - 1).reduce((at, a, i) => (texts[i - 1] === "-C" ? at.flatMap((dir) => shellPath(a.text, dir) ?? []) : at), [...cwds]);
    const from = texts.indexOf("--", start), odd = (a: Word) => /[*?[\\]|^:/.test(a.text);
    // A name that is no file is a commit, whose files are not looked at.
    const named = from < 0 ? plain.slice(given ? 0 : 1).filter((a) => odd(a) || dirs.some((dir) => existsSync(shellPath(a.text, dir) ?? ""))) : args.slice(from + 1);
    const unsure = args.slice(start).some((a) => a.dynamic);
    if (!texts.some((t) => abbreviates(t, ["no-index", "untracked", "recurse-submodules", "git-dir", "work-tree"]))) {
      // `git ls-files` leaves out more than `git grep` where a pattern says what to leave out.
      const tracked = unsure ? [] : named.map((a) => a.text).filter((t) => !/^:(\/?[!^]|\([^)]*exclude).*[*?[\\]/.test(t));
      return [...found, ...dirs.map((dir): Finds => ({ dir: unsure ? repository(dir) : dir, pattern: [], tracked }))];
    }
    // With files git does not know: all of the repository, unless each name is a plain one.
    const each = named.length && !unsure && !named.some(odd) ? named.flatMap((a) => dirs.flatMap((dir) => shellPath(a.text, dir) ?? [])) : dirs.map(repository);
    return [...found, ...each.map((dir): Finds => ({ dir, pattern: [], deep: { enters: () => true, prints: () => true } }))];
  }
  const roots = plain.slice(given ? 0 : 1).filter((a) => a.glob >= 0 || at(a).some(({ dir }) => existsSync(dir)));
  const names = grep ? grepGlobs(args) : [], files = names.filter((g) => g.flag !== "exclude-dir");
  const kept = (entry: string) => (files.findLast((g) => g.glob.match(entry)) ?? { flag: files[0]?.flag === "include" ? "exclude" : "include" }).flag === "include";
  // These types have names that begin with a dot, and such a file is searched like one that `-g` names.
  const all = texts.some((t, i) => short(t, /^[^ABCEMTdefgjmrt]*[u.]/) || /^--(hidden|no-ignore|unrestricted|type-add)/.test(t) || (rg && /^(-[^-ABCEMTdefgjmrt]*t|--type)=?(all|sh|zsh|ruby|vim|vimscript)$/.test(/^(-[^-ABCEMTdefgjmrt]*t|--type)$/.test(t) ? t + texts[i + 1] : t)));
  const globs = rg ? rgGlobs(args) : [];
  /** The last glob that names it decides, also over what rg would skip by itself. */
  const said = (path: string) => globs.findLast((g) => g.names(path))?.keep;
  const own = (path: string) => slashed(path).replace(/^.*\//, "");
  const deep = {
    enters: (path: string) => said(path) ?? (!names.some((g) => g.flag === "exclude-dir" && g.glob.match(own(path))) && (!rg || all || !/^(\.|node_modules$)/.test(own(path)))),
    prints: (path: string) => said(path) ?? (!globs.some((g) => g.keep) && kept(own(path)) && (!rg || all || !own(path).startsWith("."))),
  };
  // `ls | rg x` reads what it is given; the others go through the folder they are in.
  const here = roots.length || name === "diff" || (rg && op === "|") ? [] : [...cwds].map((dir): Finds => ({ dir, pattern: [], deep }));
  return [...found, ...roots.flatMap((word) => at(word, deep)), ...here];
}

/** Which files a recursive grep takes: the last flag that names one decides, and where none does the first says what is left. */
function grepGlobs(args: Word[]): { flag: string; glob: Bun.Glob }[] {
  return args.flatMap((arg, i) => {
    const m = /^--(include|exclude|exclude-dir)(?:=([\s\S]*))?$/.exec(arg.text);
    const word = m?.[2] === undefined ? args[i + 1] : arg, text = m?.[2] ?? word?.text;
    if (!m || !word || !text || (word.dynamic && /[$`]/.test(word.raw))) return [];
    // How much of a path it is held against differs, and the shell may make more words of one alone.
    if (m[1] !== "include" && (text.includes("/") || (word !== arg && (word.glob >= 0 || word.dynamic)))) return [];
    // macOS holds a pattern against the whole path, where `*` goes over a `/`: only `name` and `*end` surely leave a file out.
    const loose = m[1] === "include" && !/^\*?[^*?[/]+$/.test(text);
    // `{a,b}` is the shell's; what is left of it in quotes is only text.
    return [{ flag: m[1]!, glob: new Bun.Glob(loose ? "*" : (word.dynamic ? text : text.replace(/[{}]/g, "\\$&")).replace(/^!/, "\\!")) }];
  });
}

/** The files that `-g` and `--iglob` of rg name, to search or, after a `!`, to leave out. */
function rgGlobs(args: Word[]): { keep: boolean; names(path: string): boolean }[] {
  return args.flatMap((arg, i) => {
    const m = /^(?:--(i?)glob(?:=([\s\S]*))?|-[^-ABCEMTdefgjmrt]*g=?([\s\S]*))$/.exec(arg.text);
    const word = m?.[2] || m?.[3] ? arg : args[i + 1], value = m?.[2] ?? (m?.[3] || word?.text);
    if (!m || !word || !value) return [];
    const keep = !value.startsWith("!"), text = value.replace(/^!?\/?/, "");
    // From which folder it counts is not looked at: such a glob names too much, so it leaves nothing out.
    if (word.dynamic ? !keep || /[$`]/.test(word.raw) : !keep && text.includes("/")) return [];
    const glob = new Bun.Glob((m[1] ? text.toLowerCase() : text).replace(/^!/, "\\!"));
    return [{ keep, names: (path) => (m[1] ? slashed(path).toLowerCase() : slashed(path)).split("/").some((_, at, parts) => glob.match(parts.slice(at).join("/"))) }];
  });
}

/** Also a link to nothing. */
const isThere = (path: string) => {
  try {
    return !!lstatSync(path);
  } catch {
    return false;
  }
};

/** The top of the repository `dir` is in, or `dir`. */
function repository(dir: string): string {
  for (let at = join(dir, "."); ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return at;
    if (dirname(at) === at) return dir;
  }
}

/** Whether git run in `dir` would find a bare repository before a real one. */
function bareAbove(dir: string): boolean {
  for (let at = join(dir, "."); ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return false;
    // HEAD may be a link to nothing; `commondir` says that the rest is in another folder.
    if (isThere(join(at, "HEAD")) && (existsSync(join(at, "commondir")) || (existsSync(join(at, "objects")) && existsSync(join(at, "refs"))))) return true;
    if (dirname(at) === at) return false;
  }
}

// ---------------------------------------------------------------- what else a command is

const NETWORK = new Set("curl wget http https xh ssh scp sftp rsync ftp nc ncat netcat telnet dig nslookup host ping traceroute gh glab docker podman kubectl helm aws gcloud az fly flyctl vercel wrangler netlify heroku terraform brew apt apt-get dnf yum pacman apk pip pip3 uv uvx pipx poetry conda npx bunx pnpx mvn gradle psql mysql redis-cli mongosh".split(" "));
const NETWORK_SUB: Record<string, RegExp> = {
  git: /^(clone|fetch|pull|push|ls-remote|submodule|lfs)$/,
  bun: /^(install|i|ci|add|a|update|upgrade|publish|create|c|x|outdated|audit|info|remove|rm)$/,
  npm: /^(install|i|ci|add|update|up|upgrade|publish|create|init|exec|x|view|info|outdated|audit|login|uninstall)$/,
  pnpm: /^(install|i|add|update|up|publish|create|dlx|exec|outdated|audit|remove)$/,
  yarn: /^(install|add|upgrade|up|publish|create|dlx|outdated|audit|remove)$/,
  cargo: /^(install|fetch|update|publish|search|add|login)$/,
  go: /^(get|install|mod)$/,
  deno: /^(install|add|cache|publish)$/,
  gem: /^(install|update|push)$/,
  bundle: /^(install|update)$/,
};
const LOCAL = /^(https?:\/\/)?(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/;
/** Programs that run the rest of their words. */
const WRAPPERS = new Set("env command builtin exec nohup nice time sudo doas su stdbuf xargs timeout caffeinate find".split(" "));
/** A program without its folder, and on Windows, which runs `RM.EXE` for `rm`, without its ending. */
export const programName = (text: string): string => (WINDOWS ? slashed(text).replace(/^.*\//, "").replace(/\.(exe|com|cmd|bat)$/i, "").toLowerCase() : text.replace(/^.*\//, ""));
const base = (word: Word | undefined) => programName(word?.text ?? "");

/** The script given to `sh -c`, `bash -c` or `eval`, when it is known. */
function nestedScript(words: Word[]): string | null {
  if (base(words[0]) === "eval") return wordsText(words.slice(1));
  if (!/^(ba|z|da|k)?sh$/.test(base(words[0]))) return null;
  const at = words.findIndex((w, i) => i > 0 && /^-\w*c\w*$/.test(w.text));
  return at > 0 ? (words[at + 1]?.text ?? null) : null;
}

/**
 * Every program the command may start, with its words: also through `sudo`, `xargs`, `sh -c "…"`. After such a
 * program any word may be the next program (`sudo -u root rm`), so each is given. Null when it was not
 * understood or a program's name is known only when it runs.
 */
export function programs(command: string, home = "", depth = 0): Word[][] | null {
  const { items, why } = parseCommand(command, home);
  if (why || depth > 5) return null;
  const out: Word[][] = [];
  for (const { words } of simpleCommands(items)) {
    if (!words.length) continue;
    if (words[0]!.dynamic) return null;
    const wrapped = WRAPPERS.has(base(words[0])) ? words.slice(1).flatMap((w, i) => (/^(-|\w+=|\d+$)/.test(w.text) ? [] : [words.slice(i + 1)])) : [];
    for (const run of [words, ...wrapped]) {
      out.push(run);
      const script = nestedScript(run);
      if (script === null) continue;
      const inner = programs(script, home, depth + 1);
      if (!inner) return null;
      out.push(...inner);
    }
  }
  return out;
}

/** Whether it names a program whose work is on the network. What hides it (a script) finds the network cut off in the sandbox. */
export function wantsNetwork(command: string): boolean {
  const named = (words: string[]) => {
    const name = (words[0] ?? "").replace(/^.*\//, "");
    if (words.length === 2 && /^(--version|-V|-v|--help)$/.test(words[1]!)) return false;
    // Loopback is open in the sandbox; what else such a call would reach is cut off there.
    if ((name === "curl" || name === "wget") && words.some((w) => LOCAL.test(w)) && !words.some((w) => /^\w+:\/\//.test(w) && !LOCAL.test(w))) return false;
    if (NETWORK.has(name) || (name === "yarn" && words.length === 1)) return true;
    if (!Object.hasOwn(NETWORK_SUB, name)) return false;
    // `git -C dir push`: these flags have a value of their own.
    const sub = words.slice(1).find((w, i) => !w.startsWith("-") && !(name === "git" && GIT_VALUED.test(words[i]!)));
    return !!sub && NETWORK_SUB[name]!.test(sub);
  };
  const known = programs(command);
  if (known) return known.some((words) => named(words.map((w) => w.text)));
  const words = command.split(/[\s;|&()`"'<>{}]+/).filter(Boolean);
  return words.some((_, i) => named(words.slice(i, i + 6)));
}

/**
 * Whether a command gets the network in the sandbox. In acceptEdits commands run unasked, so only one that names
 * a network program, and was asked for that, reaches it; a script that wants it has to be run outside the sandbox.
 */
export const commandNetwork = (command: string, mode: PermissionMode): boolean => (mode === "acceptEdits" ? wantsNetwork(command) : mode !== "plan");

/**
 * Whether a command is a call of the Space's own command line (`space app list | jq .name`). The sandbox keeps
 * commands from the Space's Server and token, so this runs outside it, and is asked for unless a rule allows it.
 * Only by its text, which cannot change between the asking and the running, and only when nothing else in it
 * could use being outside: the rest reads no file and writes none.
 */
export function callsSpace(command: string): boolean {
  const { items, loops, why } = parseCommand(command);
  if (why || loops) return false;
  const parts = simpleCommands(items);
  const plain = (part: Item) => !part.assigns.length && part.redirects.every(({ op, target }) => !target.dynamic && (((op === ">&" || op === "<&") && /^(\d+-?|-)$/.test(target.text)) || target.text === "/dev/null"));
  const isSpace = (part: Item) => part.words[0]?.raw === "space";
  const filters = (part: Item) => {
    const name = part.words[0]?.raw ?? "";
    if (part.words.some((w) => w.dynamic)) return false;
    if (name === "cd") return part.words.length === 2;
    if (!/^(echo|printf|true|cat|head|tail|wc|sort|uniq|cut|jq|grep)$/.test(name) || (name === "grep" && part.words.some((w) => /^(-[^-]*[rRd]|--[rd])/.test(w.text)))) return false;
    // A program that names no file is judged as if it read the directory.
    const judged = readsOnly(wordsText(part.words), { cwd: "/nowhere" });
    return judged.readOnly && judged.paths.every((path) => path === "/nowhere");
  };
  return parts.some(isSpace) && parts.every((part) => plain(part) && (isSpace(part) || filters(part)));
}

/** Why a command is not one to run unasked even where its writes are contained: it asks for more rights, or throws work away. */
export function drastic(command: string, home = ""): string | null {
  if (/(^|[\s;|&(`])(sudo|doas|su)\s/.test(command)) return "it asks for the rights of another user";
  for (const words of programs(command, home) ?? []) {
    const name = base(words[0]);
    const args = words.slice(1);
    const texts = args.map((w) => w.text);
    if (name === "rm" && texts.some((t) => short(t, /[rR]/) || abbreviates(t, ["recursive"]))) {
      const wide = args.find((w) => !/^-./.test(w.text) && (w.dynamic || w.glob === 0 || /^(\.{0,2}\/?|\.\/\*|\/[^/]*\/?)$/.test(w.text) || (WINDOWS && /^[a-z]:[\\/]*[^\\/]*[\\/]*$/i.test(w.text)) || (home && w.text.replace(/\/$/, "") === home) || /(^|\/)(\.git|\.\.)(\/|$)/.test(w.text)));
      if (wide) return `it removes everything in ${wide.raw}`;
    }
    if (name === "git" && texts.includes("clean") && texts.some((t) => short(t, /f/) || abbreviates(t, ["force"]))) return "git clean removes files that are in no commit";
    if (name === "git" && texts.includes("reset") && texts.includes("--hard")) return "git reset --hard throws uncommitted work away";
  }
  return null;
}
