import { describe, expect, test } from "bun:test";
import { decidePopup, tabNavigation } from "./app-view.ts";
import { applyDownloadPatch, carrierAction, type DownloadEvent, downloadFrom, downloadLogLine, downloadsSummary, EMPTY_LIST, failureOf, folderName, formatBytes, MAX_ITEMS, parseDownloadSettings, progressBarValue, reduceDownloads } from "./downloads.ts";
import { routeUrl } from "./open.ts";

const SPACE = "https://space.example";
const start = (id: string, asked = "report.pdf", o: Partial<Extract<DownloadEvent, { type: "start" }>> = {}): DownloadEvent => ({ type: "start", id, name: asked, asked, from: SPACE, total: 1000, path: `/dl/${asked}`, folder: "Downloads", at: 1, ...o });
const run = (...events: DownloadEvent[]) => events.reduce(reduceDownloads, EMPTY_LIST);

describe("the list", () => {
  test("a start is listed first, running, with a notice", () => {
    const l = run(start("a"), start("b", "notes.txt"));
    expect(l.items.map((d) => d.id)).toEqual(["b", "a"]);
    expect(l.items[0]!.state).toBe("running");
    expect(l.toast).toEqual({ seq: 2, id: "b", kind: "start" });
  });

  test("the same file again while it runs says so; after it ended it is a plain start", () => {
    expect(run(start("a"), start("b", "report.pdf", { name: "report (1).pdf" })).toast?.kind).toBe("again");
    expect(run(start("a"), start("b", "report.pdf", { from: "https://other.example" })).toast?.kind).toBe("start");
    expect(run(start("a"), { type: "end", id: "a", state: "completed", received: 1000, at: 2 }, start("b")).toast?.kind).toBe("start");
  });

  test("progress, then done with a notice; a size learned at the end", () => {
    let l = run(start("a", "x.bin", { total: 0 }), { type: "progress", id: "a", received: 300, total: 0 });
    expect(l.items[0]!.received).toBe(300);
    l = reduceDownloads(l, { type: "end", id: "a", state: "completed", received: 900, at: 5 });
    expect(l.items[0]).toMatchObject({ state: "done", received: 900, total: 900, endedAt: 5 });
    expect(l.toast?.kind).toBe("done");
  });

  test("a failure is said, with why; a cancel brings no notice and takes away its own", () => {
    const f = run(start("a"), { type: "end", id: "a", state: "interrupted", received: 10, failure: "folder", at: 2 });
    expect(f.items[0]).toMatchObject({ state: "failed", failure: "folder" });
    expect(f.toast?.kind).toBe("failed");
    const c = run(start("a"), { type: "end", id: "a", state: "cancelled", received: 10, at: 2 });
    expect(c.items[0]!.state).toBe("cancelled");
    expect(c.toast).toBeNull();
    // An end of one already ended changes nothing.
    expect(reduceDownloads(c, { type: "end", id: "a", state: "completed", received: 1000, at: 3 })).toBe(c);
  });

  test("a failed one said once, resumed by Retry (no notice), then saved; or cancelled when cleared", () => {
    const failed = run(start("a"), { type: "end", id: "a", state: "interrupted", received: 10, at: 2 });
    expect(reduceDownloads(failed, { type: "end", id: "a", state: "interrupted", received: 10, at: 3 })).toBe(failed);
    const resumed = reduceDownloads(failed, { type: "resumed", id: "a" });
    expect(resumed.items[0]).toMatchObject({ state: "running" });
    expect(resumed.items[0]!.failure).toBeUndefined();
    expect(resumed.toast).toBeNull();
    expect(reduceDownloads(resumed, { type: "end", id: "a", state: "completed", received: 1000, at: 4 }).toast?.kind).toBe("done");
    const gone = reduceDownloads(failed, { type: "end", id: "a", state: "cancelled", received: 10, at: 4 });
    expect(gone.items[0]).toMatchObject({ state: "cancelled" });
    expect(gone.items[0]!.failure).toBeUndefined();
    // Only a failed one resumes.
    expect(reduceDownloads(run(start("b")), { type: "resumed", id: "b" }).items[0]!.state).toBe("running");
  });

  test("clear takes finished ones only, one or all", () => {
    const l = run(start("a"), start("b"), start("c"), { type: "end", id: "a", state: "completed", received: 1000, at: 2 }, { type: "end", id: "b", state: "cancelled", received: 0, at: 2 });
    expect(reduceDownloads(l, { type: "clear", id: "a" }).items.map((d) => d.id)).toEqual(["c", "b"]);
    expect(reduceDownloads(l, { type: "clear", id: "c" }).items.map((d) => d.id)).toEqual(["c", "b", "a"]);
    expect(reduceDownloads(l, { type: "clear" }).items.map((d) => d.id)).toEqual(["c"]);
  });

  test("at most MAX_ITEMS, the oldest finished go first, running ones stay", () => {
    let l = run(start("first"));
    for (let i = 0; i < MAX_ITEMS + 5; i++) l = reduceDownloads(reduceDownloads(l, start(`d${i}`, `f${i}`)), { type: "end", id: `d${i}`, state: "completed", received: 1, at: 1 });
    expect(l.items.length).toBe(MAX_ITEMS);
    expect(l.items.some((d) => d.id === "first")).toBe(true);
    expect(l.items.some((d) => d.id === "d0")).toBe(false);
  });
});

describe("progress", () => {
  test("summary and the Dock's bar: none, a share, unknown", () => {
    expect(progressBarValue([])).toBe(-1);
    const l = run(start("a"), start("b"), { type: "progress", id: "a", received: 500, total: 1000 }, { type: "progress", id: "b", received: 0, total: 1000 });
    expect(downloadsSummary(l.items)).toEqual({ running: 2, failed: 0, fraction: 0.25 });
    expect(progressBarValue(l.items)).toBe(0.25);
    expect(progressBarValue(run(start("a", "x", { total: 0 })).items)).toBe(2);
    const done = run(start("a"), { type: "end", id: "a", state: "interrupted", received: 0, at: 1 });
    expect(downloadsSummary(done.items)).toEqual({ running: 0, failed: 1, fraction: null });
    expect(progressBarValue(done.items)).toBe(-1);
  });
});

describe("what is said and logged", () => {
  test("only an origin, never a path, query or token", () => {
    expect(downloadFrom("https://bucket.s3.example/obj/photo.jpg?X-Amz-Signature=secret")).toBe("https://bucket.s3.example");
    expect(downloadFrom("blob:https://space.example/1b2c")).toBe("https://space.example");
    expect(downloadFrom("data:text/plain,hello")).toBe("data");
    expect(downloadFrom("aispace-ui://space-5f0e/api/x?t=1")).toBe("aispace-ui://space-5f0e");
    const line = downloadLogLine("started", { name: "photo.jpg", from: downloadFrom("https://b.example/o?sig=secret"), total: 2048 });
    expect(line).toBe("download started: photo.jpg (2048 bytes) from https://b.example");
    expect(line).not.toContain("secret");
    expect(downloadLogLine("failed", { name: "x", from: "", total: 0, received: 0, failure: "server" })).toBe("download failed: x (size unknown) from ?, server");
  });

  test("a failure's reason", () => {
    expect(failureOf({ folderWritable: false, received: 10, total: 100 })).toBe("folder");
    expect(failureOf({ folderWritable: true, received: 10, total: 100 })).toBe("network");
    expect(failureOf({ folderWritable: true, received: 0, total: 0 })).toBe("server");
  });

  test("sizes and folder names", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(8 * 1024)).toBe("8 KB");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3 MB");
    expect(formatBytes(1.5 * 1024 * 1024)).toBe("1.5 MB");
    expect(folderName("/Users/you/Downloads/")).toBe("Downloads");
    expect(folderName("C:\\Users\\you\\Downloads")).toBe("Downloads");
  });
});

describe("Preferences › Downloads", () => {
  test("parsed with defaults, a folder only when absolute", () => {
    expect(parseDownloadSettings(undefined)).toEqual({ ask: false, openList: false });
    expect(parseDownloadSettings({ folder: "/data/dl", ask: true, openList: "yes" })).toEqual({ folder: "/data/dl", ask: true, openList: false });
    expect(parseDownloadSettings({ folder: "relative/dl" })).toEqual({ ask: false, openList: false });
    expect(parseDownloadSettings({ folder: "D:\\dl" }).folder).toBe("D:\\dl");
  });

  test("a patch from the page: booleans, folder null to reset, nothing else", () => {
    const s = { folder: "/data/dl", ask: false, openList: false };
    expect(applyDownloadPatch(s, { ask: true })).toEqual({ folder: "/data/dl", ask: true, openList: false });
    expect(applyDownloadPatch(s, { folder: null })).toEqual({ ask: false, openList: false });
    expect(applyDownloadPatch(s, { folder: "/etc" })).toBeNull();
    expect(applyDownloadPatch(s, { ask: "yes" })).toBeNull();
    expect(applyDownloadPatch(s, { other: true })).toBeNull();
    expect(applyDownloadPatch(s, {})).toBeNull();
  });
});

describe("a download or the browser", () => {
  test("a tab or window that never showed a page and only carried a download closes; any other stays", () => {
    expect(carrierAction({ kind: "tab", committed: false })).toBe("close-tab");
    expect(carrierAction({ kind: "window", committed: false })).toBe("close-window");
    expect(carrierAction({ kind: "tab", committed: true })).toBe("keep");
    expect(carrierAction({ kind: "window", committed: true })).toBe("keep");
    expect(carrierAction({ kind: "other", committed: false })).toBe("keep");
  });

  // The shapes of docs/electron-desktop.md#downloads: where each address goes before it is known to be a file.
  const APP = "https://notes.apps.example";
  const ctx = { space: SPACE, lang: "en", apps: [], domain: "apps.example" };
  const popup = (url: string, from: string, origins: string[]) => decidePopup({ url, from, origins, gesture: true, open: 0, named: false });

  test("an app's own origin: a link stays in the tab (Chromium saves it), a new window is a window of the client (which closes)", () => {
    expect(tabNavigation(`${SPACE}/apps/files/get/report.pdf`, true, `${SPACE}/apps/files/`, [SPACE])).toBe("allow");
    expect(popup(`${SPACE}/apps/files/get/slides.pdf`, `${SPACE}/apps/files/`, [SPACE])).toBe("window");
    // A package app on its own origin, its tab opened at the Space's entry: the Space's file is one of its origins too.
    expect(popup(`${SPACE}/apps/files/get/handout.pdf`, "http://decks-1.localhost:9/", [SPACE, "http://decks-1.localhost:9"])).toBe("window");
  });

  test("the Space's address leaving a page on another origin is a tab of the client (which closes when it only carried a file), never the browser", () => {
    expect(tabNavigation(`${SPACE}/files/x.pdf`, true, `${APP}/`, [APP])).toBe("external");
    expect(routeUrl(`${SPACE}/files/x.pdf`, ctx)).toMatchObject({ kind: "tab", id: `page:${SPACE}/files/x.pdf` });
    expect(popup(`${SPACE}/files/x.pdf`, `${APP}/`, [APP])).toBe("external");
    // Another app of the Space's router: a tab too.
    expect(routeUrl("https://files.apps.example/get/x.pdf", ctx).kind).toBe("tab");
  });

  test("another site stays the browser's, a file there too (the limit)", () => {
    const storage = "https://bucket.s3.example/obj/photo.jpg?X-Amz-Signature=t";
    expect(tabNavigation(storage, true, `${SPACE}/apps/files/`, [SPACE])).toBe("external");
    expect(routeUrl(storage, ctx)).toEqual({ kind: "external", url: storage });
    expect(popup(storage, `${SPACE}/apps/files/`, [SPACE])).toBe("external");
  });

  test("blob: and data: addresses a script saves stay in the page", () => {
    expect(tabNavigation("blob:https://space.example/1", true, `${SPACE}/apps/files/`, [SPACE])).toBe("allow");
    expect(tabNavigation("data:text/plain,hi", true, `${SPACE}/apps/files/`, [SPACE])).toBe("allow");
  });
});
