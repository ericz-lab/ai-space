---
name: publish-page
description: Publish work as a web page with W-Pages so it has its own address in the browser on this machine, update it, list pages or roll one back. A page can be plain HTML (a file, a folder or a zip) or one of W-Pages' kinds for visual and written work, such as UI designs side by side, a slide deck, a document, a spreadsheet, a data dashboard, a whiteboard, a design system or a motion piece; each kind is described in kinds/. Use when the user asks to publish, host, share, present, preview in a browser or give an address or link to something they made (a page, report, prototype, deck, doc, table, chart, board, design or animation), or says 发布页面, 发布网页, 上线, 给我一个链接, 在浏览器里打开, 分享出去, 做成网页, 设计稿, 幻灯片, 文档, 表格, 看板, 白板, 设计规范, 动效.
argument-hint: <file.html | folder | file.zip> [--name n] [--secret]
allowed-tools: Bash(space pages *)
---

# Publish a page

W-Pages is built into the Space: it keeps web pages on this machine, each at its own address
(`http://127.0.0.1:8703/p/<name>/` by default, on the Space's pages listener) with every version
kept. The `space` command talks to the running Space; run it from wherever the files are.

```bash
space pages publish ./report.html                 # a new page named after the file
space pages publish ./site --name team-wiki       # create or update exactly team-wiki
space pages publish ./site.zip --name demo        # a zip works the same way
space pages publish ./draft.html --secret         # a random tail on the address, not indexed
space pages publish ./app --name demo --spa       # unknown paths answer index.html
space pages ls                                    # every page and its address
space pages show team-wiki                        # address, kind, comments, where a change request goes
space pages versions team-wiki                    # versions, and which conversation published each
space pages rollback team-wiki 3
space pages export team-wiki                      # the current files into data/pages/work/team-wiki
space pages rm team-wiki --yes                    # ask the user first: the address stops working
```

Rules:

1. What is at the root decides the kind of page (below): `index.html` for an ordinary page, or one
   kind's JSON file. A lone HTML file becomes the index by itself; a folder or zip with one top
   folder inside is unwrapped. `publish` prints warnings for things that published but will not
   show as meant: fix them and publish again. Hidden files (names starting with `.`, but for
   `.well-known`) and secrets are left out of a folder or zip and named in a warning; a file the page
   needs must have a name without the dot.
2. Publishing with an existing `--name` replaces what that address shows (the old version stays in
   the history). Confirm with the user before overwriting a page you did not create in this task.
3. Publish from the conversation that wrote the page and keep the source where it is: `publish`
   records this conversation and the source path, and when the user later selects parts of the page
   in W-Pages and asks for a change, the request comes back here. Then edit that source and publish
   it again with the same `--name`.
4. Prefer relative links inside a page (`style.css`, not `/style.css`); pages are served under
   `/p/<name>/`.
5. Pages are on this machine only (127.0.0.1) unless the owner gives the pages listener a router
   hostname. Answer with the printed address; do not build it from the name.
6. No source at hand (another conversation published it, or it is gone): `space pages export NAME`
   puts the current version's files in a folder to edit and publish again.

## Choose the kind of page

Pick by what the work is for, then read that kind's file in `kinds/` (next to this file) before
writing: it has the format, a complete example and the checks. Each file starts with `Use when:`
and `Words:` lines.

| The work is | Kind | Root file | Read |
|---|---|---|---|
| anything else: a report, an app, a landing page, a single screen | page | `index.html` | this file |
| several UI screens, states or variants side by side | design | `canvas.json` | `kinds/design.md` |
| a presentation, one slide at a time | slides | `deck.json` | `kinds/slides.md` |
| long writing to read and review, in tabs | docs | `doc.json` | `kinds/docs.md` |
| a table with formulas, sorting, download | sheets | `sheet.json` | `kinds/sheets.md` |
| charts and numbers from CSV/JSON data, with filters | data | `dash.json` | `kinds/data.md` |
| notes, shapes and arrows laid out in space | whiteboard | `board.json` | `kinds/whiteboard.md` |
| a brand's tokens, components and assets | design-system | `design-system.json` | `kinds/design-system.md` |
| a short animated film of scenes | motion | `film.json` | `kinds/motion.md` |

When in doubt between a kind and a plain page, use the kind: people comment on its parts (a
slide, a cell, a note, a moment) and you are told exactly which. A kind's file is checked at
publish; an error names the problem with a code. Paths under `_k/` belong to the kind's own views
(a slide alone, a derived file), so a page cannot publish a folder named `_k`.
