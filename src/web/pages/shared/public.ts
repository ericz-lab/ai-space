/**
 * For a kind's public page (served in src/shell.ts): its data, the visitor's language, the title
 * chip and a toast. Nothing about comments or the app.
 */
export function readData<T>(): T {
  return JSON.parse(document.getElementById("wp-data")!.textContent!) as T;
}

/** The visitor's language, zh or en, from the browser; also set on <html lang>. */
export function publicLang(): "zh" | "en" {
  const zh = navigator.language.toLowerCase().startsWith("zh");
  document.documentElement.lang = zh ? "zh-CN" : "en";
  return zh ? "zh" : "en";
}

/** The title chip at the top left: a name and a quieter note. */
export function setHead(title: string, note = "") {
  const head = document.getElementById("head")!;
  head.querySelector("b")!.textContent = title;
  head.querySelector("span")!.textContent = note;
  head.hidden = false;
}

let timer = 0;
export function toast(text: string) {
  const t = document.getElementById("toast")!;
  t.textContent = text;
  t.classList.add("show");
  clearTimeout(timer);
  timer = window.setTimeout(() => t.classList.remove("show"), 1600);
}
