/**
 * The system's switch for the microphone (docs/electron-desktop.md#the-microphone): asked for the first time by whoever
 * needs it (`microphoneAllowed`), and once it refused, where the person goes to turn it. The client opens the system's
 * page and never changes it. The shell's page says it (src/web/MicNotice.tsx); for voice in any app and Live Desk,
 * whose overlays take no click, a dialog of the system's does, in the same words.
 */
import { app, dialog, systemPreferences } from "electron";
import { restartArgs } from "../shared/permission-helper.ts";
import type { Platform } from "../shared/platform.ts";
import type { Ctx } from "./ctx.ts";
import type { MicEvents } from "./voice-flow.ts";
import { MicSwitch } from "./mic-switch.ts";
import { openPane } from "./voice-system.ts";

/** A developer run with Chromium's made-up microphone (`--fake-media`): this stands in for the system, which is not asked. */
let fake: { granted: boolean } | null = null;
export const useFakeMicrophone = (granted: boolean) => void (fake = { granted });

const status = () => {
  if (fake) return fake.granted ? "granted" : "denied";
  try {
    return systemPreferences.getMediaAccessStatus("microphone");
  } catch {
    return "unknown";
  }
};
const heard = new Set<() => void>();

/** The system's microphone permission, asked for on macOS the first time. */
export async function microphoneAllowed(platform: Platform): Promise<boolean> {
  if (platform === "linux") return true;
  const now = status();
  if (now === "granted") return true;
  if (now === "not-determined" && platform === "darwin" && (await systemPreferences.askForMediaAccess("microphone").catch(() => false))) return true;
  for (const refused of heard) refused();
  return false;
}

/** What a run nobody sees would have opened. */
export const micAsked: string[] = [];

export function followMicrophone(o: { platform: Platform; quiet: boolean; log: (line: string) => void; quit: () => void; changed: () => void }): MicSwitch {
  const act = (what: string, fn: () => void) => {
    o.log(`microphone: ${what}`);
    if (o.quiet) micAsked.push(what);
    else fn();
  };
  const mic = new MicSwitch({
    granted: () => status() === "granted",
    openPane: () => act("the system's page", () => void openPane(o.platform, "microphone")),
    restart: () =>
      act("restart", () => {
        app.relaunch({ args: restartArgs(process.argv.slice(1)) });
        o.quit();
      }),
    changed: o.changed,
  });
  heard.add(() => mic.refused());
  return mic;
}

/** An overlay's microphone: refused, its words are followed by the way to the switch (`sayBlocked`). */
export const withWay = (ctx: Pick<Ctx, "commands">, e: MicEvents): MicEvents => ({
  ...e,
  fail: (kind, detail) => {
    e.fail(kind, detail);
    if (kind === "denied") ctx.commands.run(MIC_BLOCKED);
  },
});
export const MIC_BLOCKED = "microphone.blocked";

/** Refused where no page can say it: the way to the switch, or a restart when the person has been there. */
export async function sayBlocked(mic: MicSwitch, ctx: Pick<Ctx, "i18n" | "log">, quiet: boolean): Promise<void> {
  const restart = mic.state === "restart";
  if (mic.state === "ok") return;
  if (quiet) return ctx.log(`microphone: would say ${mic.state}`);
  const t = ctx.i18n.t;
  const { response } = await dialog.showMessageBox({ type: "info", message: t(restart ? "mic.restart" : "mic.system"), buttons: [t(restart ? "mic.restartNow" : "mic.openSystem"), t("mic.notNow")], defaultId: 0, cancelId: 1 });
  if (response !== 0) return;
  if (restart) mic.restart();
  else mic.open();
}
