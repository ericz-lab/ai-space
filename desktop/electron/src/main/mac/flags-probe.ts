/**
 * macOS: whether a held modifier is still down, read every 100 ms while a hold lasts
 * (src/main/voice-keys.ts `ModifierProbe`), for the release the key hook can miss (a secure field
 * took the keyboard, the event tap was paused). It asks the system itself:
 * `CGEventSourceFlagsState(kCGEventSourceStateHIDSystemState)`, whose device bits tell right ⌥ and
 * right ⌘ from the left ones, through `osascript -l JavaScript` (the system's own JavaScript for
 * Automation, which reaches CoreGraphics), so no native code ships with the client. The reading
 * needs no permission. The process lives only while a key is held, and at most 95 s.
 *
 * The decision (two clear readings after the key's bit was seen set) is src/shared/hold-key.ts
 * `FlagsProbe`; a system that does not report the bit never ends a hold early.
 */
import { spawn } from "node:child_process";
import { FlagsProbe, type HoldKeyId, MAC_DEVICE_BIT } from "../../shared/hold-key.ts";

const SCRIPT = `ObjC.import('CoreGraphics');
function run() {
  const out = $.NSFileHandle.fileHandleWithStandardOutput;
  for (let i = 0; i < 950; i++) {
    const s = $(String($.CGEventSourceFlagsState(1)) + "\\n");
    out.writeData(s.dataUsingEncoding($.NSUTF8StringEncoding));
    delay(0.1);
  }
}`;

export function macFlagsProbe(log: (line: string) => void): (key: HoldKeyId, onUp: () => void) => (() => void) | null {
  return (key, onUp) => {
    const bit = MAC_DEVICE_BIT[key];
    if (!bit) return null;
    const probe = new FlagsProbe(bit);
    let done = false;
    let rest = "";
    const p = spawn("/usr/bin/osascript", ["-l", "JavaScript", "-e", SCRIPT], { stdio: ["ignore", "pipe", "ignore"] });
    p.on("error", (e) => log(`voice: the modifier reading did not start: ${e.message}`));
    p.stdout.on("data", (b: Buffer) => {
      const lines = (rest + b.toString("utf8")).split("\n");
      rest = lines.pop() ?? "";
      for (const l of lines) {
        const flags = Number(l.trim());
        if (done || !Number.isFinite(flags)) continue;
        if (probe.read(flags) === "up") {
          done = true;
          p.kill();
          onUp();
        }
      }
    });
    return () => {
      done = true;
      if (p.exitCode === null) p.kill();
    };
  };
}
