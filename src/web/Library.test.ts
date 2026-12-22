import { expect, test } from "bun:test";
import { BUILTIN_ICONS } from "../space/panel/builtin-icons.ts";
import { opensByDefault, rank } from "../space/shortcuts/ranking.ts";
import { translate } from "./i18n.ts";
import { libraryEntries } from "./Library.tsx";

test("a built-in is found by its whole title, in either language, and Enter opens it", () => {
  const entries = libraryEntries({ apps: [], agents: [], widgets: [], builtins: BUILTIN_ICONS }, "en", (k) => translate("en", k), "");
  for (const [query, key] of [["app store", "builtin:store"], ["app s", "builtin:store"], ["Remote Desktop", "builtin:desktop"], ["远程桌面", "builtin:desktop"], ["desktop", "builtin:desktop"], ["inbox", "builtin:inbox"]] as const) {
    const first = rank(query, entries)[0];
    expect(first?.key, query).toBe(key);
    expect(opensByDefault(query, first), query).toBe(true);
  }
});
