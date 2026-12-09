/**
 * What voice needs of the system beyond the key hook (src/main/voice-keys.ts): the paste into the
 * field in front with the clipboard put back, a screenshot of the display under the pointer, and
 * the permissions Settings › Voice shows (docs/electron-desktop.md#voice-in-any-app).
 */
import { BrowserWindow, clipboard, type ClipboardBookmark, ClipboardItem, desktopCapturer, type NativeImage, nativeImage, screen, shell, systemPreferences, webContents, type WebContents } from "electron";
import { type Delivery, delivery, firstFitting, RESTORE_MS, restores, shotSize } from "../shared/dictation.ts";
import type { Platform } from "../shared/platform.ts";

// ---------------------------------------------------------------- the paste

const EDITABLE = `(() => { const e = document.activeElement; return document.hasFocus() && !!e && (e.isContentEditable || e.tagName === "TEXTAREA" || (e.tagName === "INPUT" && !/^(button|checkbox|radio|range|color|file|submit|reset|image|hidden)$/i.test(e.type))); })()`;

/** This client's page that has the keyboard and a text field focused in it, if any (the overlay never takes it). */
export async function ownField(main: BrowserWindow | null): Promise<WebContents | null> {
  const w = BrowserWindow.getFocusedWindow();
  if (!w || w.isDestroyed()) return null;
  const wc = webContents.getFocusedWebContents() ?? w.webContents;
  if (main && w !== main) return null;
  for (const f of wc.mainFrame.framesInSubtree) {
    try {
      if (await f.executeJavaScript(EDITABLE)) return wc;
    } catch {
      // a frame that went away
    }
  }
  return null;
}

type Saved = Record<string, Blob | ClipboardBookmark>[];

/** Every item of the clipboard, every type of each, read now (what `clipboard.read()` hands back is read lazily). */
async function save(): Promise<Saved> {
  try {
    const items = await clipboard.read();
    return await Promise.all(items.map(async (it) => Object.fromEntries(await Promise.all(it.types.map(async (t) => [t, await it.getType(t)] as const)))));
  } catch {
    return [];
  }
}

async function restore(s: Saved): Promise<void> {
  if (!s.length) return clipboard.clear();
  await clipboard.write(s.map((r) => new ClipboardItem(r)));
}

/** macOS: the pasted words are marked transient, so clipboard managers skip them (`org.nspasteboard.TransientType`). */
async function writeTransient(text: string, platform: Platform): Promise<void> {
  if (platform === "darwin") {
    try {
      return await clipboard.write([new ClipboardItem({ "text/plain": text, 'electron application/osclipboard;format="org.nspasteboard.TransientType"': "" })]);
    } catch {
      // a build without custom formats: plain text
    }
  }
  await clipboard.writeText(text);
}

/**
 * The words into the field in front: typed into this client's own field when it has the keyboard;
 * else on the clipboard with the paste keystroke posted to the app in front and the clipboard's
 * earlier items (every type) put back after 0.8 s, unless something else was copied meanwhile;
 * else left on the clipboard.
 */
export async function putText(o: { text: string; main: BrowserWindow | null; platform: Platform; canPost: boolean; post: () => boolean; log: (l: string) => void }): Promise<Delivery> {
  const own = await ownField(o.main);
  const d = delivery({ ownFocused: !!own, canPost: o.canPost });
  if (d === "own") {
    own!.insertText(o.text);
    return d;
  }
  if (d === "clipboard") {
    await clipboard.writeText(o.text);
    return d;
  }
  const saved = await save();
  await writeTransient(o.text, o.platform);
  if (!o.post()) {
    await clipboard.writeText(o.text);
    return "clipboard";
  }
  setTimeout(() => {
    void clipboard
      .readText()
      .then((now) => (restores(d, now === o.text) ? restore(saved) : undefined))
      .catch((e: Error) => o.log(`voice: clipboard: ${e.message}`));
  }, RESTORE_MS);
  return d;
}

// ---------------------------------------------------------------- the screenshot

/** The display under the pointer as a JPEG within the budget (the overlay is left out: content protection); null when it cannot be had. */
export async function screenShot(log: (l: string) => void): Promise<Uint8Array | null> {
  const shot = await screenImage(log);
  return shot ? jpegWithin(shot.image) : null;
}

/**
 * The display under the pointer as the system gives it, at most 2560 px on its long side, with its
 * pixels per CSS pixel (Quick Order's editor edits it before it is stepped down); null when it cannot be had.
 */
export async function screenImage(log: (l: string) => void): Promise<{ image: NativeImage; scale: number } | null> {
  const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const full = { width: Math.round(d.size.width * d.scaleFactor), height: Math.round(d.size.height * d.scaleFactor) };
  const size = shotSize(full.width, full.height, 2560);
  try {
    const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: size });
    const src = sources.find((s) => s.display_id === String(d.id)) ?? (sources.length === 1 ? sources[0] : undefined);
    if (!src || src.thumbnail.isEmpty()) return null;
    return { image: src.thumbnail, scale: src.thumbnail.getSize().width / Math.max(1, d.size.width) };
  } catch (e) {
    log(`voice: screenshot: ${(e as Error).message}`);
    return null;
  }
}

/** A picture as the first JPEG step that fits (src/shared/dictation.ts `SHOT_STEPS`). */
export function jpegWithin(img: NativeImage): Uint8Array | null {
  const { width, height } = img.getSize();
  const out = firstFitting((step) => {
    const s = shotSize(width, height, step.longSide);
    const pic = s.width < width ? img.resize({ width: s.width, height: s.height, quality: "good" }) : img;
    return pic.toJPEG(step.quality);
  });
  return out ? new Uint8Array(out) : null;
}

/** A stand-in screen for the developer drive: no real screen is read. */
export function fakeScreen(): Uint8Array | null {
  const w = 640;
  const h = 400;
  const px = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      px[i] = 200 - (y >> 2);
      px[i + 1] = 120 + (x >> 3);
      px[i + 2] = 90;
      px[i + 3] = 255;
    }
  return jpegWithin(nativeImage.createFromBitmap(px, { width: w, height: h }));
}

// ---------------------------------------------------------------- permissions

export type Grant = "granted" | "denied" | "not-determined" | "restricted" | "unknown";
export type Permissions = { accessibility?: Grant; microphone?: Grant; screen?: Grant };

/** What Settings shows: macOS all three, Windows the microphone's switch, Linux none. */
export function permissions(platform: Platform): Permissions {
  const media = (k: "microphone" | "screen"): Grant => {
    try {
      return systemPreferences.getMediaAccessStatus(k) as Grant;
    } catch {
      return "unknown";
    }
  };
  if (platform === "darwin") return { accessibility: systemPreferences.isTrustedAccessibilityClient(false) ? "granted" : "denied", microphone: media("microphone"), screen: media("screen") };
  if (platform === "win32") return { microphone: media("microphone") };
  return {};
}

export type PermissionKind = "accessibility" | "microphone" | "screen";

const PANES: Record<Platform, Partial<Record<PermissionKind, string>>> = {
  darwin: {
    accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    microphone: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
    screen: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  },
  win32: { microphone: "ms-settings:privacy-microphone" },
  linux: {},
};

/** The system's settings pane for a permission. */
export function openPane(platform: Platform, kind: PermissionKind): boolean {
  const url = PANES[platform][kind];
  if (!url) return false;
  void shell.openExternal(url);
  return true;
}

/** The system's own prompt, where there is one (shown once; afterwards only the pane helps). */
export async function ask(platform: Platform, kind: PermissionKind): Promise<void> {
  if (platform !== "darwin") return;
  if (kind === "accessibility") systemPreferences.isTrustedAccessibilityClient(true);
  else if (kind === "microphone") await systemPreferences.askForMediaAccess("microphone");
  // Screen Recording has no prompt of its own to call: the first capture shows the system's.
  else await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 1, height: 1 } }).catch(() => []);
}
