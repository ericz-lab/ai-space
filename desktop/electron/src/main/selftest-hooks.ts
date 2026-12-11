/**
 * What the desktop self-test (src/main/features/desktop-selftest.ts) reaches inside the features: each
 * feature puts its part here only in that run (`AI_SPACE_DEV_DRIVE=1` and `--desktop-selftest`), so
 * nothing of it exists in a person's client.
 */
import type { BrowserWindow } from "electron";
import type { Rect } from "../shared/overlay.ts";

export type BallProbe = {
  win(): BrowserWindow | null;
  /** The ball's window made again (mapped after every other window: a bare X server stacks the newest first). */
  again(): void;
  /** The ball's own view of itself: the dial open, the clicks let through (forwarding), the input shape (Linux). */
  /** `passes`: the last page hit-test answers (`ball.pass`), as `<ms since start> through|takes`, for a failure's detail. */
  state(): { open: boolean; through: boolean | null; shape: Rect[] | null; origin: { x: number; y: number }; presses: number; passes: string[] };
};

export type VoiceProbe = {
  /** A key as the hook reports it (only where no native hook runs: macOS in a test run). */
  feed(code: number, down: boolean): void;
  busy(): string;
  /** The microphone is open: what is said from here on is recorded. */
  listening(): boolean;
  mechanism(): string;
};

export const selftestHooks: { ball?: BallProbe; voice?: VoiceProbe } = {};

export const desktopSelftest = () => process.env.AI_SPACE_DEV_DRIVE === "1" && process.argv.includes("--desktop-selftest");
