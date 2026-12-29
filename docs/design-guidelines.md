# ai-space Design Guidelines

*Reviewed draft · v0.2 · 2026-10-09*

ai-space is a personal workspace for apps, agents, and everyday work. Its interface should feel open, calm, and precise. Users should recognize their tools at a glance, see what needs attention, and move easily between launching an app and working with an agent.

This document sets the visual and interaction rules for the panel (`src/web/`). Each rule is marked:

- **Implemented**: the panel does this today. The source is named, and [Panel design](panel.md#appearance) describes the mechanism.
- **Proposed**: an accepted direction that has not been built yet. A proposed rule becomes implemented only in the change that builds it, and that change updates this document.

App pages (an app's own UI, on its own origin) are not the panel; they keep the three page rules of [app-spec.md](app-spec.md#app-pages): full-bleed with no outer frame, Chinese and English with a visible switch, and a system / light / dark theme button.

Nothing in this document starts a redesign on its own. The screens layout (home screen, library, more screens; [Panel design](panel.md#screens)) is implemented; section 11 records how it meets these rules and what is still open.

## 1. Principles

**Clarity comes first.** Text, controls, and status stay readable in every preset, in both modes, over every part of the background.

**Transparency shows depth, not fog.** A translucent surface sits over a quiet background, never over another translucent surface. Two layers of blur look cloudy and cost performance.

**Identity comes from composition.** A recognizable background shape, one palette, and restrained highlights make ai-space recognizable. Decoration does not.

**Emphasis follows importance.** Primary actions, focus, and state changes get emphasis. The background stays quiet.

**Personalization keeps coherence.** Presets and adjustments may change color, radius, blur, and glow. Typography, spacing, interaction patterns, and the meaning of status colors stay the same in every preset.

## 2. Review decisions

These decisions were made while reviewing the v0.1 draft. They are binding for the changes that implement this document.

| # | Decision | Reason |
| --- | --- | --- |
| D1 | The orbital-arc identity ships as a new built-in preset, **Space**. Aurora remains the default until Space passes the checklist in section 12 on real screens. Making Space the default is a separate decision. **Superseded 2026-12-08:** by the owner's decision the default is **Window Light** (section 13); Aurora stays a preset and the base the presets list their differences from. Only a browser that stored nothing changes; a saved choice, Aurora included, is kept. | Operators who already saved Aurora (or never chose) must not see their panel change without warning. |
| D2 | Space uses the existing token set (`COLOR_VARS` in `src/web/theme.ts`). It adds no new color tokens. The arc is drawn from the three glow tokens. | Import, export, overrides, and the boot script all work on that token set. A new token would change the export format version. |
| D3 | Atmospheric colors (`glowA`–`glowC`, `background`) and functional colors (`accent`, `link`, `focus`, status) stay separate. No functional color may depend on the glow to pass contrast. | The glow moves with the viewport and can be switched off; readability must not change when it does. |
| D4 | The three surface roles of v0.1 map onto existing tokens: background field = `background` + glow; glass = `surface` / `surfaceStrong`; reading surface = `panel`. | The panel already distinguishes these; only their values change per preset. |
| D5 | Contrast is measured against the composited color: the surface blended over the brightest glow it can sit on, not over `background` alone. Section 9 gives the method. | v0.1 asked for this; measuring the current presets this way found the failures listed in section 9.3. |
| D6 | Status colors used as **text** must reach 4.5:1. A status color used only as a dot next to a text label must reach 3:1. | `--warning` is used as text in `.widget-asof.outdated` and reaches only about 2:1 in light Aurora. |
| D7 | Fixing the Aurora contrast failures (section 9.3) is a separate, small change and does not wait for Space. | They affect every operator today. |
| D8 | The default background stays static. There is no ambient animation in any built-in preset. | Battery use, scrolling performance, and focus on content matter more. |

## 3. Visual identity

**Proposed (Space preset).** The signature is a **luminous orbital arc in an open field**: a broad, asymmetric arc near one edge of the viewport, with a defined bright edge and a soft halo, and a quiet center where the content sits.

- Draw it from the glow tokens: `glowA` (ice blue) for the bright edge, `glowB` (cyan) for the halo, `glowC` (violet) only as a small secondary accent at one end of the arc.
- Center the arc's circle outside the viewport at the upper right, so only a segment shows: center at about (110%, −20%) with a radius of about 85vmax on desktop. Below 640 px, move the center to about (120%, −8%) and reduce the halo so the arc shows only in the top quarter of the screen.
- The arc does not cross the launcher's first row of tiles at 100% zoom on a 1280×800 viewport.
- One arc per viewport. Panels, modals, and screens (section 11) do not add their own.
- The `glow` switch hides the arc together with the blobs. With glow off, Space is a clean field.
- Build it with CSS gradients on the fixed `.aurora` layer (a `radial-gradient` ring and a softer second ring for the halo). Use no images and no `filter: blur()` on the arc layer. The current Aurora blobs use `filter: blur(70px)` on three viewport-sized elements; Space does not need that layer.

**Implemented (Aurora).** Three blurred blobs (`.aurora i` in `src/web/styles.css`), colored by `--blob-a/b/c`, opacity `--glow-opacity` (0.55 or 0).

**Implemented (Orbit, Northern Lights, Paper Cut, Prism, Window Light, Contour, Ribbons).** These presets are deliberately expressive: a full-viewport drawing (a preset's `backdrop`, [panel.md](panel.md#appearance)) carries weight through the upper and middle of the page, not only its edges. They trade the quiet content area of section 1 for a memorable field, so headings on the field get a halo, tile names are white with a soft dark shadow like a phone's home screen (on the dark versions; the light versions are too pale for white, so names there keep the text color without a shadow), the ground-color veil sits over the middle where tiles and cards are, and everything else sits on glass or a reading surface. The `glow` switch removes the drawing. The contrast method of section 9.2 does not cover a drawing; these seven are checked by eye on the screens of section 12.

The three added on 2026-12-08 bring their own palette as well as a drawing, each light and dark, and paint the ground as a top-to-bottom gradient from `background`:

- **Window Light** (窗光, `window`), the default from 2026-12-08 to 2026-12-24: sunlight through a three-by-three window falling across the upper right of a warm paper wall, a fainter window lower left and the soft shadow of a few leaves; warm paper `#ece6d9` with ink `#1c1a17` and a cobalt accent `#3560d8`, or at night a blue-grey `#141822` with pale cobalt `#8fb0ff` light. Scaled as a cover.
- **Contour** (等高线, `contour`): the one-pixel contour lines of two hills, one at the top right and one at the bottom left, every fifth line stronger; sage `#e9ece3` with a pine accent `#1f7a5a`, or `#111815` with `#6fd3a8` lines and accent. Each hill is scaled as a cover and pinned to its own corner, so both corners keep a hill on any aspect ratio.
- **Ribbons** (色带, `ribbons`): four wide bands (peach, rose, lilac, sand) sweeping up across the lower half under a fine paper grain; cream `#f6efe9` with a raspberry accent `#ba3567`, or `#1a1320` with the bands deepened and `#ff8fb1`. Scaled as a cover; the grain stays at device scale.

## 4. Color

### 4.1 Token roles

These roles are implemented. The values below are for the proposed Space preset; Aurora's values are in `DEFAULT_THEME` (the base every preset falls back to), the default Window Light's in its entry of `PRESETS`.

| Token (CSS variable) | Role | Space light | Space dark |
| --- | --- | --- | --- |
| `background` (`--bg`) | Base field | `#f3f7fc` | `#0c1322` |
| `glowA` (`--blob-a`) | Arc edge, ice blue | `#b9e4ff` | `#0f3a5e` |
| `glowB` (`--blob-b`) | Arc halo, cyan | `#a5f0f7` | `#0c4a54` |
| `glowC` (`--blob-c`) | Secondary violet | `#ddd3fd` | `#2a2463` |
| `text` (`--text`) | Primary text | `#0b1324` | `#edf3fb` |
| `muted` (`--muted`) | Secondary text | `rgba(11, 19, 36, 0.66)` | `rgba(226, 235, 248, 0.68)` |
| `accent` (`--accent`) | Primary action, selection | `#0a66c2` | `#5ab8ff` |
| `onAccent` (`--on-accent`) | Text on accent | `#ffffff` | `#04121f` |
| `link` (`--link`) | Links | `#0a5fb4` | `#7cc6ff` |
| `focus` (`--focus`) | Focus ring | `#0a66c2` | `#7cc6ff` |
| `success` (`--success`) | Done, healthy | `#1a7f37` | `#4ade80` |
| `warning` (`--warning`) | Late, stale, paused | `#9a5b00` | `#fbbf24` |
| `danger` (`--danger`) | Failed, down, destructive | `#c62828` | `#f87171` |
| `selection` (`--selection`) | Text selection | `rgba(10, 102, 194, 0.22)` | `rgba(90, 184, 255, 0.3)` |

Tokens not listed (`code`, `terminal`, `terminalText`, `inverse`, `scrim`) keep the defaults.

### 4.2 Rules

- **Status colors carry meaning, never decoration.** Green, amber, and red appear only for state. Every status color comes with a word or a symbol (`.status` already pairs a dot with a label).
- **Mostly neutral, one accent.** A page is read in greys and ink of the theme's own hue; the accent is for what can be pressed. To check it, look at the page in greyscale: what matters must still stand out.
- **The shell's own things are line drawings in the text's color** (implemented, `EntryIcon`): dashboards, tools and the built-in agents differ by shape, never by hue, and an icon pack does not change a tool's. Only an app brings a picture, and in the rail that picture is grey until it is the page shown. The rail's only colors are amber for what waits for the person and red for a failure not looked at yet; something new is a bold name and a dot of ink. All and a dashboard show apps in their own colors.
- **One accent per screen region.** The accent marks the primary action, the current selection, and edit-mode handles. It does not color headings or icons.
- **Accent adjustments carry their companions.** When an operator sets only `accent`, `link` and `focus` follow it and `onAccent` becomes black or white by luminance (implemented in `layer()` in `theme.ts`). Do not let a preset break this by setting `link` alone to a color that clashes with its accent.
- **Third-party colors stay inside app content.** App icons, neutral palettes, radii, embedded widgets, and the chat widget's `--sc-*` tokens keep their own colors. The panel's accent reaches an app only when the app opts in via `{accent}` (`?accent=<light>.<dark>`, [ui-kit.md](ui-kit.md#accent)) (implemented).

## 5. Surfaces and materials

### 5.1 Roles

| Role | Tokens | Used by (implemented) | Space light | Space dark |
| --- | --- | --- | --- | --- |
| Field | `background` + glow | page | see 4.1 | see 4.1 |
| Glass | `surface` | tiles, widgets, empty state, inputs, chips | `rgba(255, 255, 255, 0.62)` | `rgba(255, 255, 255, 0.07)` |
| Strong glass | `surfaceStrong` | hover pop-over, modals, list hover, usage cards | `rgba(255, 255, 255, 0.86)` | `rgba(21, 31, 52, 0.9)` |
| Reading surface | `panel` | forms, events; under the sheet of every window (10.2, Windows) | `rgba(251, 253, 255, 0.96)` | `rgba(17, 26, 44, 0.97)` |
| Solid plate | `solid` | emoji tiles, built-in tiles | `#ffffff` | `#1a2439` |

### 5.2 Edges, shadow, blur

| Property | Rule | Space light | Space dark |
| --- | --- | --- | --- |
| Border | 1 px, `border` (`--glass-border`); lighter than the fill in light mode, a faint tint in dark mode | `rgba(255, 255, 255, 0.72)` | `rgba(186, 222, 255, 0.16)` |
| Divider | 1 px `hairline` inside a surface | `rgba(11, 19, 36, 0.09)` | `rgba(255, 255, 255, 0.1)` |
| Shadow | `0 8px 32px var(--shadow-color)` (derived, implemented) | `rgba(16, 52, 96, 0.09)` | `rgba(0, 0, 0, 0.4)` |
| Blur | `blur(var(--blur)) saturate(180%)` on glass and strong glass only | 16 px | 16 px |
| Glow opacity | `--glow-opacity` | 0.55 | 0.55 |

**Proposed: upper-edge highlight.** Glass in Space gets `inset 0 1px 0 rgba(255, 255, 255, 0.5)` (light) or `rgba(255, 255, 255, 0.08)` (dark), added to the box shadow. It is derived from the mode, not a new token.

### 5.3 Rules

- **No glass on glass.** A `backdrop-filter` surface never sits inside another one. Inside glass, use a flat fill (`surfaceStrong` for hover, `hairline` for dividers). The tile pop-over is a sibling layer, not nested glass.
- **Reading surfaces are nearly opaque.** `panel` alpha stays at or above 0.94 in every preset. Chat, settings, and forms are read for minutes, not glanced at. The windows are the exception, all of them with the same material (`.win`, 10.2 Windows): a sheet of `panel` at 80% in light mode, and in dark mode pulled 60% toward near-black at 74%, over a 28 px blur, so the page shows through as color while text keeps its contrast; it falls back to the opaque `panel` without backdrop effects or under `prefers-reduced-transparency`. Orders keeps its own palette and opaque column fills inside that sheet. A dialog over a window is a flat opaque card with no blur.
- **Text and icons are always fully opaque.** Only fills are translucent. The one exception is `muted`, whose alpha is part of its color and is covered by the contrast check.
- **The operator's opacity slider applies to `surface` only** (implemented: `surfaceAlpha`). It never changes `panel`, so reading surfaces stay readable at any slider value.
- **Proposed: fallback without backdrop effects.** Under `@supports not (backdrop-filter: blur(1px))` and under `prefers-reduced-transparency: reduce`, glass uses `surfaceStrong` and the blur is dropped. Today there is no fallback; without `backdrop-filter`, glass shows the field through a pale fill.

## 6. Layout, spacing, radius

### 6.1 Spacing

Use the scale **4, 8, 12, 16, 20, 24, 32, 48, 56 px**. 20 and 56 are already in use (widget gap, section gap) and are kept rather than migrated.

| Context | Value (implemented) |
| --- | --- |
| Page padding | `clamp(40px, 8vh, 80px)` top, `clamp(24px, 5vw, 64px)` sides; phone: 28 px top, 20 px sides |
| Section gap | 56 px; phone 40 px |
| Launcher grid | 96 px columns, gap 28 px rows × 20 px columns; phone `minmax(76px, 1fr)`, 22 × 10 px |
| Widget area | stepless rows of cards, gap 20 px; a card `w × (W + 20) − 20` px wide, 200 px to the area, 140–900 px tall; one column below 700 px ([panel.md#arranging-hiding-and-uninstalling-apps](panel.md#arranging-hiding-and-uninstalling-apps)). The library's previews keep the `minmax(min(320px, 100%), 1fr)` grid |
| Window head | 52 px tall, `0 12px 0 20px` |
| Settings rows | 8 px × 10 px |
| Modal | 24 px |

Content width stays at most 1080 px (`.shell`). *(Proposed:)* reading text in a wide panel stays at most about 72 characters per line.

### 6.2 Radius

One token, `radius`, with two derived steps (implemented):

| Step | Formula | Space (16) | Aurora (18) | Used by |
| --- | --- | --- | --- | --- |
| `--radius` | token | 16 px | 18 px | panels, widgets, modals |
| `--radius-md` | × 8/9 | 14.2 px | 16 px | tile icons, empty state |
| `--radius-sm` | × 7/9 | 12.4 px | 14 px | pop-over |
| `--radius-xs` | min(10 px, × 5/9) | 8.9 px | 10 px | fields, list rows, segmented controls, the search |
| pill | 999 px | — | — | buttons, chips, selects, badges |

`--radius-xs` (implemented) replaces the fixed 8, 9 and 10 px corners of fields and rows, so the Simple preset (radius 10) gets matching small corners. A segment inside a segmented control is 3 px tighter than its track. Menus keep 12 px.

## 7. Typography and language

**Implemented:** `500 16px/1.5 -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", system-ui, sans-serif` (the system font of the device; no font file is shipped or named); monospace `ui-monospace, "SF Mono", Menlo, monospace` for code, terminal output, and identifiers.

Buttons, inputs, selects and text areas inherit the page font (the browser default would be Arial). `ui-policy.json` at the repository root states these fonts and the sizes in the table below for lintapple; glyph icons (edge arrows, attach, send, mic) and switches are exempt from its size rule.

| Level | Size / weight | Used by |
| --- | --- | --- |
| Hero value | 40 px / 650, −0.02 em | widget hero number |
| Section title | 22 px / 700, −0.02 em | Apps, Agents, Widgets |
| Window or dialog title | 15 px / 650 | window heads, dialogs |
| Body | 13–14 px / 400–500 | lists, forms, chat |
| Tile name | 13 px / 500, up to two lines | launcher |
| Secondary | 12 px / 400, `muted` | captions, meta |
| Small label | 11 px / 600, uppercase, +0.04 em (Latin only) | setting groups |

Rules:

- **Hierarchy comes from size and weight first,** then `muted`. Never from the accent.
- **11 px is the floor.** Nothing user-facing is smaller. 10 px (current `.widget-peer`, `.task-tag`, usage chart labels) is raised to 11 px when touched.
- **Uppercase and letter spacing apply to Latin text only.** Chinese labels are not tracked. (Proposed: scope the uppercase style with `:lang(en)`.)
- **Chinese text needs room.** Chinese labels often take fewer characters but more height: keep line height at or above 1.4 and avoid `line-clamp: 1` on labels that may be Chinese.
- **Do not truncate actions or status.** Ellipses are allowed for names and titles (with the full text in `title`), never for button labels, error messages, or state words.
- **Numbers use tabular figures** wherever they update or align (implemented in usage, tasks, sizes).
- **Copy is direct.** An action label names its result ("Save theme", "Run task", "Open app"). Every user-visible string goes through `t()` with both dictionaries (docs/i18n.md).

## 8. Icons and app identity

- **App icons keep their artwork.** The panel standardizes only the plate: 64 px, `--radius-md`, centered, 8 px above a two-line name (implemented). Icon packs (panel.md#icon-packs) follow the same plate.
- **Emoji icons sit on the solid plate** (`.tile-icon.solid`, implemented). Image icons cover their plate.
- **No glass or border under image icons** (implemented, `.tile-icon:has(> img)`). An image icon covers the tile completely, so the glass border would only ring the artwork in white, and the backdrop filter would cost a compositing layer per tile without being seen. A broken image falls back to an emoji and gets the plate back.
- **Built-in controls use one icon family** with the same stroke weight (1.75 px at 24 px) and optical size. The built-in tiles (App Store, Orders, Inbox, Shortcuts, Terminal, Desktop, Settings) keep their opaque plates.
- **Badges** sit at the top right of the icon (`-6px, -6px`), 20 px high, `danger` fill for unread or failed, with a number. The agent's app sits at the bottom right (implemented). No other positions.
- **An agent's state is a ring around its avatar** (implemented, `.tile.agent.working` / `.waiting` in `styles.css`; [panel.md](panel.md#agent-state)), on the screens' tiles only, 7 px outside the plate as a pseudo-element of the icon, so it takes no layout, moves with the hover lift and the jiggle, and sits under the app badge. **Working:** a 3 px arc fading in from a transparent tail, orbiting once every 1.8 s. **Waiting for the person:** a still 2 px dashed ring; it wins over working. Nothing else marks the state: no caption, no dot, the artwork and the plate unchanged. The two differ in shape and motion, not only in color, and the state is in the tile's accessible name. Colors derive from tokens, no new token (D2): the arc is `accent` mixed with `text` (75% accent in light, 55% in dark), the ring `warning` mixed with `text` (50% in light, 70% in dark), so they follow every preset and an operator's accent; both reach 3:1 against the page's ground in every built-in preset and mode, measured as in 9.2 (`theme.test.ts`; Aurora light 4.9 and 5.0, Aurora dark 5.9 and 7.3). The 3 px focus ring stays inside the state ring with a 1 px gap, and both read.

## 9. Accessibility

### 9.1 Targets

| Check | Target |
| --- | --- |
| Normal text (< 18.66 px bold / < 24 px) | ≥ 4.5:1 |
| Large text, hero values | ≥ 3:1 |
| Status dot next to a label, focus ring, input boundary | ≥ 3:1 against the adjacent surface |
| Decorative borders and the arc | no requirement |
| Touch targets | ≥ 24 × 24 px; ≥ 44 × 44 px for primary controls on phones |
| Zoom | usable at 200%; no horizontal page scroll at 320 px CSS width |

### 9.2 Measuring over translucent surfaces

Composite before measuring:

1. The **ground** is `background` with the brightest glow color laid over it at `--glow-opacity` (worst case: the glow at full strength right under the surface).
2. The **surface** is the token (`surface`, `surfaceStrong`, `panel`) alpha-blended over that ground.
3. Measure the text color (also alpha-blended if it is translucent, like `muted`) against the surface.

Check every preset × mode × each of the three glows. The functions in `theme.ts` (`parseColor`, `luminance`) are enough; a test can do this for every built-in preset (proposed: `theme.test.ts` asserts the targets above for `text`, `muted`, `link`, `accent`/`onAccent`, and the status colors).

### 9.3 Current results

Measured this way on 2026-10-09 (lowest value over the three glows):

| Pair | Aurora light | Aurora dark | Space light | Space dark |
| --- | --- | --- | --- | --- |
| `text` on glass | 16.9 | 9.1 | 17.0 | 10.1 |
| `muted` on glass | **4.07** | **4.37** | 5.77 | 5.28 |
| `muted` on panel | **4.15** | 5.45 | 5.92 | 7.19 |
| `link` on panel | **4.40** | **3.06** | 6.16 | 9.34 |
| `accent` on glass | **3.79** | **2.37** | 5.22 | 5.21 |
| `onAccent` on `accent` | **4.23** | **4.23** | 5.69 | 8.76 |
| `warning` as text on glass | **1.97** | 4.57 | 4.98 | 6.74 |
| `success` as text on glass | **1.99** | 4.53 | 4.67 | 6.45 |
| `danger` on panel | **3.70** | 3.63 | 5.46 | 6.23 |

Bold values miss the 4.5:1 text target. Per D7, the Aurora fixes are a separate change: darken light `muted` to about 0.62 alpha, use text-safe `warning`/`success`/`danger` values for text (keep the bright ones for dots), and lighten the dark `link` and `accent`. Done since the table was measured: light `muted` is 0.62 alpha (5.2 on a library card, `#fbfbfd` as rendered, up from 4.14), and `success` as text goes through `--success-text` (the token mixed half with `text`: 6.2 on the same card, up from 2.14; the library's "on screen" line and its Added button). Since 2026-10-21 `muted` reaches 4.5:1 in every preset and mode, measured this way over every surface token: dark `muted` is 0.66 alpha (from 0.62; Aurora 4.74, Papercut 4.62 at worst), Warm light 0.66 (from 0.58; 4.67) and Warm dark 0.64 (from 0.60; 4.86). `theme.test.ts` checks this for every preset. The other rows of the table have not been measured again. `warning`, `danger`, `link` and `accent` are still open. Simple and Warm inherit some of these values and must be rechecked after that change.

### 9.4 Keyboard, focus, motion

- **One focus ring, always visible** (implemented): `outline: 2px solid var(--focus)` with a 2 px offset, on `:focus-visible`, from one base rule at zero specificity (`:where(:focus-visible)` in `styles.css`), so a control only moves the offset. Rows in a list, menu options, segmented tabs and the composer use a −2 px offset (inside their box). A text field shows the ring on `:focus` (a click too). A box that holds its own field (the command box, the search, the composer) draws the ring on itself with `:focus-within`; in the shell the search of All, which has the focus from the start, draws it 1 px thin in `text` at 50%, and the message box draws none: its caret says it. Tiles and the screen edges keep their 3 px ring. A selected state never draws the ring. `outline: none` without a ring in its place is not allowed: `src/web/styles.test.ts` fails on it, with a short allowlist that names each replacement (or why a surface never takes the focus by Tab).
- **Every pointer path has a keyboard path:** hover pop-overs have a focus equivalent; edit mode (jiggle, remove, resize) is reachable and operable with the keyboard, and resizing has arrow-key steps.
- **Never color alone:** state words or symbols accompany every status color.
- **Reduced motion** (implemented): under `prefers-reduced-motion: reduce`, no jiggle, no panel rise, no pet, and an agent tile's working arc stands still; the busy dots (`pulse`, `tabPulse`), the voice button's `omni-pulse`, the spinners (`spin`) and the toast's and first-use hint's `rise` stand still, a static dot or ring in their place.

## 10. Interaction and motion

### 10.1 States

Every interactive element has these states. Values are relative to the element's resting style.

| State | Treatment |
| --- | --- |
| Hover | Fill one step stronger: `--fill-hover` (`text` 6%) over the resting fill, or a field's border to `text` 24%; tile lift `translateY(-3px) scale(1.05)` |
| Focus | The one focus ring (9.4); never removed without a replacement |
| Pressed | `scale(0.97)` for 100 ms, the fill to `--fill-press` (`text` 10%) |
| Selected / current | One of three patterns ("Controls" below): a row's `--fill-on` (`text` 10%) with weight 600; a segmented control's raised segment; a chip's ink fill. Never the accent, never the focus ring |
| Disabled | Opacity `--disabled` (0.5), `cursor: default`, no hover |
| Busy | The label stays, a 12 px spinner beside it (`.btn2.busy`), the control disabled until done |
| Error | A danger `Notice` (`--tone-negative`, 12 px) under the control with the reason; the user's input stays |

Every state is a token at `:root` (implemented): `--ctl-s: 28px`, `--ctl-m: 34px`, `--disabled: 0.5`, `--on-danger: #fff`, `--fill-hover`, `--fill-press`, `--fill-on`. A surface that sets its own `--text` (the Orders window) declares the three fills again.

### 10.2 Components

Implemented unless marked *(proposed)*.

**Controls** (implemented: CSS primitives in `src/web/styles.css`, behaviour in `src/web/Controls.tsx`, states in `src/web/States.tsx`). One small set, used the same way in every window.

- *Button* (`.btn2`). A glass pill, 34 px tall (`0 16px`, 13 px / 500), or 28 px with `.sm` (`0 12px`, 12 px). `.primary` is ink (`text` on `inverse`), the one primary look; `.ghost` is outlined; `.danger` is filled with `--danger` (`--on-danger` text). Hover, pressed, focus, disabled and busy as in 10.1. Dense rows (Settings' button rows and table cells, the gateway, Packages) take the small size from one rule. The accent is kept for the round send buttons (`.chat-send`, `.wa-send`: one flat accent circle), switches, menu checks and links. A widget card's `.wa-btn` and a block's `.wb-btn` keep their own fill and take the same sizes and states.
- *Link button* (`.linkbtn`). 12 px / 500 in `link`, underlined on hover: "Show earlier", "Open run", a Notice's Retry, a repository link.
- *Selection, three patterns.* (1) A row or nav item (Settings' sections, chat sessions and history, Orders' topics and nav, the command box's results, menu options): `--radius-xs`, hover `--fill-hover`, selected `--fill-on` and weight 600, marked with `aria-current="page"` (navigation) or `aria-selected` (an option). (2) A segmented control (`.seg`, `Segmented`): a track with the chosen segment raised, `role=tablist`, ← → Home End between the tabs, only the chosen tab in the tab order; for views and windows of time (Orders' views, the App Store's tabs, Add's modes, Usage's and Activity's windows and Activity's kinds, a widget's views, the Terminal's sessions, whose ✕ stays inside each tab). (3) A filter chip (`.chip`): a glass pill, ink when on, `aria-pressed`; for filters and toggles (the Inbox's filters, Orders' Open / Archived, the Library's kinds, the App Store's Select). Other selected marks: a head button that is on (`.chat-hbtn.on`, `.desk-tb.on`) and a lit Orders pill take `--fill-on`; a picked card (a question's option, a shortcut, an Orders card or recipient) has a 1.5 px `text` border and `--fill-on`; the phone's current chat tab a 2 px `text` ring.
- *Field* (`.field`). 34 px, `--radius-xs`, `0 12px`, 14 px (16 px on phones), glass fill, hairline border, the border stronger on hover, the ring on `:focus`; `.sm` is 28 px, `0 10px`, 13 px. A textarea grows from 72 px. `.field` on a wrapper (a label over its input) draws the control inside it. `.setselect` is the native select's pill and only that; the chat's and the Terminal's pickers are `.setselect` at 12 px. A widget card's `.wa-input` keeps its pill shape with the field's height and states.
- *Search* (`.search`, `SearchField`). A field with a magnifier at its left and a clear button while it has text; Escape clears it first and only an empty one lets the key go on (to close the window). The ring is on the box (`:focus-within`). Used by the Library, the App Store, Orders' topics and Shortcuts; the Home command box keeps its own shape. On the page (the Library) the box is a card over the field.
- *Composer* (`.composer`). One solid box for the chat's and Orders' message fields: radius 16, a 14 % `text` border, `shadow`, the field grows with its text (`field-sizing: content`) up to eight lines, the ring on the box. The send button is the accent circle; in the shell it is ink, as every primary button there.
- *Switch.* The Settings switch, 40 × 24 px in the accent, is the only one (`.switch`, or a checkbox in a settings row).
- *States* (`States.tsx`). `EmptyState`: centred in its pane, an optional 28 px line icon, a title, an optional hint and a small action; `small` for a column narrower than 280 px. Its words are for people, never an API path. `Loading`: one spinner (`Spinner`, 12, 16 or 30 px, one `@keyframes spin`) with an optional word; a list that already had data keeps it while it refreshes. `Notice`: one 12 px line, `muted`, `warning` (`--tone-warning`) or `danger` (`--tone-negative`, `role=alert`, with what failed and a Retry link where the window can read again). A failure to load is always a danger Notice, never a grey note; the older error classes (`.form-err`, `.setnote.err`, `.sc-error`, `.omni-error`, `.orders-err`, `.run-err`, `.wl-error`, `.widget-err`) share its rule.
- *Confirmations.* Something small or reversible (stop a run, remove a member, close a terminal session, delete a schedule or a screen, reset a layout) acts on the second click of a `ConfirmButton` (`Controls.tsx`): the first click arms it for 3 s and puts the question in its place in the danger tint; Escape or leaving it disarms. Anything that loses data asks with `ConfirmDialog`. Actions are always ordered [Cancel, action]; a destructive action is `.danger`.
- *Toast* (`Toast`). One ink pill at the bottom centre, `role=status`, or `alert` when it carries an action (Retry, Go to the screen); it stands above the first-use hint. The Remote Desktop's own chip stays.
- *Menus.* An Orders pill's menu and the Remote Desktop's menu share one card: radius 12, a 4 px inset, options as list rows (pattern 1), the chosen one with an accent check. A list that opens from a button (the chat's background jobs) closes on a click outside it and on Escape, which gives the focus back to the button.

**Launcher tile.** Rest: plate + name. Hover: lift; on desktop, tiles in the library (outside add mode) also show the pop-over after the pointer rests. Focus: ring on the plate. Edit mode: jiggle (static under reduced motion) and a 22 px remove badge (`danger`, top edge); built-in tiles move and unpin like app tiles. Stale (peer offline): 0.45 opacity, 60% grayscale, explained in the pop-over. Agent tiles on a screen: an orbiting arc while the agent works, a dashed amber ring while it waits for you (section 8).

**Widget card.** Neutral glass over a share of the ground color, with reduced backdrop saturation. No visible outer border, inset edge highlight or warning outline. Keep the original 16 × 18 px padding, text hierarchy and chart treatment. Stacked hero and row sections retain their spacing but have no border between them. The omnibox has no visible outer border; its expanded results retain their internal separator. The preset artwork keeps its central ground-color veil. Error: the source's message in `muted`, never a blank card. Edit mode retains its resize grip and focus outline. Controls inside a card (views, copy, checks, buttons, the input, page dots) use neutral fills, pills and round shapes: the chosen view is a `text` 10% fill, never the accent; only the send button takes the accent; a confirm's action is ink, or red when it destroys something. They keep the 11 px floor, hit 28 px with a mouse and 44 px on touch, show the `--focus` ring, and are inert in edit mode; errors read in `--danger`, the app's message in `--muted`, in one line at the bottom of the card.

**Chat panel.** A window of size `l` (below) that draws its own head to the shell's measures (52 px, 15 px / 650 title) with the shell's close button at its right end. A 236 px sidebar on the left: a full-width New conversation button, the agents, and the shown agent's recent sessions; the current agent and session get a neutral `text` 10% fill, never the accent. Header buttons are icon buttons (below); head and composer are divided by `hairline`; the message field is the composer ("Controls"). On phones the sidebar gives way to a column of 34 px agent tabs, shown with a single conversation too: one per agent with an open conversation whatever the machines it has one on, the shown agent always among them (the current one with a 2 px `text` ring, the others at 0.6), and a history button. The agent's icon shows in those tabs only: the head and an empty conversation's greeting give its name without the icon. The head puts the agent's state under its name, and the machine, model and permission menus stand one per row, their names in a column and each menu across the rest of the row at 16 px (which also keeps iOS from zooming into them). A running agent shows a pulsing `success` dot (static under reduced motion). *(Proposed:)* the message column is at most about 72 characters wide, the input keeps its draft when a turn fails, and the failure appears in the thread with a retry action.

**Settings.** A window of size `l` (below), centred like every window; on phones, full screen. A sub-page (scheduled tasks, events, usage…) has a back row at the top of its body, and Escape steps back to the section before it closes the window. Sections are listed on the left (icon and label, the current one with a neutral `text` 10% fill), and on phones in a scrolling row above. A section's rows sit in cards: 1 px `hairline` border, 12 px radius, `hairline` between rows. Rows are 12 × 16 px, at least 48 px tall, with the control on the right. Subgroups inside a card have an 11 px uppercase label (Latin only). Switches are 40 × 24 px. A switch or menu shows its new value at once and stays usable while the change is saved; a failed save shows the error under the control and puts the saved value back (the *Busy* state is for actions, not for settings). Drafts (appearance) show a live preview, with Save as the primary action and Cancel beside it.

**Menus (selects).** Native `<select>` elements everywhere. Where the browser supports `appearance: base-select` and the pointer is a mouse, the open list is drawn in the page rather than in a system pop-up (which, in Chrome on Linux under Wayland, jumps and shakes as it opens): glass-strong fill, 1 px `hairline` border, 12 px radius, `shadow`, 4 px inset; 13 px options with an 8 px radius, a `text` 8% fill on hover, the chosen one in weight 600 with an `accent` check, unavailable ones in `muted`. The closed box keeps its own style with a small thin `muted` chevron (a 5 px square's corner, about 7 px wide), centered on the label's height, about 4 px after the label in a pill and at the right edge in a full-width field; it turns up while the list is open. A pill is as wide as the chosen label. Touch screens and other browsers keep the system list.

**Windows.** Implemented (`src/web/Window.tsx`, rules in `src/web/window-rules.ts`). Every floating window of the panel is one shell: Settings, Chat, Orders, Inbox, App Store, Shortcuts, Tasks (floating; the copy embedded in Settings has no shell), Terminal and Remote Desktop.

- *Structure.* A scrim (`.overlay`) holds the surface, which keeps its own class names and gets `win` and a size class. The surface is `role=dialog` with `aria-modal` and `aria-labelledby` pointing at its title.
- *Sizes.* `s` min(560 px, 94vw) × min(80dvh, 760 px): Inbox, Tasks. `m` min(760 px, 96vw) × min(84dvh, 820 px): Shortcuts. `l` min(960 px, 96vw) × min(86dvh, 860 px): Settings, Chat, App Store, Terminal. `xl` min(1280 px, 96vw) × min(90dvh, 920 px): Orders, Remote Desktop's home; a remote session keeps its larger stage. Every window is centred vertically. On a phone a window fills the screen; a page (`?page=`) shows it as the tab's content, as before.
- *Material.* One for all: the sheet of 5.3, with its dark-mode treatment and fallbacks.
- *Head* (`.win-head`). 52 px tall, padding `0 12px 0 20px`, a `hairline` under it. An optional back button, the title (15 px / 650), an optional subtitle (12 px `muted`, cut with an ellipsis before anything else gives way), the window's actions, then the close button. A window with its own column heads (Chat, Orders, a remote session) has no shell head; the close button stands at its top right instead (`.win-x`). In a tab of the desktop client, which already shows the name and a close button, a window whose content has its own bar draws neither (`bareInTab`: W-Pages).
- *Icon buttons* (`.icon-btn`). 28 px, a 44 px hit area on touch screens, radius 8; hover fills `text` 8%, pressed 12%; focus is a 2 px solid `--focus` ring with a 2 px offset. Each has `aria-label` and `title`, and draws an SVG glyph from the built-in icon family: never ✕, ‹ or ＋ characters or emoji.
- *Escape.* One listener for all windows: a dialog cancels first; then the window takes a step back inside itself (a Settings sub-page, an App Store detail, an open history list or key sheet); then it closes. It works with the focus in a text field, and does nothing while an input method composes or when something inside already used the key (an open menu). Exceptions: in the Terminal the key goes to the shell while the focus is in it; in a remote session keys go to the remote machine. A page never closes on Escape.
- *Scrim.* A click that starts and ends on the scrim closes, unless the window guards something (a remote session, the App Store while it works).
- *Focus.* On open the focus goes to the window's first field where a keyboard is likely (Chat's message, the App Store's and Shortcuts' search), else to the surface. Tab and Shift+Tab cycle inside. On close the focus returns to what opened the window, or to the window still open under it; a window never takes the focus when it renders again.
- *Motion.* Opening rises (10.3). Closing takes 140 ms: the scrim fades and the surface goes to `translateY(6px) scale(0.985)` at opacity 0. Nothing moves under reduced motion.

**Dialogs** (`Dialog`, `ConfirmDialog`, `useConfirm` in `Window.tsx`). A confirm is `role=alertdialog`, a form `role=dialog`. min(440 px, 94vw), a flat opaque card (layered `panel` over `bg`, no backdrop filter) over a plain scrim, above every window. Title 15 px / 650, then the text, then the actions on the right: Cancel, then the primary; a destructive primary is filled with `--danger`. Escape cancels; a click on the scrim cancels unless the dialog is busy or holds typed input. The focus goes to the first field, or to Cancel in a confirm. On a phone it stays a card. Used by Add app and Uninstall (AppForms), the App Store's asks and remove confirm, Packages' confirms (in place of the browser's `confirm()`) and the sign-in card (which cannot be dismissed).

**Forms and modals.** Forms over the page are dialogs (below). Labels above fields (13 px `muted`). Fields are the shared `.field` ("Controls"): 34 px, `--radius-xs`, 16 px font on phones (prevents iOS zoom). The primary button is filled with `text` and `inverse`; secondary buttons are glass pills. Errors are a danger Notice under the actions, and the form keeps every value.

### 10.3 Motion

| Use | Duration / easing (implemented unless marked) |
| --- | --- |
| Hover, color, opacity, pressed | `--dur-1` (150 ms) ease; pressed scale 100 ms |
| Switch thumb | 220 ms `cubic-bezier(0.34, 1.3, 0.64, 1)`, for its slide and its stretch while pressed |
| Menu list open | A select's list: 150 ms fade in, the chevron turns in 150 ms. A pill's or the Remote Desktop's menu (`menuIn`): `--dur-2` `--ease-out` from 4 px lower; none under reduced motion |
| Toast, first-use hint | `rise`, `--dur-2` `--ease-out`; still under reduced motion |
| Window or dialog open (`rise`) | `--dur-2` (200 ms) `--ease-out`, from 10 px lower at 98.5% scale; the scrim fades in over `--dur-1` |
| Window close | `--dur-exit` (140 ms) ease: scrim fades out, surface to 6 px lower at 98.5% scale and opacity 0; none under reduced motion or in a page |
| Glow on/off | 300 ms ease |
| Screen change | `--dur-3` (280 ms) `--ease-out` (`cubic-bezier(0.2, 0.8, 0.2, 1)`), 48 px horizontal slide with fade; none under reduced motion |
| Agent working (tile ring) | 1.8 s linear, one rotation of the arc, looping while the turn runs; a transform only; still under reduced motion; a hidden page draws nothing and stops reading the state |

The durations and easings are variables at `:root`: `--dur-1: 150ms; --dur-2: 200ms; --dur-3: 280ms; --ease-out: cubic-bezier(0.2, 0.8, 0.2, 1); --ease-spring: cubic-bezier(0.34, 1.3, 0.64, 1)`, and `--dur-exit: 140ms` for a closing window.

Motion explains where something came from or that something changed. Nothing loops except an indicator of active work, and that stops under reduced motion and when the page is hidden.

## 11. Screens, library, and dock

The screens layout ([Panel design](panel.md#screens)) is implemented. How it meets this document:

- **Edges are discoverable without hover** (implemented): a faint 4 × 44 px handle in `muted` at 0.22 opacity at each edge with a destination, which becomes a 52 px round button with a large arrow (or ＋) on hover or keyboard focus (3 px focus ring), with no text label; the destination is in its accessible name. In dark mode the button is near black like the dock. An edge is as wide as the page's gutter (72 px at most) and its button takes no pointer events, so an edge never takes a click meant for a tile; at 640 px and below, where the gutter is 20 px, the handle alone lights up under the pointer or the focus. Touch screens hide the edges and use the dock (on a phone, the row at the top) and swipes.
- **The dock** (implemented) sits bottom center on strong glass, near black in dark mode (`rgba(18, 20, 27, 0.9)`): library, home, one line monitor icon per screen, and search, all drawn as 22 px line icons on 42 px buttons, without hover tooltips. With a mouse it is out of sight until the pointer comes within 110 px of the bottom of the window or the keyboard focus enters it, and rises in over 220 ms; touch screens always show it, except a phone (a touch screen 640 px wide or less), which has no dock: the same buttons stand in a row at the top of the page, in its flow (library, home and screens on the left, search on the right; drawn as in the dock, with 44 px touch targets), so nothing covers the content. The current one sits on a filled circle like the other dock buttons.
- **Screens have no titles or names**: each has only a visually hidden heading (Home, Screen 2, …), and the dock's highlighted icon (a phone's row at the top) says where you are. A new screen is created at once, without a naming step.
- **Screen changes** slide 48 px with a fade in 280 ms and do not animate under reduced motion (implemented, section 10.3).
- **"Added" state** (implemented): in add mode each tile carries a `.lib-pick` badge on its icon (＋ to pin, ✓ when already on the target screen, − under the pointer to unpin) and widget preview cards turn their Add button into "✓ Added"; a notice links to that screen. The check and the word carry the state, not color alone.
- **The library opens by default** (implemented): apps, built-ins and agents show as tiles (`.lib-tile`) that open the entry on click. A toggle button switches to add mode (primary, "✓ Done" while on, `aria-pressed`), where tiles carry `.lib-pick` badges and the target menu appears. Widgets are shown as live preview cards (the real widget card, packed densely) rather than tiles, with their size menu and Add button in the card header.
- **Agents are round** (implemented): an agent's avatar is a circle everywhere (tiles, library tiles, chat tabs and, wider than a phone, chat headers), while apps and the panel's own tiles stay rounded squares, so the shape alone tells them apart. The badge of the app an agent belongs to is a circle on the avatar's edge.
- **Tiles line up with the cards below** (implemented): the tile grid is pulled out by the 16 px between a 96 px tile and its 64 px icon, so the first icon's left edge sits on the widget cards' left edge.
- **Search** (implemented): ⌘K / Ctrl+K goes Home and focuses the command box (omnibox); the dock's search button opens the library with its search focused.

Still open (proposed):

- **The background stays fixed to the viewport, not to a screen.** The `.aurora` layer is `position: fixed` today, so this holds. The Space arc must keep it that way and must not be repainted during a slide.
- **The dock's inactive icons** (`muted`) must reach 3:1 against the dock in every preset (9.1). Check this in the contrast test.
- **The edge handle** at 0.22 opacity is decorative; the button on hover or focus is the control. Keep it that way: the handle must not become the only cue on any input type.

## 12. Review checklist

A change to the panel's look is ready when every box can be checked. Screens to try: 1280 × 800 and 1920 × 1080 desktop, 390 × 844 phone, 320 px width, 200% zoom.

**Readability**
- [ ] Every text pair in 9.3 passes for every built-in preset and both modes (automated test).
- [ ] Main content reads clearly over the brightest part of the background, with glow on and off.
- [ ] Opacity slider at 0% and 100%: glass text still passes (reading surfaces are unaffected by design).

**Identity and materials**
- [ ] The background has one recognizable shape and a quiet content area.
- [ ] No glass inside glass; reading surfaces at 0.94 alpha or more.
- [ ] Cards are distinct from the field without heavy shadows or a cloudy look.
- [ ] Light and dark look equally finished, with screenshots of both in the PR (home, library, and one open panel).

**Interaction**
- [ ] Every control has visible hover, focus, pressed, and disabled states.
- [ ] The whole flow works with the keyboard alone, including edit mode.
- [ ] Under reduced motion, nothing moves except direct responses to input.
- [ ] Errors keep user input and say what happened.

**Language and layout**
- [ ] English and Chinese both fit: no clipped buttons, no truncated status words.
- [ ] Narrow screens and 200% zoom: no horizontal page scroll; panels go full screen below 640 px.

**Performance**
- [ ] Scrolling the launcher and widgets stays at 60 fps on a mid-range laptop with 40+ apps (Chrome performance panel: no long frames from paint or composite while scrolling).
- [ ] Typing in chat shows no input delay with the background visible.
- [ ] Without `backdrop-filter` support, glass falls back to an opaque fill.

**Documentation**
- [ ] Controls come from the shared set (10.2 "Controls"): no new button, chip, field, search, spinner, empty state or error look of a window's own.
- [ ] Rules moved from Proposed to Implemented in this document; [Panel design](panel.md#appearance) updated if tokens or presets changed.

## 13. Themes and customization

Implemented (panel.md#appearance): eleven presets (Aurora, Plain, Simple, Warm, and the seven with a backdrop: Orbit, Northern Lights, Paper Cut, Prism, Window Light, Contour, Ribbons); every preset defines light and dark; resolution is base (Aurora's tokens) → preset → operator overrides; the settings offer accent, background, radius (0–28), blur (0–40), glass opacity, and glow, with live preview, Save, Cancel, and reset to the default; import and export are strict JSON.

**The default preset is Plain** (素白, `plain`; `DEFAULT_PRESET_ID` in `theme.ts`) since 2026-12-24, by the owner's choice among seven drawn from what other agent apps use: a `#f7f7f7` ground, white sheets, ink `#1a1c1f` for the main action and one blue `#0169cc` for links, focus and selection, or `#101010`, `#1b1b1b`, `#e6e6e6` and `#7cbcff` in the dark. As before, a browser that stored nothing, and every new install, opens with it, in its first frame (the boot script holds its record). Saved choices are untouched: stored preferences always name their preset, and stored or imported data that names none, cannot be read, or comes from the earlier light/dark switch resolves to Aurora, which is what it showed when it was written. Aurora stays in the list with its blobs and remains the base the presets list their differences from. Window Light's and Ribbons' light accents moved from the approved mock (`#2f5bd7` → `#3560d8`, `#b4235a` → `#ba3567`, the smallest step toward white) so the mono widget style's coal card keeps 3:1 (`mono-accent.test.ts`).

Rules for presets:

- A preset sets only what differs from Aurora and must pass section 9 in both modes.
- A preset does not change typography, spacing, component behavior, or what a status color means.
- The adjustment controls stay few and understandable. A new control is added only when an existing preset cannot express a common wish.

Proposed: the **Space** preset (`id: "space"`) with the values in 4.1 and 5.1–5.2, `radius: 16`, `blur: 16`, `glow: true`, and the arc of section 3 drawn when `data-preset="space"` is set on `<html>`. Setting that attribute is a small addition to `paint()` and the boot script; the arc's CSS lives in `styles.css`. See [design-guidelines-examples.svg](design-guidelines-examples.svg) for a light and dark sketch.
