import { describe, expect, test } from "bun:test";
import { type Copy, filesFor, mayFetch, onStart, type Pending, placeOf, readRecord, readRelease, readRequirement, readTeam, samePublisher, sourceAt, SOURCES, STARTS, verdict } from "./update.ts";

const sha = "a".repeat(64);
const file = (stable: string, name = stable.replace("desktop-", "desktop-1.2.0-")) => ({ name, size: 10, sha256: sha, stable });
const RELEASE = { version: "1.2.0", files: ["macos-arm64.zip", "macos-arm64.dmg", "windows-x64.exe", "linux-x64.AppImage", "linux-x64.tar.gz"].map((t) => file(`ai-space-desktop-${t}`)) };
const MAC: Copy = { packaged: true, version: "1.1.0", platform: "darwin", path: "/Applications/AI Space.app", appImage: false, installed: true, writable: true };

describe("a release's manifest", () => {
  test("gives its version and the files that say what they are", () => {
    const body = { product: "ai-space", version: "1.2.0", commit: "x", artifacts: [{ ...file("ai-space-desktop-macos-arm64.zip"), sha256: "A".repeat(64) }, { name: "install.sh", size: 1, sha256: sha }, { ...file("b"), size: 0 }, { ...file("c"), sha256: "short" }, { ...file("d"), name: "../up" }, null] };
    expect(readRelease(body)).toEqual({ version: "1.2.0", files: [file("ai-space-desktop-macos-arm64.zip")] });
  });
  test("is refused when it is another product's, of a test build, or no manifest", () => {
    for (const body of [null, "x", {}, { product: "other", version: "1.2.0", artifacts: [] }, { product: "ai-space", version: "1.2.0-dev.abc1234", artifacts: [] }, { product: "ai-space", version: "1.2.0" }]) expect(readRelease(body)).toBeNull();
  });
  test("comes over https; plain http only from this computer", () => {
    for (const s of SOURCES) expect([mayFetch(s.latest), mayFetch(s.files("1.2.0"))]).toEqual([true, true]);
    expect(sourceAt("http://127.0.0.1:9000/releases/")).toMatchObject({ latest: "http://127.0.0.1:9000/releases/latest/manifest.json" });
    expect(sourceAt("http://127.0.0.1:9000/r")!.files("1.2.0")).toBe("http://127.0.0.1:9000/r/v1.2.0");
    for (const u of ["http://example.com/r", "file:///tmp/r", "http://127.0.0.1.example.com/", "nonsense"]) expect(sourceAt(u)).toBeNull();
  });
});

describe("which copy replaces itself", () => {
  test("an installed release in a folder it may write to", () => {
    expect(placeOf(MAC)).toBeNull();
    expect(placeOf({ ...MAC, platform: "win32", path: "C:\\x" })).toBeNull();
    expect(placeOf({ ...MAC, platform: "linux", path: "/home/a/AI-Space.AppImage", appImage: true })).toBeNull();
    expect(placeOf({ ...MAC, path: "/Volumes/Work/Applications/AI Space.app" })).toBeNull();
  });
  test("a run from source and a test build never look", () => {
    expect(placeOf({ ...MAC, packaged: false })).toEqual({ off: "source" });
    expect(placeOf({ ...MAC, version: "1.1.0-dev.abc1234" })).toEqual({ off: "build" });
  });
  test("every other copy only says that a newer version is there, and why", () => {
    expect(placeOf({ ...MAC, path: "/Volumes/AI Space 1.1.0/AI Space.app", writable: false })).toEqual({ manual: "image" });
    expect(placeOf({ ...MAC, path: "/private/var/folders/x/T/AppTranslocation/1-2/d/AI Space.app" })).toEqual({ manual: "moved" });
    expect(placeOf({ ...MAC, writable: false })).toEqual({ manual: "folder" });
    expect(placeOf({ ...MAC, platform: "linux", path: "/opt/ai-space" })).toEqual({ manual: "tarball" });
    expect(placeOf({ ...MAC, platform: "win32", installed: false })).toEqual({ manual: "copy" });
  });
});

describe("what is done about a release", () => {
  const own = "ai-space-desktop-macos-arm64.zip";
  test("each system has its own file, and the one a person downloads", () => {
    expect(filesFor("darwin", "arm64", false)).toEqual({ own, download: "ai-space-desktop-macos-arm64.dmg" });
    expect(filesFor("win32", "arm64", false)).toEqual({ own: "ai-space-desktop-windows-x64.exe", download: "ai-space-desktop-windows-x64.exe" });
    expect(filesFor("linux", "x64", true).own).toBe("ai-space-desktop-linux-x64.AppImage");
    expect(filesFor("linux", "x64", false)).toEqual({ own: null, download: "ai-space-desktop-linux-x64.tar.gz" });
  });
  test("only a higher version counts, by its numbers", () => {
    const of = (version: string) => verdict(RELEASE, { version, place: null, own, team: false }).kind;
    expect([of("1.1.9"), of("1.2.0"), of("1.10.0"), of("0.9.9")]).toEqual(["take", "current", "current", "take"]);
  });
  test("a release without this system's file has nothing for it", () => {
    expect(verdict({ ...RELEASE, files: [] }, { version: "1.1.0", place: null, own, team: false })).toEqual({ kind: "current" });
  });
  test("a client signed by a team does not even fetch an unsigned release; one signed ad hoc does", () => {
    const r = { version: "1.2.0", files: [file(own, "ai-space-desktop-1.2.0-macos-arm64-unsigned.zip")] };
    expect(verdict(r, { version: "1.1.0", place: null, own, team: true })).toEqual({ kind: "manual", why: "unsigned" });
    expect(verdict(r, { version: "1.1.0", place: null, own, team: false }).kind).toBe("take");
    expect(verdict(RELEASE, { version: "1.1.0", place: null, own, team: true }).kind).toBe("take");
  });
  test("a copy that may not replace itself is told, not updated", () => {
    expect(verdict(RELEASE, { version: "1.1.0", place: { manual: "folder" }, own, team: false })).toEqual({ kind: "manual", why: "folder" });
  });
});

describe("signatures", () => {
  test("a team is ten letters and digits; ad hoc has none", () => {
    expect(readTeam("Identifier=x\nTeamIdentifier=ABCDE12345\nSealed Resources")).toBe("ABCDE12345");
    expect(readTeam("Signature=adhoc\nTeamIdentifier=not set\n")).toBeNull();
    expect(readTeam("code object is not signed at all")).toBeNull();
  });
  test("the requirement is read as codesign prints it", () => {
    expect(readRequirement('Executable=/x\ndesignated => identifier "a.b" and anchor apple generic\n')).toBe('identifier "a.b" and anchor apple generic');
    expect(readRequirement('# designated => cdhash H"00"\n')).toBe('cdhash H"00"');
    expect(readRequirement("")).toBeNull();
  });
  test("Windows: a signed client takes only its own publisher's installer", () => {
    expect(samePublisher("NotSigned|\r\nNotSigned|\r\n")).toBe(true);
    expect(samePublisher("Valid|CN=A\r\nValid|CN=A\r\n")).toBe(true);
    for (const next of ["Valid|CN=B", "NotSigned|", "HashMismatch|CN=A", ""]) expect(samePublisher(`Valid|CN=A\r\n${next}\r\n`)).toBe(false);
  });
});

describe("the record of a hand-over", () => {
  const pending: Pending = { from: "1.1.0", to: "1.2.0", installed: "/a/AI Space.app", previous: "/a/.x/previous", starts: 0, back: { space: "s", hash: "/talk/1" } };
  test("is read as it was written, and as nothing when it is not one", () => {
    expect(readRecord(JSON.stringify({ pending, failed: { version: "1.0.0", why: "start" } }))).toEqual({ pending, failed: { version: "1.0.0", why: "start" } });
    for (const raw of [undefined, "", "{", "null", '{"pending":{"to":"1.2.0"},"failed":{"version":"x","why":"start"}}']) expect(readRecord(raw)).toEqual({});
  });
  test("the new version counts its starts, and gives up on itself after enough of them", () => {
    let r = { pending };
    for (let i = 1; i <= STARTS; i++) {
      const s = onStart(r, "1.2.0", "swapped");
      expect(s).toEqual({ next: { pending: { ...pending, starts: i } }, back: pending.back! });
      r = s.next as typeof r;
    }
    expect(onStart(r, "1.2.0", "swapped")).toEqual({ next: { failed: { version: "1.2.0", why: "start" } }, undo: { ...pending, starts: STARTS } });
  });
  test("the old version finds out how it went", () => {
    expect(onStart({ pending }, "1.1.0", "rolled-back").next).toEqual({ failed: { version: "1.2.0", why: "start" } });
    expect(onStart({ pending }, "1.1.0", "kept").next).toEqual({ failed: { version: "1.2.0", why: "swap" } });
    // The computer went down before anything moved: it is tried again at the next quit.
    expect(onStart({ pending }, "1.1.0", "").next).toEqual({});
    expect(onStart({ pending: { ...pending, previous: "" } }, "1.1.0", "").next).toEqual({ failed: { version: "1.2.0", why: "installer" } });
    expect(onStart({ failed: { version: "1.2.0", why: "start" } }, "1.1.0", "")).toEqual({ next: { failed: { version: "1.2.0", why: "start" } } });
  });
});
