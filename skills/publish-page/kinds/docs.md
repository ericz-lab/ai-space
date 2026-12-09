# Document pages: written work read in tabs

Use when: long-form writing to read, review and comment on (a spec, design doc, proposal, plan, report, handbook, guide, meeting notes), especially with several parts that read better as tabs.
Words: document, doc, spec, RFC, proposal, plan, report, memo, handbook, guide, manual, write-up, meeting notes; 文档, 方案, 技术方案, 需求文档, 设计文档, 计划书, 报告, 说明书, 手册, 指南, 会议纪要.

When the work is mostly text to read (and later revise from comments), publish a **document
page** instead of hand-made HTML. Its folder has `doc.json` at the root (no index.html needed) and
one Markdown file per tab. W-Pages gives it a reading layout with good Chinese and English
typography, tabs, an outline that follows the reader, links to every heading, code blocks with a
copy button, tables that scroll sideways, print to PDF, and the Markdown of each tab to download.
People comment on a heading, paragraph, list item, table cell or code block, or on words they
select; each comment names the tab, its file, the headings above it and the quoted words. A page
whose point is its look (a landing page, a dashboard, an interactive demo) stays an ordinary page.

```
shift-planner/
  doc.json
  overview.md
  design.md
  images/architecture.svg
```

```json
{
  "title": "Shift planner v2",
  "subtitle": "Drafts from rules; managers only adjust",
  "author": "Store systems team",
  "date": "2026-11-25",
  "tabs": [
    { "id": "overview", "title": "Overview", "file": "overview.md" },
    { "id": "design", "title": "Design", "file": "design.md" }
  ]
}
```

`overview.md`:

````markdown
## Goals

1. Cut weekly rota time to **30 minutes** per store.
2. Catch conflicts before the rota is published.

> [!NOTE]
> A *shift* is a fixed slot of work time; *rostering* puts people into shifts.

| Metric | Now | Target |
|:--|--:|--:|
| Rota time (h/week) | 2.4 | ≤ 0.5 |

See the [data model](design.md#data-model) for details.[^q4]

- [x] Agree the contract-hours field with HR
- [ ] Load test: 140 shifts in under 2 s

[^q4]: Measured over Q4 2026 in all 48 stores.
````

- `title` and `tabs` are required; `subtitle`, `author` and `date` show under the title. Each tab
  needs an `id` (letters, digits, `-`, `_`; keep it stable: comments are pinned to it); `title`
  defaults to the id and `file` to `<id>.md`. Order the tabs the way they should read. One tab is
  fine: then there is no tab bar, only the outline.
- The doc's title is shown above every tab: start a tab with `##` headings, not another `#` title.
  `##` and `###` headings make the outline and the link targets (`#<tab>/<heading>`).
- Markdown is GitHub's: headings, paragraphs, **bold**, *italic*, ~~strike~~, `code`, lists,
  task lists (`- [ ]`, `- [x]`), tables with `:--` alignment, fenced code with a language, quotes,
  callouts (`> [!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]`, `[!CAUTION]`, an optional title
  after the marker), `---` rules, footnotes (`[^id]` and `[^id]: text`), links, images.
  Raw HTML is shown as text, not rendered; Mermaid and math are shown as code.
- Images and other files are relative to the Markdown file (`images/architecture.svg`); an image
  alone in a paragraph becomes a figure with its alt text as the caption. A link to another tab's
  file (`design.md#data-model`) opens that tab at that heading; `#data-model` is a heading in the
  same tab (lower case, spaces as `-`, Chinese kept as it is: `#数据模型`).
- Publish the folder like any page: `space pages publish ./shift-planner --name shift-planner`.
  Errors name the problem (`docs_invalid`, `docs_file_missing`, `docs_duplicate_tab`,
  `docs_too_large`: a tab's file over 1 MB; split it into tabs).
- To act on a comment, find the quoted words in the named tab's file, edit the Markdown there and
  publish the folder again under the same name. Keep headings' wording and tab ids unless the
  change is about them: comments follow a block by its place under its heading, then by its text.
