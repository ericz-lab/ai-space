import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AppGroupList } from "./AppGroupList.tsx";

const groups = [
  { key: "news", title: "News", icon: "📰" },
  { key: "notes", title: "Notes", icon: "/apps/notes/icon.svg" },
  { key: "david/x", title: "X", icon: "" },
];

test("each app is a line with its icon, its title, then the summary's two slots", () => {
  const html = renderToStaticMarkup(<AppGroupList groups={groups} onOpen={() => {}} summary={(g) => ({ after: <i>{g.key}-after</i>, meta: <b>{g.key}-meta</b> })} />);
  expect(html).toContain('<span class="svc-ico">📰</span>');
  expect(html).toContain('<img src="/apps/notes/icon.svg" alt="" loading="lazy"/>');
  // No icon: the package, as every app tile without one.
  expect(html).toContain('<span class="svc-ico">📦</span>');
  expect(html).toContain('<span class="task-line"><span class="task-name">News</span><i>news-after</i></span><span class="task-meta"><b>news-meta</b></span>');
  expect(html).toContain('data-app="david/x"');
});

test("a heading names the machine; a note stands in for an empty list", () => {
  const html = renderToStaticMarkup(<AppGroupList groups={[]} onOpen={() => {}} summary={() => ({ meta: null })} heading="On david" note="Not answering" />);
  expect(html).toContain('<span class="svc-name">On david</span>');
  expect(html).toContain('<p class="task-note">Not answering</p>');
  expect(renderToStaticMarkup(<AppGroupList groups={[]} onOpen={() => {}} summary={() => ({ meta: null })} heading="On david" />)).toBe("");
});
