/**
 * `bun run livedesk-bench --picture <screenshot.png|jpg> [...]`: where Live Desk's Operator step time goes
 * (docs/livedesk.md#the-operators-budget), measured offline: the Operator's real request (its system prompt,
 * its tools, a step's user turn with a picture) replayed against the model, nothing on the screen touched.
 *
 * The model is called on the provider's OpenAI base straight from here, with the workspace's gateway.yaml and
 * .env (`SPACE_HOME`), as the gateway forwards it; no key is printed. Each variant changes one thing of the
 * request; the rounds go through the variants in turn (so a slow minute of the vendor hits all of them).
 *
 *   --picture <file>   the step's picture (a screenshot; re-encoded here for each size variant)
 *   --variants a,b     of: base, w1024q70, w768q60, q60, noimage, trimmed, stream, max64, prev, history8,
 *                      floor (a one-word question, no tools, no picture), floorimg (the same with the picture),
 *                      upload, upload1024, upload768 (the request's bytes posted with a dummy key: the upload
 *                      alone, no model work, no quota)
 *   --rounds 3         rounds through the variants
 *   --pace 1500        ms between requests (free-tier keys: keep the total small, it stops on repeated 429/503)
 *   --model provider/model   default gemini/gemini-3.5-flash-lite; --effort minimal (none = not sent)
 *   --task "..."       the Operator's task; --expect x,y the click's grid point to compare the first click with
 */
import { isFields } from "../src/space/decode.ts";
import { loadGateway } from "../src/space/gateway/config.ts";
import { FINISH_DECL } from "../src/space/livedesk/operator.ts";
import { operatorPrompt } from "../src/space/livedesk/prompt.ts";
import { buildTools } from "../src/space/livedesk/tools/index.ts";
import type { ToolDecl } from "../src/space/livedesk/types.ts";
import { readWorkspaceEnv, resolveHome, workspacePaths } from "../src/space/workspace.ts";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ""), process.argv[i + 1] ?? "");
const arg = (k: string, d = "") => args.get(k) ?? d;

const home = resolveHome();
const env = { ...process.env, ...(await readWorkspaceEnv(workspacePaths(home))) };
const [providerName, modelName] = arg("model", "gemini/gemini-3.5-flash-lite").split("/") as [string, string];
const provider = (await loadGateway(home, env))?.config.providers.find((p) => p.name === providerName);
if (!provider?.openai || !provider.apiKey) throw new Error(`no provider ${providerName} with an openai base and a key in ${home}/gateway.yaml`);
const base = provider.openai;
const key = provider.apiKey;

const { operator: tools } = buildTools({ viewOnly: false, denyApps: [], operator: true, delegate: async () => "" });
const system = operatorPrompt({ tools: tools.map((t) => t.decl.name) });
const decls: ToolDecl[] = [...tools.map((t) => t.decl), FINISH_DECL];
const toolJson = (list: ToolDecl[]) => list.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));

const picturePath = arg("picture");
if (!picturePath) throw new Error("--picture <screenshot> is required");
const source = new Uint8Array(await Bun.file(picturePath).arrayBuffer());
const meta = await new Bun.Image(source.slice()).metadata();
/** The picture at a width and JPEG quality, as base64 (`Bun.Image`, libjpeg-turbo). */
async function picture(width: number, quality: number): Promise<string> {
  const h = Math.round((meta.height * width) / meta.width);
  return Buffer.from(await new Bun.Image(source.slice()).resize(width, h, { fit: "fill" }).jpeg({ quality }).bytes()).toString("base64");
}
// 1280 px at 85: about what the helper's snap sends today (ImageIO at 0.85 is larger still).
const pictures = { base: await picture(1280, 85), q60: await picture(1280, 60), w1024q70: await picture(1024, 70), w768q60: await picture(768, 60) };

type Variant = { picture?: keyof typeof pictures | null; prev?: boolean; history?: number; trimmed?: boolean; stream?: boolean; maxTokens?: number; floor?: boolean; upload?: boolean };
const VARIANTS: Record<string, Variant> = {
  base: {},
  w1024q70: { picture: "w1024q70" },
  w768q60: { picture: "w768q60" },
  q60: { picture: "q60" },
  noimage: { picture: null },
  trimmed: { trimmed: true },
  stream: { stream: true },
  max64: { maxTokens: 64 },
  prev: { prev: true },
  history8: { history: 8 },
  floor: { floor: true, picture: null },
  floorimg: { floor: true },
  upload: { upload: true },
  upload1024: { upload: true, picture: "w1024q70" },
  upload768: { upload: true, picture: "w768q60" },
};

const effort = arg("effort", "minimal");
const task = arg("task", 'Click "Export CSV"');
const image = (b64: string) => ({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${b64}` } });

function body(v: Variant): string {
  const pic = v.picture === null ? undefined : pictures[v.picture ?? "base"];
  const common = { model: modelName, ...(effort !== "none" ? { reasoning_effort: effort } : {}), ...(v.maxTokens ? { max_tokens: v.maxTokens } : {}), ...(v.stream ? { stream: true, stream_options: { include_usage: true } } : {}) };
  if (v.floor) return JSON.stringify({ ...common, messages: [{ role: "system", content: "Answer in one word." }, { role: "user", content: pic ? [{ type: "text", text: "Say ok." }, image(pic)] : "Say ok." }] });
  const messages: unknown[] = [{ role: "system", content: system }, { role: "user", content: `Task: ${task}` }];
  for (let i = 0; i < (v.history ?? 0); i++) {
    messages.push({ role: "assistant", content: null, tool_calls: [{ id: `h${i}`, type: "function", function: { name: "computer", arguments: JSON.stringify({ commands: "scroll 500 500 0 300" }) } }] });
    messages.push({ role: "tool", tool_call_id: `h${i}`, content: JSON.stringify({ ok: true, screen: "changed" }) });
  }
  if (v.prev && pic) messages.push({ role: "user", content: [{ type: "text", text: "The screen before your last step:" }, image(pic)] });
  const words = `Step ${(v.history ?? 0) + 1}. This is the first step: nothing was done yet.\nThe screen now (sharp screenshot, 0 to 1000 grid):`;
  messages.push({ role: "user", content: pic ? [{ type: "text", text: words }, image(pic)] : words });
  const list = v.trimmed ? decls.filter((d) => d.name === "computer" || d.name === "finish") : decls;
  return JSON.stringify({ ...common, messages, tools: toolJson(list), tool_choice: "required" });
}

type Row = { variant: string; status: number; ms: number; firstByteMs: number; bytes: number; inTok?: number; outTok?: number; call?: string; off?: number };
const expect = arg("expect") ? arg("expect").split(",").map(Number) : undefined;

async function once(name: string, v: Variant): Promise<Row> {
  const b = v.upload ? body(v.picture ? { picture: v.picture } : {}) : body(v);
  const t0 = performance.now();
  const res = await fetch(`${base}/chat/completions`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${v.upload ? "dummy" : key}` }, body: b, signal: AbortSignal.timeout(120_000) });
  const firstByteMs = Math.round(performance.now() - t0);
  const text = await res.text();
  const row: Row = { variant: name, status: res.status, ms: Math.round(performance.now() - t0), firstByteMs, bytes: b.length };
  if (!res.ok || v.upload) return row;
  // A stream's chunks, or the one answer: the first tool call's name and arguments, and the usage.
  const chunks = v.stream ? text.split("\n").filter((l) => l.startsWith("data: ") && !l.includes("[DONE]")).map((l) => l.slice(6)) : [text];
  let call = "";
  for (const c of chunks) {
    const j: unknown = JSON.parse(c);
    if (!isFields(j)) continue;
    const choice = Array.isArray(j.choices) ? j.choices[0] : undefined;
    const msg = isFields(choice) ? (isFields(choice.delta) ? choice.delta : choice.message) : undefined;
    const tc = isFields(msg) && Array.isArray(msg.tool_calls) ? msg.tool_calls[0] : undefined;
    if (isFields(tc) && isFields(tc.function)) call += `${typeof tc.function.name === "string" ? `${tc.function.name} ` : ""}${typeof tc.function.arguments === "string" ? tc.function.arguments : ""}`;
    else if (isFields(msg) && typeof msg.content === "string") call += msg.content;
    if (isFields(j.usage)) {
      row.inTok = Number(j.usage.prompt_tokens);
      row.outTok = Number(j.usage.completion_tokens);
    }
  }
  row.call = call.slice(0, 120);
  const at = /click (\d+) (\d+)/.exec(call);
  if (expect && at) row.off = Math.round(Math.hypot(Number(at[1]) - expect[0]!, Number(at[2]) - expect[1]!));
  return row;
}

const names = arg("variants", "base,w1024q70,w768q60,noimage,trimmed,stream,max64,prev,history8,floor,floorimg,upload,upload1024,upload768").split(",");
for (const n of names) if (!VARIANTS[n]) throw new Error(`unknown variant ${n}: one of ${Object.keys(VARIANTS).join(", ")}`);
const rounds = Number(arg("rounds", "3"));
const pace = Number(arg("pace", "1500"));
const rows: Row[] = [];
let refusals = 0;
for (let r = 0; r < rounds; r++)
  for (const n of names) {
    const row = await once(n, VARIANTS[n]!);
    rows.push(row);
    console.log(JSON.stringify(row));
    if (row.status === 429 || row.status === 503) {
      if (++refusals >= 3) {
        console.error("stopped: three refusals (429/503) in a row");
        printTable();
        process.exit(2);
      }
      await Bun.sleep(10_000);
    } else refusals = 0;
    await Bun.sleep(pace);
  }
printTable();

function printTable(): void {
  const median = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]! : Number.NaN);
  console.log(`\n| variant | requests | median ms | all ms | request KB | input tokens |${expect ? " click off |" : ""}\n| --- | --- | --- | --- | --- | --- |${expect ? " --- |" : ""}`);
  for (const n of names) {
    const mine = rows.filter((r) => r.variant === n);
    const ok = mine.filter((r) => r.status === 200 || VARIANTS[n]!.upload);
    console.log(
      `| ${n} | ${mine.length}${ok.length < mine.length ? ` (${mine.length - ok.length} refused)` : ""} | ${median(ok.map((r) => r.ms))} | ${ok.map((r) => r.ms).join(", ")} | ${Math.round((mine[0]?.bytes ?? 0) / 1024)} | ${ok[0]?.inTok ?? ""} |${expect ? ` ${ok.map((r) => r.off ?? "-").join(", ")} |` : ""}`,
    );
  }
}
