import type { Tool } from "../types.ts";
import { commandTools } from "./bash.ts";
import { editTool } from "./edit.ts";
import { globTool } from "./glob.ts";
import { grepTool } from "./grep.ts";
import { readTool } from "./read.ts";
import { screenshotTool } from "./screenshot.ts";
import { webFetchTool } from "./web-fetch.ts";
import { writeTool } from "./write.ts";

/** The tools every agent of the harness starts from: files, search, commands, web pages and how a page looks. */
export function baseTools(): Tool[] {
  return [readTool, writeTool, editTool, globTool, grepTool, ...commandTools, webFetchTool, screenshotTool];
}
