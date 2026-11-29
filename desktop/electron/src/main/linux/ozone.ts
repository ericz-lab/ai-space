/**
 * Imported first by src/main/index.ts: on Linux in a Wayland session, this process starts again in
 * place (`process.execve`: the same process id, standard streams and exit code, so a launcher, the
 * AppImage runtime or a test waiting on it sees one run) with `--ozone-platform=x11`, before
 * Electron has opened a window. The rule is src/shared/linux-session.ts's.
 */
import { asPlatform } from "../../shared/platform.ts";
import { ozoneChoice, withSwitches } from "../../shared/linux-session.ts";

const choice = ozoneChoice(asPlatform(process.platform), process.env, process.argv);
if (choice.relaunch) {
  const execve = (process as { execve?: (file: string, args: string[], env: NodeJS.ProcessEnv) => never }).execve;
  if (typeof execve === "function") {
    try {
      execve.call(process, process.execPath, withSwitches(process.argv, choice.args), process.env);
    } catch (e) {
      console.error(`[ozone] could not start again through XWayland: ${(e as Error).message}`);
    }
  }
}
