# Design-system pages: a brand's tokens, components and assets as a brand book

Use when: a brand or product's visual language to keep and reuse: colours, type, spacing, radii, shadows, motion, components and logos, documented as one source other pages take their look from.
Words: design system, brand book, brand guidelines, style guide, design tokens, UI kit, component library, colour palette, typography scale; 设计系统, 设计规范, 品牌手册, 品牌规范, 视觉规范, 设计令牌, 组件库, 色板, 字体规范.

Publish a **design-system page** when the work is a brand's visual language rather than one
screen: its tokens (colour palettes and semantic roles with dark values, font families and type
styles, spacing, radii, shadows, motion, breakpoints), its components shown live, its assets
and its voice. The folder has `design-system.json` at the root (no index.html needed). W-Pages
shows it as a brand book: swatches with a WCAG contrast check of the text-on-ground pairs, type
specimens in the real fonts (Latin and Chinese), spacing and shape samples, motion demos, each
component's preview live in a frame with a light/dark switch and preview widths, the assets
with downloads, and a print button for a PDF. A single screen or a mock-up of a UI is a `design`
page, not a design system.

```
tidewell/
  design-system.json
  guide.md                    voice, principles, how to use the tokens (Markdown)
  fonts/brand.woff2           optional font files
  components/button.html      one HTML preview per component
  components/button.md        optional usage notes (Markdown)
  assets/logo.svg
```

```json
{
  "name": "Tidewell",
  "description": "A quiet notes app for small teams.",
  "version": "2.1",
  "colors": {
    "palettes": {
      "Tide": { "tide-50": "#EEF6F5", "tide-300": "#74B9B1", "tide-600": "#14655D" },
      "Sand": { "sand-50": "#FAF8F4", "sand-600": "#5E5547", "sand-900": "#171512" }
    },
    "roles": {
      "background": { "value": "{sand-50}", "dark": "#0F1615", "usage": "The page." },
      "surface": { "value": "#FFFFFF", "dark": "#172120" },
      "text": { "value": "{sand-900}", "dark": "#EDEAE3", "usage": "Body copy on background and surface." },
      "text-muted": { "value": "{sand-600}", "dark": "#A8B3AF" },
      "border": { "value": "#E6DFD2", "dark": "#33433F" },
      "accent": { "value": "{tide-600}", "dark": "{tide-300}", "usage": "Primary buttons, links, focus." },
      "on-accent": { "value": "#FFFFFF", "dark": "#0F1615" }
    }
  },
  "typography": {
    "families": {
      "sans": { "stack": "\"Brand Sans\", \"PingFang SC\", system-ui, sans-serif", "files": [{ "src": "fonts/brand.woff2", "weight": "100 900" }] },
      "mono": "ui-monospace, Menlo, monospace"
    },
    "styles": {
      "title": { "family": "sans", "size": 28, "lineHeight": 1.2, "weight": 600, "tracking": -0.01 },
      "body": { "family": "sans", "size": 16, "lineHeight": 1.55, "weight": 400, "usage": "Everything read at length." }
    }
  },
  "spacing": { "1": 4, "2": 8, "3": 12, "4": 16, "5": 24, "6": 32 },
  "radii": { "md": 10, "lg": { "value": 16, "usage": "Cards." } },
  "shadows": { "sm": { "value": "0 1px 2px rgb(0 0 0 / 0.06)", "dark": "0 1px 2px rgb(0 0 0 / 0.5)" } },
  "motion": { "durations": { "quick": 160 }, "easings": { "standard": "cubic-bezier(0.2, 0, 0, 1)" } },
  "breakpoints": { "phone": 390, "tablet": 768, "desktop": 1280 },
  "components": [
    { "id": "button", "title": "Button", "description": "Primary, secondary and quiet.", "file": "components/button.html", "notes": "components/button.md" }
  ],
  "assets": [{ "file": "assets/logo.svg", "title": "Logo", "group": "Logos", "note": "On light grounds." }],
  "guide": "guide.md"
}
```

```html
<!-- components/button.html: tokens.css is linked for it when shown; style with the properties. -->
<!doctype html>
<html><head><meta charset="utf-8"><title>Button</title>
<style>
  body { padding: var(--space-6); }
  .btn { height: 40px; padding: 0 var(--space-4); border: 0; border-radius: var(--radius-md); font: 500 15px/1 var(--font-sans); }
  .primary { background: var(--color-accent); color: var(--color-on-accent); }
</style></head>
<body><button class="btn primary">New note</button></body></html>
```

Tokens:

- Only `name` is required. A token is a value (a string, or a number in the group's unit: px for
  spacing, radii, sizes and breakpoints, ms for durations, em for tracking) or
  `{ "value", "dark"?, "usage"? }`. Write a `usage` on what is not obvious: it is shown and told to
  agents.
- Names: letters, digits and `-`, unique within the system. Each token has a path (`color.accent`,
  `font.sans`, `type.body`, `space.4`, `radius.md`, `shadow.sm`, `duration.quick`, `ease.standard`,
  `breakpoint.tablet`) and a CSS property (`--color-accent`, `--font-sans`, `--text-body` with
  `--text-body-size`, `-line-height`, `-weight`, `-tracking`, `--space-4`, `--radius-md`,
  `--shadow-sm`, `--duration-quick`, `--ease-standard`, `--breakpoint-tablet`). Keep names stable:
  comments are pinned to them and other pages use the properties.
- Colours: hex, `rgb()` or `hsl()` (the contrast check reads these; other notations show "n/a").
  A colour may name another as `"{tide-600}"`, in both `value` and `dark`. Roles are the semantic
  names; call them `background`, `surface…`, `text…`, `border`, `accent`, `on-<role>` so the
  contrast check finds the pairs (every `text*` on every `background*`/`surface*`, every `on-x` on
  `x`), or list them: `"contrast": [["text", "surface"], ...]`. Make each pair at least 4.5:1 in
  both modes.
- `typography.families`: a CSS font stack, with Chinese fallbacks; `files` are woff2/woff/ttf/otf
  in the folder (`weight` "400" or a range "100 900", `style` "italic"); the first name of the
  stack is the face's name unless `family` says otherwise. `styles` name a family.
- No `;`, braces, `url()` or comments in values.

Components, assets, guide:

- Each component: `id` (stable, comments are pinned to it), `title`, `description`, `file` (a
  complete HTML document), optional `notes` (Markdown) and `height` (px; by default the frame
  takes the preview's own height). Show the variants and states side by side in one file and
  make it work at the breakpoint widths (the viewer switches between them). The preview gets
  `tokens.css`, the system's ground, text colour and body type, and its mode
  (`data-theme="light"|"dark"` on `<html>`) put in before its own styles; links inside it are
  relative to its own folder. Use only `var(--...)` for values the system defines.
- `assets`: files of the folder (SVG, PNG, PDF, ...) with `title`, `group` (Logos, Icons,
  Illustrations) and a `note` on use. A logo for dark grounds says "reversed" in its title or file.
- `guide`: a Markdown file shown first: voice, principles and imperative rules that name tokens
  ("Body copy in `body` on `surface`").

Use a published system from any other page on this W-Pages (pages, designs, slides, dashboards):

```html
<link rel="stylesheet" href="/p/tidewell/_k/tokens.css">
<style>
  body { background: var(--color-background); color: var(--color-text); font: var(--text-body); }
</style>
```

`/p/<name>/_k/tokens.css` has every property, light on `:root` and dark under
`prefers-color-scheme` (set `data-theme="light"` or `"dark"` on `<html>` to fix one) plus the
`@font-face` rules; `/p/<name>/_k/tokens.json` has every token flat and resolved
(`{ "tokens": { "color.accent": { "value", "dark", "var" } } }`). The book's "Use it" section
shows the full address. Do not write tokens.css or tokens.json yourself: W-Pages derives them.

Publish the folder like any page: `bun "$CLI" publish ./tidewell --name tidewell`. Errors name the
problem (`design_system_bad_token`, `design_system_bad_ref`, `design_system_file_missing`,
`design_system_duplicate`, `design_system_invalid`) with the path in the JSON. A complete example
is in the W-Pages repository under `examples/design-system/`.
