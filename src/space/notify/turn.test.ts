import { expect, test } from "bun:test";
import type { Run, Task } from "../scheduler/types.ts";
import type { NotifyService } from "./engine.ts";
import { createTaskNotifier } from "./tasks.ts";
import { htmlCaption } from "./transports.ts";
import { askedWords, endWords, needsWords } from "./turn.ts";

/** An emoji on every even place, so that a cut at an odd one would halve it. */
const long = `x${"😀".repeat(1000)}`;

test("no notification ends in half an emoji", () => {
  const texts = [
    needsWords("a", [JSON.stringify({ type: "approval_request", id: "1", tool: "Bash", title: long })], "").text,
    needsWords("a", [JSON.stringify({ type: "approval_request", id: "1", tool: "Bash", title: `x${long}` })], "").text,
    endWords("a", { status: "error", error: long }, "").text,
    endWords("a", { status: "error", error: `x${long}` }, "").text,
    htmlCaption(long, 100),
    htmlCaption(`x${long}`, 100),
  ];
  for (const error of [long, `x${long}`]) {
    const notify = { send: async (_: string, input: { text: string }) => void texts.push(input.text) } as unknown as NotifyService;
    const task = { id: "t", app: "a", name: "n", target: { kind: "command", command: "true" }, overrides: {}, state: { consecutiveErrors: 3 } } as unknown as Task;
    createTaskNotifier({ notify, tasksChannel: "default", log: () => {} })({ task, run: { status: "error", error } as Run, before: { consecutiveErrors: 2 } });
  }
  expect(texts).toHaveLength(8);
  expect(texts.filter((t) => !t.isWellFormed() || !t.endsWith("…"))).toEqual([]);
});

test("what is asked is told without its secrets, beside words that tell nothing of it", () => {
  const ask = (title: string) => needsWords("a", [JSON.stringify({ type: "approval_request", id: "1", tool: "Bash", title })], "The agent asks you something.");
  expect(ask("curl -H 'Authorization: Bearer abcdefghijklmnop' https://x && DB_PASSWORD=hunter2 ./run")).toMatchObject({ text: "Bash: curl -H 'Authorization: Bearer [redacted]' https://x && DB_PASSWORD=[redacted] ./run", plain: "The agent asks you something." });
  // Hidden before the text is cut: the cut leaves no half of a key.
  expect(ask(`${"x".repeat(270)} sk-ant-abcdefghijklmnopqrstuvwxyz`).text).not.toContain("sk-ant");
  expect(askedWords(" \n", "It asks.")).toEqual({ text: "It asks.", plain: "It asks." });
});
