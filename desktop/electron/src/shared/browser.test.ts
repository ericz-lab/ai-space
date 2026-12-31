import { expect, test } from "bun:test";
import { browserKept, browserPartition, chromeIdentity, freeName, isAccount, messageParts, parseAct, parseImportAct, typedAddress } from "./browser.ts";

test("its pages say Chrome, of the version they run on, the same in both places", () => {
  const i = chromeIdentity({ chrome: "156.0.8078.100", platform: "darwin", systemVersion: "27.0.0", arch: "arm64" });
  expect(i.userAgent).toBe("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36");
  expect(i.metadata.brands.find((b) => b.brand === "Google Chrome")?.version).toBe("156");
  expect(i.metadata.fullVersionList.find((b) => b.brand === "Google Chrome")?.version).toBe("156.0.8078.100");
  expect(i.metadata).toMatchObject({ platform: "macOS", architecture: "arm" });
});

test("what is typed is an address, or words to search for", () => {
  expect(typedAddress("example.com/a?b=1")).toBe("https://example.com/a?b=1");
  expect(typedAddress("localhost:3000/x")).toBe("http://localhost:3000/x");
  expect(typedAddress("http://10.0.0.2:80")).toBe("http://10.0.0.2/");
  for (const words of ["红烧肉 做法", "what is 3.5", "3.5"]) expect(typedAddress(words)).toStartWith("https://www.google.com/search?q=");
  for (const none of ["", "  ", "file:///etc/passwd", "javascript:alert(1)", "https://"]) expect(typedAddress(none)).toBeNull();
});

test("an account names a partition of its own and nothing else", () => {
  expect(browserPartition("")).toBe("persist:browser");
  expect(browserPartition("shop")).toBe("persist:browser-shop");
  expect([isAccount("shop-2"), isAccount(""), isAccount("../x"), isAccount(3)]).toEqual([true, true, false, false]);
});

test("the bar sends only what it can do", () => {
  expect(parseAct({ do: "tab", id: 3, more: 1 })).toEqual({ do: "tab", id: 3 });
  for (const bad of [null, "x", { do: "tab" }, { do: "space" }, { do: "end", space: 1 }, { do: "eval" }, { do: "go" }]) expect(parseAct(bad)).toBeNull();
});

test("a long message goes in parts that make it again, each under the socket's limit also in Chinese", () => {
  expect(messageParts("short")).toEqual(["short"]);
  const long = "图".repeat(700_001);
  const parts = messageParts(long);
  for (const p of parts) expect(Buffer.byteLength(p)).toBeLessThan(1024 * 1024);
  const read = parts.map((p) => JSON.parse(p) as { part: string; last: boolean });
  expect(read.map((p) => p.part).join("") === long).toBe(true);
  expect(read.map((p) => p.last)).toEqual([false, false, true]);
});

test("the import sheet's presses, and nothing else", () => {
  expect(parseImportAct({ do: "folder" })).toEqual({ do: "folder" });
  expect(parseImportAct({ do: "import", sites: ["x.com"], into: "" })).toEqual({ do: "import", sites: ["x.com"], into: "" });
  for (const bad of [null, "folder", { do: "profile" }, { do: "import", sites: ["x.com"] }, { do: "import", sites: [1], into: "" }, { do: "read" }]) expect(parseImportAct(bad)).toBeNull();
});

test("what is kept of the profiles: only what can be read, and nobody's id is made up", () => {
  expect(browserKept(undefined)).toEqual({ profiles: [] });
  expect(browserKept({ first: "Me", profiles: [{ id: "p-1", name: "Work" }, { id: "../x", name: "No" }, null, { id: "p-2" }], agents: "p-1", chrome: { profile: "Default", sites: ["x.com", 1], into: "p-1" } }))
    .toEqual({ first: "Me", profiles: [{ id: "p-1", name: "Work" }], agents: "p-1", chrome: { profile: "Default", sites: ["x.com"], into: "p-1" } });
  // Agents are not left with a profile that is gone.
  expect(browserKept({ profiles: [], agents: "p-9" })).toEqual({ profiles: [] });
});

test("a profile's name is its own, since an agent calls it by that", () => {
  const others = [{ id: "", name: "Default" }, { id: "a", name: "Work" }, { id: "b", name: "Work 2" }];
  expect(freeName("  My   shop ", others)).toBe("My shop");
  expect(freeName("Work", others)).toBe("Work 3");
  expect(freeName(" ", others)).toBe("Profile");
});
