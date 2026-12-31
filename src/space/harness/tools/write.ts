import { mkdir, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { alone, pathIn, unseen, writeWhole } from "../files.ts";
import type { ToolContext, ToolOutcome } from "../types.ts";
import { defineTool, failed } from "./define.ts";
import { drawn, readText } from "./edit.ts";

async function write(path: string, content: string, ctx: ToolContext): Promise<ToolOutcome> {
  const info = await stat(path).catch((e: NodeJS.ErrnoException) => e);
  const lines = content === "" ? 0 : content.replace(/\n$/, "").split("\n").length;
  const size = `${lines} line${lines === 1 ? "" : "s"}`;
  if (info instanceof Error) {
    if (info.code !== "ENOENT") return failed(`${path} cannot be written: ${info.code === "ENOTDIR" ? "a part of the path is a file, not a directory" : info.message}.`);
    await mkdir(dirname(path), { recursive: true });
    ctx.files.saw(path, await writeWhole(path, content));
    return { content: `Created ${path} (${size}).`, detail: { type: "create", filePath: path, structuredPatch: [] } };
  }
  if (info.isDirectory()) return failed(`${path} is a directory. Give the path of a file in it.`);
  if (!info.isFile()) return failed(`${path} is not a regular file, so Write does not touch it.`);
  const refused = info.size > 0 ? unseen(ctx.files, path, info.mtimeMs, true) : undefined;
  if (refused) return failed(refused);
  const before = readText(await Bun.file(path).bytes());
  if (!before) return failed(`${path} is not UTF-8 text, so you have not seen what is really in it, and Write does not replace it. To change text in another encoding, use Bash with \`iconv\`. If all of it is meant to go, delete the file first, then Write it.`);
  // A model writes \n; a file that has \r\n or a byte order mark keeps them, or its whole diff would be noise.
  const ends = before.crlf && !content.includes("\r\n") ? content.replace(/\n/g, "\r\n") : content;
  const text = before.bom && !ends.startsWith("\uFEFF") ? `\uFEFF${ends}` : ends;
  const old = before.text.split("\n"), next = content.replace(/\r\n/g, "\n").split("\n");
  ctx.files.saw(path, await writeWhole(path, text));
  let top = 0, bottom = 0;
  while (top < old.length && top < next.length && old[top] === next[top]) top++;
  while (bottom < old.length - top && bottom < next.length - top && old.at(-1 - bottom) === next.at(-1 - bottom)) bottom++;
  const gone = old.slice(top, old.length - bottom), come = next.slice(top, next.length - bottom);
  if (!gone.length && !come.length) return { content: `Wrote ${path} (${size}). It had this content already.`, detail: { type: "update", filePath: path, structuredPatch: [] } };
  const above = old.slice(Math.max(0, top - 3), top), below = old.slice(old.length - bottom, old.length - bottom + 3);
  const start = top - above.length + 1;
  const hunk = { oldStart: start, oldLines: above.length + gone.length + below.length, newStart: start, newLines: above.length + come.length + below.length, lines: [...above.map((l) => ` ${l}`), ...gone.map((l) => `-${l}`), ...come.map((l) => `+${l}`), ...below.map((l) => ` ${l}`)] };
  return { content: `Wrote ${path} (${size}), replacing what was there.`, detail: { type: "update", filePath: path, structuredPatch: drawn([hunk]) } };
}

export const writeTool = defineTool({
  name: "Write",
  description: `Writes a whole file: creates it, with its directories, or replaces all that is in it.
- To change a part of a file that exists, use Edit.
- Before you replace a file, Read it. Otherwise Write is refused.
- Put the complete content in, never a placeholder such as "rest unchanged".
- Do not make files nobody asked for, such as a README or notes about your work.`,
  params: {
    file_path: { type: "string", required: true, about: "The file's path. An absolute path is safest.", also: ["path", "filePath", "file", "filename"] },
    content: { type: "string", required: true, about: "All of the file's text.", also: ["contents", "text", "file_text"], missing: "your answer may have been cut because it was too long. Write a first part of the file, then add the rest with Edit" },
  },
  access: (input, ctx) => ({ kind: "write", paths: [pathIn(ctx, input.file_path)] }),
  run(input, ctx) {
    const path = pathIn(ctx, input.file_path);
    return alone(path, () => write(path, input.content, ctx));
  },
});
