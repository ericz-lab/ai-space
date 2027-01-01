/** `href` as an address, null when it is none. Not `URL.canParse`: an Android web view has it since Chromium 120 only, and this runs in pages. */
export function parseUrl(href: string, base?: string): URL | null {
  try {
    return new URL(href, base);
  } catch {
    return null;
  }
}
