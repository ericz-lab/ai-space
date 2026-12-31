/**
 * A Linux phone (docs/electron-desktop.md#on-a-linux-phone), as the kernel describes its touchscreen: Electron
 * says `unknown` of touch there. The rule itself is the page's (src/web/by-finger.ts). Pure.
 */

/** `INPUT_PROP_DIRECT`: what is touched is what is shown. A touchpad has not this one, nor has a mouse. */
const DIRECT = 1n << 1n;

/** Whether /proc/bus/input/devices lists a touchscreen. */
export const listsTouchscreen = (devices: string): boolean => [...devices.matchAll(/^B: PROP=([\da-f]+)\s*$/gim)].some((m) => (BigInt(`0x${m[1]}`) & DIRECT) !== 0n);

/**
 * The main pointer is a finger, and nothing hovers, whatever else is connected (a remote desktop brings a mouse of
 * its own): Blink's numbers for `pointer: coarse` and `hover: none`, which Chromium on Linux never finds itself.
 */
export const FINGER_SETTINGS = "primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1";
