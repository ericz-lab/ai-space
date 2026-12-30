import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EnvFileError, SETUP_HEADER, commentEnvText, editEnvFile, envKeyOf, isSecretKey, mask, parseEnvText, quoteEnvValue, removeEnvText, renameEnvKeysText, setEnvText } from "./env-file.ts";
import { PAGE_KEY_BLOCK } from "./gateway/edit.ts";
import { removeTemp, WINDOWS } from "./testing.ts";

/**
 * What the workspace `.env` gets from each edit. The cases come from the tests of the copies these
 * functions replaced (setup.ts `updateEnvText`, gateway/edit.ts `setEnvKeyText` / `removeEnvKeysText`,
 * peers/rename.ts `commentEnvText`) plus the lines where those copies disagreed; a case marked
 * "changed" is one whose result differs from before, every other one is the result the old code gave.
 */

const L = (...lines: string[]) => lines.join("\n");
/** `space setup` and a peer adopting a hub. */
const setup = (text: string, updates: Record<string, string>) => setEnvText(text, updates, { header: SETUP_HEADER, uncomment: true });
/** Settings → Model gateway's keys. */
const page = (text: string, key: string, value: string) => setEnvText(text, { [key]: value }, PAGE_KEY_BLOCK);

describe("the key grammar", () => {
  test("an assignment line: indentation, export and spacing around = allowed, lowercase keys too", () => {
    expect(envKeyOf("SPACE_PORT=1")).toBe("SPACE_PORT");
    expect(envKeyOf("export SPACE_PORT=1")).toBe("SPACE_PORT");
    expect(envKeyOf("  SPACE_PORT=1")).toBe("SPACE_PORT");
    expect(envKeyOf("SPACE_PORT = 1")).toBe("SPACE_PORT");
    expect(envKeyOf("my_key=1")).toBe("my_key");
    expect(envKeyOf("_X=1")).toBe("_X");
    expect(envKeyOf("SPACE_PORT=1\r")).toBe("SPACE_PORT");
    for (const line of ["# SPACE_PORT=1", "SPACE_PEER_OLD-BOX=x", "1X=1", "=nokey", "noequals", ""]) expect(envKeyOf(line)).toBeUndefined();
  });
});

describe("reading", () => {
  test("comments and blanks skipped, export and quotes stripped, the last of a key wins", () => {
    const text = L("# workspace", "SPACE_PORT=8700", "# SPACE_HUB_TOKEN=x", 'export SPACE_NAME="old name"', "", "OTHER='x y'", "=nokey", "noequals", "  IND = v ", "DUP=1", "DUP=2", "CR=v\r", "");
    expect(parseEnvText(text)).toEqual({ SPACE_PORT: "8700", SPACE_NAME: "old name", OTHER: "x y", IND: "v", DUP: "2", CR: "v" });
  });

  test("a key outside the edits' grammar is still loaded", () => {
    expect(parseEnvText("SPACE_PEER_OLD-BOX=x\n")).toEqual({ "SPACE_PEER_OLD-BOX": "x" });
  });

  test("a quoted value reads back as it was written", () => {
    expect(quoteEnvValue("a b")).toBe('"a b"');
    expect(quoteEnvValue("plain")).toBe("plain");
    expect(quoteEnvValue("")).toBe('""');
    expect(quoteEnvValue("x#y")).toBe('"x#y"');
    for (const v of ['pa"ss word', "back\\slash here", "plain", "it's", "", "CF-Access-Client-Id: a; CF-Access-Client-Secret: b"]) {
      expect(parseEnvText(`K=${quoteEnvValue(v)}`).K).toBe(v);
    }
  });

  test("secret keys and masked values", () => {
    expect(isSecretKey("SPACE_API_TOKEN")).toBe(true);
    expect(isSecretKey("SPACE_NOTIFY_DEFAULT")).toBe(true);
    expect(isSecretKey("SPACE_PG_ADMIN_URL")).toBe(true);
    expect(isSecretKey("SPACE_PORT")).toBe(false);
    expect(isSecretKey("SPACE_NOTIFY_TASKS")).toBe(false);
    expect(isSecretKey("SPACE_NOTIFY_OPS_ENABLED")).toBe(false);
    expect(mask("abcdefghijkl")).toBe("abcd…ijkl");
    expect(mask("short")).toBe("*****");
  });
});

/** What Bun's own loader makes of a `.env` in the directory it starts in; only the names of the file. */
async function bunReads(dir: string, text: string, env: Record<string, string> = {}): Promise<Record<string, string>> {
  const cwd = await mkdtemp(join(dir, "case-"));
  await writeFile(join(cwd, ".env"), text);
  await writeFile(join(cwd, "print.ts"), "console.log(JSON.stringify(process.env));");
  const base: Record<string, string | undefined> = { PATH: process.env.PATH, HOME: cwd, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, ...env };
  const child = Bun.spawn([process.execPath, "print.ts"], { cwd, env: base, stdout: "pipe", stderr: "inherit" });
  const all = JSON.parse(await new Response(child.stdout).text()) as Record<string, string>;
  // The names the shell or the system adds are none of the file's; every case uses its own short names.
  return Object.fromEntries(Object.entries(all).filter(([k]) => /^(?:[A-Z]|A[-.]B|PEM|K\d+)$/.test(k)));
}

describe("the same as Bun's own loader", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "space-bunenv-"));
  });
  afterAll(() => removeTemp(dir));

  /** Text, what ai-space reads, and what Bun reads where that is something else (the exceptions of `parseEnvText`). */
  type Row = [text: string, read: Record<string, string>, bun?: Record<string, string>];
  const ENV = { E: "from env" };
  const TABLE: Record<string, Row[]> = {
    comments: [
      ["A=x # c", { A: "x" }],
      ["A=x\t#c", { A: "x" }],
      ["A= #c", { A: "" }],
      ['A="x" # c', { A: "x" }],
      ["A='x' # it's", { A: "x" }],
      ['A="x"#c', { A: "x" }],
      ['A="x # y"', { A: "x # y" }],
      ["  # A=1\n#B=1\nC=1", { C: "1" }],
      ["A=x#c", { A: "x#c" }, { A: "x" }],
      ["A=#fff", { A: "#fff" }, { A: "" }],
    ],
    quotes: [
      ['A=" a "', { A: " a " }],
      ["A=' a '", { A: " a " }],
      ["A=` a `", { A: " a " }],
      ['A=""\nB=\'\'\nC=\nD=  \nE=1', { A: "", B: "", C: "", D: "", E: "1" }, { A: "", B: "", C: "", D: "", E: "from env" }],
      ["A=it's", { A: "it's" }],
      ['A={"a": \'b c\'}', { A: '{"a": \'b c\'}' }],
      ["A='{\"a\": 1}'", { A: '{"a": 1}' }],
      ['A="x"y\nB=1', { A: "x", B: "1" }],
      ['A="', { A: '"' }],
      ['A="open # c\nB=1', { A: '"open', B: "1" }],
      ['A="open\nB="1"', { A: '"open', B: "1" }, { A: "open\nB=" }],
      ['A="{"a": 1}"', { A: '{"a": 1}' }, { A: "{" }],
      ['A="C:\\my dir\\"\nB=1', { A: "C:\\my dir\\", B: "1" }, { A: '"C:\\my dir\\"', B: "1" }],
    ],
    "several lines": [
      ['PEM="-----BEGIN KEY-----\nQUJDREVGR0g=\n-----END KEY-----"\nB=1', { PEM: "-----BEGIN KEY-----\nQUJDREVGR0g=\n-----END KEY-----", B: "1" }],
      ["A='l1\n\n# l2\nC=l3' # c\nB=1", { A: "l1\n\n# l2\nC=l3", B: "1" }],
      ["A=`l1\nl2`\nB=1", { A: "l1\nl2", B: "1" }],
      ['A="l1\r\nl2"\r\nB=1\r\n', { A: "l1\nl2", B: "1" }],
    ],
    escapes: [
      ['A="a\\nb\\rc"', { A: "a\nb\rc" }],
      ['A="a\\tb"', { A: "a\\tb" }],
      ["A='a\\nb'", { A: "a\\nb" }],
      ["A=`a\\nb`", { A: "a\\nb" }],
      ["A=a\\nb", { A: "a\\nb" }],
      ["A='a\\'b'", { A: "a\\'b" }],
      ["A=a\\\\b\\", { A: "a\\\\b\\" }],
      ['A="a\\"b"', { A: 'a"b' }, { A: 'a\\"b' }],
      ['A="a\\\\b"', { A: "a\\b" }, { A: "a\\\\b" }],
    ],
    "$NAME": [
      ["H=h\nA=$H", { H: "h", A: "h" }],
      ["A=x${H}y.$H/z\nH=h", { H: "h", A: "xhy.h/z" }],
      ["H=h\nA=\"$H\"\nB='$H'\nC=`$H`", { H: "h", A: "h", B: "h", C: "h" }],
      ["H=$I\nI=i\nA=$H", { H: "i", I: "i", A: "i" }],
      ["A=${N:-def}", { A: "def" }],
      ["H=h\nA=${H:-def}", { H: "h", A: "h" }],
      ["H=\nA=${H:-def}", { H: "", A: "" }],
      ["A=$E", { A: "from env" }],
      ["H=h\nA=\\$H\nB='\\$H'\nC=\"\\$H\"", { H: "h", A: "$H", B: "$H", C: "$H" }],
      ["A=a$\nB=$ x\nC=${", { A: "a$", B: "$ x", C: "${" }],
      ["A=$A", { A: "$A" }],
      // A `$` in a secret: nobody defines the name, so it is not one.
      ["A=pa$word", { A: "pa$word" }, { A: "pa" }],
      ["A='$2b$10$N9qo8uLO'", { A: "$2b$10$N9qo8uLO" }, { A: "" }],
      ["A=x${N}y", { A: "x${N}y" }, { A: "xy" }],
    ],
    lines: [
      ["export A=1\n  export  B = 2 ", { A: "1", B: "2" }],
      ["A=1\r\nB=2\r\n", { A: "1", B: "2" }],
      ["A=1\nA=2", { A: "2" }],
      ["\uFEFFA=1", { A: "1" }],
      ["A-B=1\nA.B=2", { "A-B": "1", "A.B": "2" }],
      ["A: x=1", { A: "x=1" }],
      ["A B=1\njunk\n=x\nC:1\nD=a b=c", { D: "a b=c" }],
      ["A=x\u00a0", { A: "x\u00a0" }],
    ],
  };

  for (const [name, rows] of Object.entries(TABLE)) {
    test(name, async () => {
      const read = rows.map(([text]) => ({ text, read: parseEnvText(text, ENV) }));
      expect(read).toEqual(rows.map(([text, want]) => ({ text, read: want })));
      const bun = await Promise.all(rows.map(async ([text]) => ({ text, bun: await bunReads(dir, text, ENV) })));
      // `E` is the environment's own, unless the row sets it.
      expect(bun.map((r) => ({ ...r, bun: { E: ENV.E, ...r.bun } }))).toEqual(rows.map(([text, want, other]) => ({ text, bun: { E: ENV.E, ...(other ?? want) } })));
    });
  }

  test("a value that refers to itself, or round in a circle, means the environment's", () => {
    expect(parseEnvText("PATH=/x:$PATH", { PATH: "/bin" })).toEqual({ PATH: "/x:/bin" });
    expect(parseEnvText("A=1$B\nB=2$A", {}).A).toBe("12$A");
    expect(parseEnvText("A=a$_-b", { _: "/bin/x" })).toEqual({ A: "a$_-b" });
  });

  test("what ai-space writes reads back unchanged, here and in Bun, whatever other names are defined", async () => {
    const both = [
      "plain", "", " ", " a b ", "x#y", "a #b", "#", "it's", 'say "hi"', `a"b'c d`, "a`b", "`", "'", '"', "back\\slash here", "a\\nb", "end \\", "C:\\dir\\",
      "pa$word", "$E", "a$", "$$", "${E}", "${E:-x}", "\\$E", "\\\\$E", '"$E"', "a\\$E b", "$2b$10$N9qo8uLO # x",
      "l1\nl2", "-----BEGIN KEY-----\nQUJD\n-----END KEY-----\n", "a\r\nb", '{\n  "a": "it is $E \\n"\n}', "é中🚀", "\u00a0x", "a=b", "export A=1",
    ];
    const text = `${both.map((v, i) => `K${i}=${quoteEnvValue(v)}`).join("\n")}\n`;
    const want = Object.fromEntries(both.map((v, i) => [`K${i}`, v]));
    expect(parseEnvText(text, ENV)).toEqual(want);
    expect(await bunReads(dir, text, ENV)).toEqual({ ...want, E: ENV.E });
    // No form Bun reads without backslashes: ai-space still reads its own.
    for (const v of ["\"'`\n#", 'a\r"b', "a # b\\", "'\"` #$E\\\n"]) expect(parseEnvText(`K=${quoteEnvValue(v)}`, ENV)).toEqual({ K: v });
  });
});

describe("a value over several lines", () => {
  const PEM = L('PEM="-----BEGIN KEY-----', "A=1", "# not a comment", '-----END KEY-----" # mine');
  const text = L("A=0", PEM, "B=2", "");

  test("setting, removing or renaming another key leaves it whole", () => {
    expect(setup(text, { A: "9", B: "3" })).toBe(L("A=9", PEM, "B=3", ""));
    expect(removeEnvText(text, ["A"])).toBe(L(PEM, "B=2", ""));
    expect(renameEnvKeysText(text, new Map([["A", "Z"]]))).toBe(L("Z=0", PEM, "B=2", ""));
    expect(renameEnvKeysText(text, new Map([["PEM", "KEY"]]))).toBe(L("A=0", PEM.replace("PEM", "KEY"), "B=2", ""));
  });

  test("setting, removing or commenting it out takes all of it", () => {
    expect(setup(text, { PEM: "l1\nl2" })).toBe(L("A=0", 'PEM="l1\\nl2"', "B=2", ""));
    expect(removeEnvText(text, ["PEM"])).toBe(L("A=0", "B=2", ""));
    const out = commentEnvText(text, ["PEM"], "n");
    expect(out.text).toBe(L("A=0", "# n", ...PEM.split("\n").map((l) => `# ${l}`), "B=2", ""));
    expect(parseEnvText(out.text, {})).toEqual({ A: "0", B: "2" });
  });
});

describe("setting keys the way space setup does (uncomment, a new block under its header)", () => {
  test("replaces in place, uncomments, appends the rest under one header", () => {
    const text = L("# header", "SPACE_PORT=8700", "# SPACE_CHAT_MODEL=sonnet", "SPACE_API_TOKEN=", "MY_APP=1", "");
    const out = setup(text, { SPACE_PORT: "9000", SPACE_CHAT_MODEL: "opus", SPACE_API_TOKEN: "t", SPACE_NAME: "box" });
    expect(out).toBe(L("# header", "SPACE_PORT=9000", "SPACE_CHAT_MODEL=opus", "SPACE_API_TOKEN=t", "MY_APP=1", "", SETUP_HEADER, "SPACE_NAME=box", ""));
  });

  test("an empty file gets no leading blank line; a value with spaces is quoted", () => {
    expect(setup("", { A: "1" })).toBe(`${SETUP_HEADER}\nA=1\n`);
    expect(setup("", { SPACE_PEER_X_HEADERS: "CF-Access-Client-Id: a; CF-Access-Client-Secret: b" })).toContain('SPACE_PEER_X_HEADERS="CF-Access-Client-Id: a; CF-Access-Client-Secret: b"');
  });

  test("every commented form at the start of the line is taken over: #KEY=, # KEY=, # export KEY=", () => {
    expect(setup(L("#A=1", "# B=2", "# export C=3", ""), { A: "x", B: "y", C: "z" })).toBe(L("A=x", "B=y", "C=z", ""));
    // Not taken over: an indented comment, or one with a space before the = (prose such as "# Empty = off").
    expect(setup(L("  # A=1", "# A = 2", ""), { A: "x" })).toBe(L("  # A=1", "# A = 2", "", SETUP_HEADER, "A=x", ""));
  });

  test("export is dropped from a replaced line; CRLF: the replaced line loses its \\r, the others keep theirs", () => {
    expect(setup("export A=1\n", { A: "2" })).toBe("A=2\n");
    expect(setup("A=1\r\nB=2\r\n", { A: "3" })).toBe("A=3\nB=2\r\n");
  });

  test("a second run adds a second header; blank lines at the end are kept; a missing final newline is added", () => {
    const once = setup("X=1", { A: "1" });
    expect(once).toBe(L("X=1", "", SETUP_HEADER, "A=1", ""));
    expect(setup(once, { B: "2" })).toBe(L("X=1", "", SETUP_HEADER, "A=1", "", SETUP_HEADER, "B=2", ""));
    expect(setup("A=1\n\n", { A: "2" })).toBe("A=2\n\n");
    expect(setup("A=1", {})).toBe("A=1\n");
  });

  test("a key set twice: the first line is the one set, a commented one first included (unchanged; the later line still wins on load)", () => {
    expect(setup(L("A=1", "A=2", ""), { A: "3" })).toBe(L("A=3", "A=2", ""));
    expect(setup(L("# A=1", "A=2", ""), { A: "3" })).toBe(L("A=3", "A=2", ""));
  });

  test("an inline comment is part of the line replaced", () => {
    expect(setup("A=1 # mine\n", { A: "2" })).toBe("A=2\n");
  });

  test("changed: an indented line, a space before =, a lowercase key are replaced in place, not added again under a new header", () => {
    expect(setup("  A=1\n", { A: "2" })).toBe("A=2\n");
    expect(setup("A = 1\n", { A: "2" })).toBe("A=2\n");
    expect(setup("my_key=1\n", { my_key: "2" })).toBe("my_key=2\n");
  });
});

describe("setting keys the way Settings → Model gateway does (its own block, no uncommenting)", () => {
  const H = PAGE_KEY_BLOCK.header;

  test("a new key goes under the page's header, after the page's other keys", () => {
    const first = page("# my env\nSPACE_NAME=box\n", "SPACE_GATEWAY_DS_KEY", "k1");
    expect(first).toBe(L("# my env", "SPACE_NAME=box", "", H, "SPACE_GATEWAY_DS_KEY=k1", ""));
    const second = page(`${first}OTHER=1\n`, "SPACE_GATEWAY_KM_KEY", "k2");
    expect(second).toBe(L("# my env", "SPACE_NAME=box", "", H, "SPACE_GATEWAY_DS_KEY=k1", "SPACE_GATEWAY_KM_KEY=k2", "OTHER=1", ""));
    expect(page("", "SPACE_GATEWAY_DS_KEY", "k")).toBe(L(H, "SPACE_GATEWAY_DS_KEY=k", ""));
  });

  test("replaced in place wherever it is; a commented line is left and the key added", () => {
    expect(page(L("export SPACE_GATEWAY_DS_KEY=old", "B=1", ""), "SPACE_GATEWAY_DS_KEY", "new")).toBe(L("SPACE_GATEWAY_DS_KEY=new", "B=1", ""));
    expect(page("  SPACE_GATEWAY_DS_KEY=old\n", "SPACE_GATEWAY_DS_KEY", "new")).toBe("SPACE_GATEWAY_DS_KEY=new\n");
    expect(page("# SPACE_GATEWAY_DS_KEY=old\n", "SPACE_GATEWAY_DS_KEY", "new")).toBe(L("# SPACE_GATEWAY_DS_KEY=old", "", H, "SPACE_GATEWAY_DS_KEY=new", ""));
    expect(page("my_key=1\n", "my_key", "2")).toBe("my_key=2\n");
  });

  test("changed: a space before = is replaced in place, not added again", () => {
    expect(page("SPACE_GATEWAY_DS_KEY = old\n", "SPACE_GATEWAY_DS_KEY", "new")).toBe("SPACE_GATEWAY_DS_KEY=new\n");
  });

  test("removing: the key's lines go, the header with them once the block is empty, the end of the text kept", () => {
    const text = L("OTHER=1", "", H, "SPACE_GATEWAY_DS_KEY=k", "");
    expect(removeEnvText(text, ["SPACE_GATEWAY_DS_KEY"], PAGE_KEY_BLOCK)).toBe("OTHER=1\n");
    expect(removeEnvText(L(H, "SPACE_GATEWAY_DS_KEY=k", ""), ["SPACE_GATEWAY_DS_KEY"], PAGE_KEY_BLOCK)).toBe("");
    const two = L("OTHER=1", "", H, "SPACE_GATEWAY_DS_KEY=k", "SPACE_GATEWAY_KM_KEY=j", "");
    expect(removeEnvText(two, ["SPACE_GATEWAY_DS_KEY"], PAGE_KEY_BLOCK)).toBe(L("OTHER=1", "", H, "SPACE_GATEWAY_KM_KEY=j", ""));
    expect(removeEnvText(L("A=1", "export A=2", "  A=3", "# A=4", "B=1"), ["A"])).toBe(L("# A=4", "B=1"));
  });

  test("changed: removing also takes a line with a space before =", () => {
    expect(removeEnvText("A = 1\nB=2", ["A"])).toBe("B=2");
  });
});

describe("commenting out and renaming (peers)", () => {
  test("commented in place, a note once above the first; values as written", () => {
    const text = L("A=1", "export SPACE_PEER_BOX=https://box", '  SPACE_PEER_BOX_TOKEN = "t"', "# SPACE_PEER_BOX_REFRESH=1m", "");
    const r = commentEnvText(text, ["SPACE_PEER_BOX", "SPACE_PEER_BOX_TOKEN", "SPACE_PEER_BOX_REFRESH"], "moved");
    expect(r.text).toBe(L("A=1", "# moved", "# export SPACE_PEER_BOX=https://box", '#   SPACE_PEER_BOX_TOKEN = "t"', "# SPACE_PEER_BOX_REFRESH=1m", ""));
    expect(r.found).toEqual([{ key: "SPACE_PEER_BOX", value: "https://box" }, { key: "SPACE_PEER_BOX_TOKEN", value: '"t"' }]);
    expect(commentEnvText("A=1", ["B"], "n")).toEqual({ text: "A=1", found: [] });
  });

  test("renamed in place: indentation, export, spacing and value kept; revalue only touches the lines it changes", () => {
    const text = L("  export A = 1", "B=x:y", "C=x:y", "");
    const out = renameEnvKeysText(text, new Map([["A", "Z"]]), (key, value) => (key === "B" ? value.replace(/^x:/, "w:") : value));
    expect(out).toBe(L("  export Z = 1", "B=w:y", "C=x:y", ""));
  });

  test("changed: a CRLF line is found (it was skipped, so a rename was refused and a migration found nothing)", () => {
    expect(commentEnvText("SPACE_PEER_BOX=x\r\n", ["SPACE_PEER_BOX"], "n")).toEqual({ text: "# n\n# SPACE_PEER_BOX=x\r\n", found: [{ key: "SPACE_PEER_BOX", value: "x" }] });
    expect(renameEnvKeysText("SPACE_PEER_BOX=x\r\n", new Map([["SPACE_PEER_BOX", "SPACE_PEER_LAB"]]))).toBe("SPACE_PEER_LAB=x\r\n");
  });
});

describe("editEnvFile", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "space-envfile-"));
  });
  afterEach(() => removeTemp(dir));

  test("replaces the file whole, keeping its mode; no temporary file left; nothing written when nothing changes", async () => {
    const path = join(dir, ".env");
    await writeFile(path, "A=1\n");
    await chmod(path, 0o640);
    editEnvFile(path, (t) => setup(t, { B: "2" }));
    expect(await Bun.file(path).text()).toBe(L("A=1", "", SETUP_HEADER, "B=2", ""));
    if (!WINDOWS) expect((await stat(path)).mode & 0o777).toBe(0o640);
    expect(await readdir(dir)).toEqual([".env"]);
    const before = (await stat(path)).mtimeMs;
    editEnvFile(path, (t) => t);
    expect((await stat(path)).mtimeMs).toBe(before);
  });

  test("a new file is 600; without create a missing file is an EnvFileError", async () => {
    const path = join(dir, ".env");
    expect(() => editEnvFile(path, () => "A=1\n")).toThrow(EnvFileError);
    expect(await Bun.file(path).exists()).toBe(false);
    editEnvFile(path, () => "A=1\n", { create: true });
    expect(await Bun.file(path).text()).toBe("A=1\n");
    if (!WINDOWS) expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  test("mode sets the file's mode, also when the edit changes nothing (space setup)", async () => {
    if (WINDOWS) return; // no permission bits to read back
    const path = join(dir, ".env");
    await writeFile(path, "A=1\n");
    await chmod(path, 0o644);
    editEnvFile(path, (t) => setup(t, { A: "1" }), { create: true, mode: 0o600 });
    expect(await Bun.file(path).text()).toBe("A=1\n");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await chmod(path, 0o644);
    editEnvFile(path, (t) => setup(t, { A: "2" }), { create: true, mode: 0o600 });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  test("an edit that throws writes nothing", async () => {
    const path = join(dir, ".env");
    await writeFile(path, "A=1\n");
    expect(() =>
      editEnvFile(path, () => {
        throw new Error("no");
      }),
    ).toThrow("no");
    expect(await Bun.file(path).text()).toBe("A=1\n");
  });
});
