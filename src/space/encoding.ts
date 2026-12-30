/** Text whose encoding nobody states: UTF-8, or the GBK that Chinese Windows writes (GB18030, which holds GBK and GB2312). */

/** `bytes` in `encoding`, or null when they are not that. `cut`: the end may fall inside a character, whose first bytes are then dropped. */
export function strictText(bytes: Uint8Array, encoding: "utf-8" | "gb18030", cut = false): string | null {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes, { stream: cut });
  } catch {
    return null;
  }
}

/** Whether most characters beyond ASCII are pairs as GB2312 has them: a text in a one-byte Western encoding has its accented letters alone. */
export function looksChinese(bytes: Uint8Array): boolean {
  let pairs = 0;
  let others = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i]! < 0x80) continue;
    if (bytes[i]! >= 0xa1 && bytes[i + 1]! >= 0xa1) (pairs++, i++);
    else others++;
  }
  return pairs > others;
}

/** What people write with two bytes a character in UTF-8, one script at a time: Latin, Greek, Cyrillic, Armenian, Hebrew, Arabic. */
const TWO_BYTE = [/^[\u00a0-\u024f]*$/, /^[\u00a0-\u00bf\u0386-\u03ce]*$/, /^[\u00a0-\u00bf\u0400-\u045f\u0490-\u04ff]*$/, /^[\u0531-\u0589]*$/, /^[\u00a0-\u00bf\u05b0-\u05f4]*$/, /^[\u00a0-\u00bf\u060c-\u06f9]*$/];

/**
 * `bytes` read as GBK, or null when they are UTF-8 or something else. A short GBK text can be valid UTF-8 by
 * accident (图 is the bytes of `ͼ`): it is taken for GBK only when its UTF-8 reading is nothing people write.
 */
export function gbkText(bytes: Uint8Array): string | null {
  const utf8 = strictText(bytes, "utf-8");
  if (utf8 !== null) {
    // An accent of its own, as macOS names files, belongs to the letter before it.
    const beyond = utf8.normalize("NFC").replace(/(\p{L})\p{M}+/gu, "$1").replace(/[\0-\x7f]+/g, "");
    if (/[^\0-\u07ff]/.test(beyond) || TWO_BYTE.some((script) => script.test(beyond))) return null;
  }
  return looksChinese(bytes) ? strictText(bytes, "gb18030") : null;
}
