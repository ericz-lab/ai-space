/**
 * Whether the page is used with a finger, so that writing brings a keyboard up on the screen. The desktop
 * client asks the same of the computer it runs on before it makes a window (desktop/electron/src/main/linux/phone.ts),
 * so there is one rule for what a phone is. Pure but for `byFinger`.
 *
 * The main pointer says so on every phone and tablet but a Linux phone: the desktop client reports
 * `pointer: fine` there, as on a computer. Such a phone is told by a screen that can be touched and is no
 * wider than a phone's. The screen and not the window: a touch laptop with a narrow window stays a computer.
 */

/** The widest phones are some 450 across; the short side of a small touch laptop's screen, scaled up, is over 500. */
const PHONE_WIDE = 480;

/** What a device says of itself: its main pointer is a finger, it can be touched at all, its screen. */
type Device = { coarse: boolean; touch: boolean; screen: { width: number; height: number } };

export const phoneScreen = ({ width, height }: Device["screen"]): boolean => Math.min(width, height) <= PHONE_WIDE;
/** A phone, whatever else is connected to it: a mouse, a keyboard, someone else's hand over a remote desktop. */
export const phoneDevice = ({ touch, screen }: Pick<Device, "touch" | "screen">): boolean => touch && phoneScreen(screen);
export const fingerDevice = ({ coarse, ...device }: Device): boolean => coarse || phoneDevice(device);

export const byFinger = (): boolean =>
  fingerDevice({
    coarse: matchMedia("(pointer: coarse)").matches,
    touch: navigator.maxTouchPoints > 0 || matchMedia("(any-pointer: coarse)").matches,
    screen,
  });
