import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTemp } from "../testing.ts";
import { codexConversation } from "./cli-handoff.ts";
import { findRollouts, isArchivedRollout, rolloutFirstLine, rolloutText } from "./codex-rollouts.ts";
import { readCodexTranscript, readCodexTurns } from "./transcripts.ts";

const SID = "0199aaaa-1111-7222-8333-444455556666";
const NAME = `rollout-2026-12-10T10-00-00-${SID}.jsonl`;
const TURN = "019b0001-aaaa-7000-8000-000000000001";

describe("a Codex rollout, wherever Codex keeps it", () => {
  let home = "";
  let day = "";
  let archive = "";
  beforeEach(async () => {
    home = await realpath(await mkdtemp(join(tmpdir(), "space-rollouts-")));
    const d = new Date();
    day = join(home, "sessions", String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0"));
    archive = join(home, "archived_sessions");
    await mkdir(day, { recursive: true });
    await mkdir(archive);
  });
  afterEach(() => removeTemp(home));

  const rollout = (said: string) =>
    [
      { timestamp: new Date().toISOString(), type: "session_meta", payload: { id: SID, cwd: "/work" } },
      { type: "event_msg", payload: { type: "task_started", turn_id: TURN } },
      { type: "event_msg", payload: { type: "user_message", message: said } },
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Fixed" }] } },
    ].map((l) => `${JSON.stringify(l)}\n`).join("");
  const put = async (dir: string, said: string, zst = false) => void (await Bun.write(join(dir, zst ? `${NAME}.zst` : NAME), zst ? await Bun.zstdCompress(rollout(said)) : rollout(said)));
  const said = async () => (await readCodexTranscript("/work", SID, home))?.[0]?.text;

  test("a compressed one reads like the plain one: transcript, turns, and the conversation a CLI wrote", async () => {
    await put(day, "Fix the cart", true);
    expect(await readCodexTranscript("/work", SID, home)).toMatchObject([{ role: "user", text: "Fix the cart" }, { role: "ai", text: "Fixed" }]);
    expect(await readCodexTranscript("/elsewhere", SID, home)).toBeNull();
    expect(await readCodexTurns("/work", SID, home)).toEqual([{ id: TURN, text: "Fix the cart" }]);
    expect(await codexConversation("/work", Date.now(), { expected: SID }, home)).toEqual({ sid: SID, unclear: false });
    expect(await codexConversation("/work", Date.now(), {}, home)).toEqual({ sid: SID, unclear: false });
    expect(await isArchivedRollout(SID, home)).toBe(false);
  });

  test("the plain file is read before its twin, one in use before an archived one", async () => {
    await put(archive, "archived, compressed", true);
    expect(await said()).toBe("archived, compressed");
    await put(archive, "archived");
    expect(await said()).toBe("archived");
    expect(await isArchivedRollout(SID, home)).toBe(true);
    await put(day, "compressed", true);
    expect(await said()).toBe("compressed");
    expect(await isArchivedRollout(SID, home)).toBe(false);
    await put(day, "plain");
    expect(await said()).toBe("plain");
    // Something Codex has not finished writing is no rollout.
    await Bun.write(join(day, `${NAME}.zst.tmp`), "x");
    expect(await findRollouts(SID, home)).toHaveLength(4);
  });

  test("one compressed between finding and reading it is read from its twin; a broken one is nobody's words", async () => {
    await put(day, "Fix the cart");
    const found = (await findRollouts(SID, home))[0]!;
    const path = found.path;
    await put(day, "Fix the cart", true);
    await rename(path, `${path}.gone`);
    expect(await rolloutText(found)).toContain("Fix the cart");
    await Bun.write(`${path}.zst`, "not zstd");
    expect(await rolloutText(found)).toBeNull();
    expect(await readCodexTranscript("/work", SID, home)).toBeNull();
    expect(await rolloutFirstLine(`${path}.zst`)).toBe("");
  });

  test("a conversation taken back to an earlier point goes on in segments: what each left behind is gone, in the order they were made", async () => {
    const turnId = (n: number) => `019b0001-aaaa-7000-8000-00000000000${n}`;
    const line = (ordinal: number, type: string, payload: object) => `${JSON.stringify({ timestamp: "2026-12-10T10:00:00Z", ordinal, type, payload })}\n`;
    const turn = (from: number, n: number, said: string) => line(from, "event_msg", { type: "task_started", turn_id: turnId(n) }) + line(from + 1, "event_msg", { type: "user_message", message: said }) + line(from + 2, "response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: `Did ${said}` }] });
    const meta = (ordinal: number) => line(ordinal, "session_meta", { id: SID, cwd: "/work", ...(ordinal ? { history_base: { thread_id: SID, end_ordinal_exclusive: ordinal, end_byte_offset: 1 } } : {}) });
    const segment = (time: string, id: string) => join(day, `rollout-2026-12-${time}-${SID}_0199bbbb-1111-7222-8333-${id}.jsonl`);
    await Bun.write(join(day, NAME), meta(0) + turn(1, 1, "one") + turn(4, 2, "two"));
    await Bun.write(`${segment("10T11-00-00", "ffffffffffff")}.zst`, await Bun.zstdCompress(meta(4) + turn(5, 3, "three") + turn(8, 4, "four")));
    const users = async () => (await readCodexTranscript("/work", SID, home))?.filter((m) => m.role === "user").map((m) => m.text);
    expect(await users()).toEqual(["one", "three", "four"]);
    await Bun.write(segment("11T09-00-00", "000000000000"), meta(8) + turn(9, 5, "five"));
    expect(await users()).toEqual(["one", "three", "five"]);
    expect((await readCodexTurns("/work", SID, home))?.map((t) => t.id)).toEqual([1, 3, 5].map(turnId));
    expect(await findRollouts(SID, home)).toHaveLength(1);
  });

  test("no Codex home at all: nothing", async () => {
    expect(await findRollouts(SID, join(home, "missing"))).toEqual([]);
    expect(await readCodexTranscript("/work", SID, join(home, "missing"))).toBeNull();
  });
});
