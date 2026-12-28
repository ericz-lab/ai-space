import { expect, test } from "bun:test";
import { ReadsOnce } from "./reads-once.ts";

const made = (holdMs?: number) => {
  const reads: boolean[] = [];
  return { reads, once: new ReadsOnce((rest) => reads.push(rest), 10, holdMs) };
};

test("what is asked for around one moment is one read, with the rest when anyone wants it", async () => {
  const { reads, once } = made();
  once.soon();
  once.soon(true);
  once.soon();
  await Bun.sleep(30);
  expect(reads).toEqual([true]);
  once.soon();
  await Bun.sleep(30);
  expect(reads).toEqual([true, false]);
});

test("a read waits for the change that is on its way, whichever came first, and takes in its news", async () => {
  const { reads, once } = made();
  const change = Promise.withResolvers<void>();
  once.soon(true);
  once.after(change.promise);
  once.soon();
  await Bun.sleep(40);
  expect(reads).toEqual([]);
  change.resolve();
  await Bun.sleep(3);
  once.soon();
  await Bun.sleep(30);
  expect(reads).toEqual([true]);
});

test("a change that is refused or never answered holds nothing for long", async () => {
  const { reads, once } = made(20);
  once.after(Promise.reject(new Error("no")));
  once.after(new Promise(() => {}));
  once.soon();
  await Bun.sleep(60);
  expect(reads).toEqual([false]);
});

test("a read made now leaves none to come", async () => {
  const { reads, once } = made();
  once.soon(true);
  once.drop();
  await Bun.sleep(30);
  expect(reads).toEqual([]);
});
