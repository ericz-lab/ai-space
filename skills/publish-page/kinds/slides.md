# Slide decks: slides to present, one HTML file each

Use when: a presentation to show to people one slide at a time (a talk, a pitch, a review, a lecture, a training), with speaker notes and present mode.
Words: slides, slide deck, deck, presentation, pitch deck, keynote, talk, PPT; 幻灯片, 演示文稿, 做个 PPT, 汇报材料, 路演, 讲稿, 课件.

When the work is meant to be presented in order, publish a **slide deck** instead of one long
page. Its folder has `deck.json` at the root (no index.html needed) and one complete HTML file per
slide, each designed for a fixed 1920×1080 canvas (or 1440×1080 at 4:3). W-Pages shows the current
slide scaled to fit, a filmstrip, an overview of all slides, the speaker notes, a full-screen
present mode (arrow keys, click, swipe), a link per slide (`#slide-<id>`) and printing to PDF one
slide per page. A report or document meant to be read stays an ordinary page.

```
q3-review/
  deck.json
  deck.css
  slides/cover.html
  slides/revenue.html
  slides/next.html
```

```json
{
  "title": "Q3 review",
  "slides": [
    { "id": "cover", "title": "Q3 review", "notes": "Welcome. Three numbers, then the plan." },
    { "id": "revenue", "title": "Revenue grew 18%", "section": "Numbers" },
    { "id": "next", "title": "What we do next", "section": "Plan", "notes": "Ask for the two hires here." }
  ]
}
```

`slides/revenue.html`:

```html
<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Revenue grew 18%</title>
<link rel="stylesheet" href="../deck.css"></head>
<body class="slide">
  <p class="eyebrow">Numbers</p>
  <h2>Revenue grew 18%</h2>
  <div class="row">
    <div class="card" data-step="1"><b>$4.2M</b><p>Q3 revenue</p></div>
    <div class="card" data-step="2"><b>+18%</b><p>on Q2</p></div>
  </div>
</body></html>
```

`deck.css` (shared by every slide):

```css
* { box-sizing: border-box; }
html, body { margin: 0; width: 1920px; height: 1080px; overflow: hidden; }
.slide { width: 1920px; height: 1080px; padding: 128px; display: flex; flex-direction: column; }
```

- `slides` is the only required list, in presenting order. Each slide needs an `id` (letters,
  digits, `-`, `_`, up to 64; stable: comments are pinned to it). `file` defaults to
  `slides/<id>.html`; `title` (defaults to the id) names the slide in the filmstrip, the overview
  and to whoever comments; `notes` is plain text for the speaker (line breaks kept); `section` on
  the first slide of a run groups it and the slides after it in the overview. A bare string
  (`"cover"`) is a slide with every default.
- `size`: `"16:9"` (default, 1920×1080) or `"4:3"` (1440×1080), only when asked for 4:3.
- Each slide file is a complete, self-contained HTML document styled for exactly that size: the
  `<body>` itself is the slide (no full-size wrapper inside it, so a click on its empty area
  comments on the whole slide), nothing scrolls, `100vw`×`100vh` is the slide. Set the slide's
  background on `body`. Put the palette, type scale and
  repeated layouts in one CSS file the slides link relatively (`../deck.css`). Scripts, SVG,
  pictures and fonts in the folder work; link them relatively.
- Builds: give elements `data-step="1"`, `"2"`, ... and they appear one click (or →) at a time,
  lowest first, when the deck is presented from its address. Everywhere else (thumbnails, print,
  the app's viewer) every step shows, so design the slide to look right with all of them.
- Design like a presenter, not a web page: one idea per slide, 128 px margins, nothing under 24 px
  (body 28–36 px, headings 64–96 px), a few big numbers, tables or diagrams rather than paragraphs,
  a background chosen on purpose (dark for the cover and the close, light for content, one accent
  slide for the line people should remember). Write the slide titles first; read alone, they should
  tell the story. Put what the speaker says in `notes`, not on the slide. Never invent figures or
  quotes: leave a bracketed placeholder (`[$__M]`) and say so.
- Publish the folder like any page: `space pages publish ./q3-review --name q3-review`. Errors name
  the problem (`slides_file_missing`, `slides_duplicate_id`, `slides_bad_size`, `slides_invalid`).
  Tell the person the address; `<address>#slide-<id>` opens one slide, `<address>_k/slide/<id>`
  shows a slide alone.
- To change one slide, edit its file (and deck.json only to add, remove, reorder or retitle slides
  or change notes) and publish the folder again under the same name. A comment names the slide by
  title, id and file.
