import { expect, test } from "bun:test";
import { bodyOf, formOf, isChanged, isComplete } from "./BackupSettings.tsx";

const view = { kind: "s3" as const, target: "s3://b/p/", dir: "", sameDisk: false, endpoint: "https://e", region: "auto", bucket: "b", prefix: "p/", hasKey: true, keyLast4: "1234", fixed: [], missing: [], pending: 0 };

test("only the chosen kind's fields are sent", () => {
  const f = { ...formOf(view), dir: " /mnt/disk ", secretAccessKey: "s" };
  expect(bodyOf({ ...f, kind: "off" })).toEqual({ kind: "off" });
  expect(bodyOf({ ...f, kind: "dir" })).toEqual({ kind: "dir", dir: "/mnt/disk" });
  expect(bodyOf(f)).not.toHaveProperty("dir");
});

test("keys are typed together, or both left as they are", () => {
  const f = formOf(view);
  expect(isComplete(f, true)).toBe(true);
  expect(isComplete(f, false)).toBe(false);
  expect(isComplete({ ...f, accessKeyId: "a" }, true)).toBe(false);
  expect(isComplete({ ...f, secretAccessKey: "s" }, true)).toBe(false);
  expect(isComplete({ ...f, accessKeyId: "a", secretAccessKey: "s" }, false)).toBe(true);
  expect(isComplete({ ...f, bucket: " " }, true)).toBe(false);
  expect(isComplete({ ...f, kind: "dir" }, true)).toBe(false);
});

test("an untouched form changes nothing; another kind or a key does", () => {
  const f = formOf(view);
  expect(isChanged(f, view)).toBe(false);
  expect(isChanged({ ...f, dir: "/x" }, view)).toBe(false);
  expect(isChanged({ ...f, kind: "off" }, view)).toBe(true);
  expect(isChanged({ ...f, accessKeyId: "a", secretAccessKey: "s" }, view)).toBe(true);
});
