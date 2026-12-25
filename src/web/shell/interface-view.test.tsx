import { expect, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { type Key, type Lang, LangContext, translate } from "../i18n.ts";
import { ShellContext } from "./context.ts";
import { changeText } from "./InterfaceNotice.tsx";
import { PartList } from "./Parts.tsx";
import { Rail } from "./Rail.tsx";
import { shell } from "./test-lists.ts";

const draw = (node: ReactNode, lang: Lang = "en") =>
  renderToStaticMarkup(
    <LangContext.Provider value={lang}>
      <ShellContext.Provider value={shell()}>{node}</ShellContext.Provider>
    </LangContext.Provider>,
  );
const noop = () => {};

test("a change is told by who made it and what it touched, in both languages", () => {
  const say = (lang: Lang) => (k: Key, vars?: Record<string, string>) => translate(lang, k, vars);
  const who = () => "Director";
  expect(changeText(say("en"), { at: 1, by: "space/director", what: ["colours", "text"] }, who)).toBe("Director changed the colours and the text size");
  expect(changeText(say("en"), { at: 1, by: null, what: ["colours", "text", "rail"] }, who)).toBe("You changed the interface");
  expect(changeText(say("zh"), { at: 1, by: "space/director", what: ["colours"] }, who)).toBe("Director改了配色");
});

test("a part has its height and a name before it is read, so nothing moves when it comes", () => {
  const html = draw(<PartList place="start" parts={[{ id: "p1", place: "start", ref: "widget:todo/today", h: 120 }]} />);
  expect(html).toContain('style="height:120px"');
  expect(html).toContain('aria-label="todo/today"');
  expect(html).not.toContain(translate("en", "iface.part.away"));
});

test("the rail's edge is there to be moved only where its width counts", () => {
  const rail = (over: { narrow?: boolean; onWidth?: (px: number) => void }) =>
    draw(<Rail pins={[]} badges={{}} unread={0} narrow={false} onNarrow={noop} onNew={noop} onSearch={noop} onOpen={noop} entryMenu={() => []} talkMenu={() => []} openMenu={noop} patch={noop} renaming={null} onRenamed={noop} {...over} />);
  expect(rail({ onWidth: noop })).toContain('role="separator"');
  expect(rail({ onWidth: noop, narrow: true })).not.toContain('role="separator"');
  expect(rail({})).not.toContain('role="separator"');
});
