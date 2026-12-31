import { expect, test } from "bun:test";
import { eventually } from "../testing.ts";
import { processBirths } from "./mail.ts";
import { beginGroup, OWN_GROUP, signalGroup } from "./process-group.ts";

test("a group is all that a program started, also after the program itself ended", async () => {
  const code = `const p = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 60000)"], { stdio: ["ignore", "ignore", "ignore"] }); p.unref(); console.log(p.pid); await Bun.stdin.text();`;
  const first = Bun.spawn([process.execPath, "-e", code], { stdin: "pipe", stdout: "pipe", stderr: "inherit", ...OWN_GROUP });
  beginGroup(first.pid);
  const reader = first.stdout.getReader();
  const second = Number(new TextDecoder().decode((await reader.read()).value));
  expect(processBirths([second]).get(second)).toBeTruthy();
  await first.stdin.end();
  await first.exited;
  expect(signalGroup(first.pid, 0)).toBe(true);
  signalGroup(first.pid, "SIGKILL");
  expect(await eventually(() => !signalGroup(first.pid, 0) && processBirths([second]).size === 0, 3000)).toBe(true);
});
