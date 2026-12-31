import { expect, test } from "bun:test";
import { phoneDevice } from "../../../../src/web/by-finger.ts";
import { hasSection, CLIENT_SECTIONS } from "./client-settings.ts";
import { parseFlags } from "./flags.ts";
import { phoneWords, t, tableKeys, type Key } from "./i18n.ts";
import { listsTouchscreen } from "./linux-phone.ts";

const device = (name: string, prop: string, handlers: string) => `I: Bus=0000 Vendor=0000 Product=0000 Version=0000
N: Name="${name}"
P: Phys=
H: Handlers=${handlers}
B: PROP=${prop}
B: EV=b
`;
const touchscreen = device("Synaptics S3908 Touchscreen", "2", "event3");
const keys = device("gpio-keys", "0", "kbd event0");
// What a remote desktop brings to the phone it shows.
const mouse = device("remote mouse", "0", "mouse0 event7");
const touchpad = device("ELAN Touchpad", "5", "mouse1 event5");

test("a touchscreen is told from a touchpad, a mouse and keys", () => {
  expect(listsTouchscreen([keys, touchscreen].join("\n"))).toBe(true);
  expect(listsTouchscreen([keys, mouse, touchscreen].join("\n"))).toBe(true);
  expect(listsTouchscreen(device("Wacom Pen and multitouch", "20000000000002", "event9"))).toBe(true);
  expect(listsTouchscreen([keys, mouse, touchpad].join("\n"))).toBe(false);
  expect(listsTouchscreen("")).toBe(false);
});

test("a phone is a phone with a mouse connected and on its side; a computer never, with a touchscreen neither", () => {
  const upright = { width: 419, height: 936 };
  const touch = (devices: string) => listsTouchscreen(devices);
  expect(phoneDevice({ touch: touch(touchscreen + mouse), screen: upright })).toBe(true);
  expect(phoneDevice({ touch: touch(touchscreen), screen: { width: 936, height: 419 } })).toBe(true);
  expect(phoneDevice({ touch: touch(touchscreen), screen: { width: 1280, height: 800 } })).toBe(false);
  expect(phoneDevice({ touch: touch(keys + mouse), screen: upright })).toBe(false);
});

test("--phone is a Linux phone, and nothing else says so", () => {
  expect(parseFlags(["--phone", "--size=419x936"])).toMatchObject({ phone: true, platform: "linux", size: { width: 419, height: 936 } });
  expect(parseFlags(["--platform=linux"]).phone).toBe(false);
});

test("a phone's settings leave out what only a computer runs; a computer has them all", () => {
  expect(CLIENT_SECTIONS.filter((x) => hasSection(x, true))).toEqual(["connections", "local-space", "downloads", "notifications", "general"]);
  expect(CLIENT_SECTIONS.every((x) => hasSection(x, false))).toBe(true);
});

test("on a phone this computer is this phone, and another computer stays one", () => {
  expect(phoneWords(t("en", "connectionsBody"))).toStartWith("The Spaces this phone opens.");
  expect(phoneWords(t("zh", "localSpaceName"))).toBe("这台手机");
  expect(phoneWords(t("en", "pairAllowTitle"))).toBe("Allow this phone on the Space's computer");
  expect(phoneWords("This Computer")).toBe("This Phone");
  for (const lang of ["en", "zh"] as const) for (const key of tableKeys(lang)) expect(phoneWords(t(lang, key as Key))).not.toMatch(/this computer|这台电脑/i);
});
