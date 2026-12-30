import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { whyNoFile } from "./reply-file.ts";

const asked = spyOn(globalThis, "fetch");
afterEach(() => void asked.mockClear());
afterAll(() => asked.mockRestore());

test("a file is asked about with one byte, and there or empty it is saved", async () => {
  for (const status of [200, 206, 416]) {
    asked.mockResolvedValue(new Response("x", { status }));
    expect(await whyNoFile("/file?path=a")).toBeNull();
  }
  expect(asked.mock.calls[0]).toEqual(["/file?path=a", { headers: { range: "bytes=0-0" } }]);
});

test("why there is none is said in words, also when the machine does not answer", async () => {
  for (const [reason, key] of [["gone", "chat.file.gone"], ["refused", "chat.file.refused"], ["folder", "chat.file.folder"], [undefined, "chat.file.failed"]] as const) {
    asked.mockResolvedValue(Response.json({ ok: false, reason }, { status: 404 }));
    expect(await whyNoFile("/f")).toBe(key);
  }
  asked.mockResolvedValue(new Response("<html>", { status: 502 }));
  expect(await whyNoFile("/f")).toBe("chat.file.failed");
  asked.mockRejectedValue(new TypeError("offline"));
  expect(await whyNoFile("/f")).toBe("chat.file.failed");
});
