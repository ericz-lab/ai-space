import { afterEach, describe, expect, test } from "bun:test";
import { browserZone } from "./format.ts";

describe("browserZone", () => {
  const real = Intl.DateTimeFormat;
  afterEach(() => {
    Intl.DateTimeFormat = real;
  });

  test("the runtime's IANA zone", () => {
    expect(browserZone()).toBe(real().resolvedOptions().timeZone || "UTC");
  });

  test("UTC when the runtime names no zone or throws", () => {
    Intl.DateTimeFormat = (() => ({ resolvedOptions: () => ({ timeZone: "" }) })) as unknown as typeof Intl.DateTimeFormat;
    expect(browserZone()).toBe("UTC");
    Intl.DateTimeFormat = (() => {
      throw new RangeError("no ICU");
    }) as unknown as typeof Intl.DateTimeFormat;
    expect(browserZone()).toBe("UTC");
  });
});
