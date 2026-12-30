import { expect, test } from "bun:test";
import { copiedText, takeCopies } from "./terminal-copy.ts";

const b64 = (s: string) => Buffer.from(s).toString("base64");

test("the text of a copy, whatever the program calls the clipboard; never an answer to a question", () => {
  expect(copiedText(`c;${b64("héllo 中文\n✅")}`)).toBe("héllo 中文\n✅");
  expect(copiedText(`;${b64("tmux")}`)).toBe("tmux");
  expect(copiedText(`s0;${b64("x")}`)).toBe("x");
  for (const none of ["c;?", "c;", "", "c", `p;${b64("a selection")}`, "c;not base64!"]) expect(copiedText(none)).toBeNull();
});

test("a copy the browser refuses waits for a click, until a newer one goes through", async () => {
  let handler: (data: string) => unknown = () => {};
  let allowed = false;
  const wrote: string[] = [];
  const asked: (string | null)[] = [];
  const term = { parser: { registerOscHandler: (id: number, f: typeof handler) => (expect(id).toBe(52), (handler = f), { dispose() {} }) } };
  takeCopies(term as unknown as Parameters<typeof takeCopies>[0], (text) => asked.push(text), async (text) => (allowed && wrote.push(text), allowed));
  expect(handler("c;?")).toBe(true); // taken: nothing else answers it either
  expect(handler(`c;${b64("one")}`)).toBe(true);
  await Bun.sleep(0);
  allowed = true;
  handler(`c;${b64("two")}`);
  await Bun.sleep(0);
  expect([wrote, asked]).toEqual([["two"], ["one", null]]);
});
