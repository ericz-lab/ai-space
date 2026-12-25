# ai-space panel feature map

Behaviour-level cards for the web panel (`src/web/`), for a coding agent that has to drive or verify a feature without reading its source first. One card per area; each says what exists, how a person reaches it, how to drive it with `control-space`, and what usually goes wrong.

The cards walk the old panel, which a browser has at `/classic`: run `control-space goto /classic` first, and every `goto '#…'` after it stays there. The shell at `/` ([docs/unified-shell.md](../../../../docs/unified-shell.md)) has no card yet; its base flows are the cases tagged `shell` in `../e2e/cases.yaml`.

## Cards

- [chat](chat.md): the floating agent chat and the chat page: agents, model and permission menus, pictures, background runs, steer, stop, approvals, `#chat=` links.
- [orders](orders.md): the Orders window (口谕): typed orders, topics and their states, the Director's turn, delegations, settings, the Team, `#order=` links.
- [widgets](widgets.md): widget cards on a screen and in the library: blocks, views, actions, refresh, embeds, and the edit-mode layout (resize, align, split, reset, undo).
- [settings-gateway](settings-gateway.md): Settings → Models (default model, CLIs by machine, app models) and Settings → Gateway (providers, keys, test, groups, tiers, speech, pictures, runtimes, magpie).
- [app-store](app-store.md): the App Store: tabs, search, details, install / update / rebuild / uninstall, batch install, trust prompts, the tile badge and the first-use card.

## Conventions

- Every card has the same four H2s: `Sub-features`, `How to get to it (user POV)`, `Driving it with control-space`, `Gotchas`.
- Run `doctor` first and fix what it reports before driving anything; a stale bundle or the wrong Space makes every later step lie.
- Drive every entry point the card lists for the sub-feature under change (tile, link fragment, `/classic?page=` address, command box, keyboard), and the success, cancel, error, empty and persistence (reload) paths the change can affect.
- Run each check in English and Chinese (`lang en`, `lang zh`) when the change touches text, and at `viewport 1440` and `viewport 375` when it touches layout; `theme dark` when it touches colour.
- Prefer handles cited from source: `data-entry` on tiles (`builtin:settings`, `app:<id>`, `agent:<id>`), `data-widget`, `data-section`, `data-view`, `role` plus the accessible name from `t()` (both languages are given in the cards), and link fragments. Class names are a fallback, coordinates never.
- Panel links (`src/web/panel-link.ts`): `#inbox`, `#terminal`, `#desktop`, `#settings`, `#settings=<section>`, `#shortcuts`, `#store`, `#pages`, `#orders`, `#order=<id>`, `#group=<id>`, `#develop`, `#develop=<id>`, `#chat`, `#chat=<app>/<agent>&text=…`; page links `#library`, `#screen=<n>` (1 is home), `#screen`, `#new-screen`. The panel clears the fragment once read. A built-in's own page is `/classic?page=<name>` (`/?page=<name>` opens the shell's) (`store`, `orders`, `develop`, `pages`, `inbox`, `shortcuts`, `terminal`, `desktop`, `settings`, `chat`).
- In a browser a built-in tile opens a new tab; the driver stays on its page. Use `goto '#<name>'` (window over the launcher) or `goto '/classic?page=<name>'` (the page) instead of clicking the tile and following the tab.
- Several windows (chat, Orders, Inbox, Terminal, Shortcuts) stay mounted when closed and are hidden by `.overlay.off`; assert visibility, not presence. Settings and the App Store mount only while open (and for the 140 ms exit). Every window is the shell in `src/web/Window.tsx`: the surface has `win win-<size>`, `role=dialog` named by its title, and a close button `role=button[name="Close"]`; confirmations are `Dialog`s (`.win-dialog`, `role=alertdialog`, Cancel carries `data-cancel`) above every window.
- Many actions change the real Space (layout, orders, team, gateway files, installed apps) and some spend tokens. Each card's Gotchas says which; record and restore what a test changes.
- Use `eval` to read state after a user path ran, not to replace the path. The long press is `hold`, a native `confirm()` is answered with `dialog accept|dismiss`, a `<select>` is click, ArrowDown, Enter.
- Each card's drive block was run live against a fresh `up`; a step that needs more than a fresh instance (a signed-in runtime, a live app, a provider key, network) sits in a separate block that names the prerequisite.

## Sweep order

For a broad regression pass, top to bottom:

1. `doctor`, then the home screen at 1440 and 375 in both languages and both themes (screens, dock, command box; not yet mapped, see below).
2. [widgets](widgets.md): read-only first (cards, views, paging, refresh), then edit mode with Undo.
3. [chat](chat.md): Space Assistant, one short read-only turn, reload during the turn, Stop.
4. [orders](orders.md): open, filters, Settings and Team read-only; one typed order only when the change needs it.
5. [settings-gateway](settings-gateway.md): Models and Gateway read-only; Check again; Add provider form opened and cancelled.
6. [app-store](app-store.md): tabs, search, details; install only when the change needs it.
7. `console` and `network-log` after each card: no new errors, no 4xx/5xx the card does not expect.

## Not yet mapped

Surfaces seen while writing these cards, with their main file, for a later pass:

- The shell: `src/web/shell/` (`#/`, `#/all`, `#/talk/<id>`, `#/app/<id>`, `#/dashboard/<id>`, `#/tool/<name>`, `#/settings/<section>`, `#/inbox`).
- Home screen, screens and dock: `src/web/App.tsx`, `src/web/ScreenNav.tsx`, `src/web/screens.ts` (← →, Escape, `#screen=`, swipe).
- Library and add mode: `src/web/Library.tsx`.
- Command box (omnibox), actions and voice input: `src/web/Omnibox.tsx`, `src/space/shortcuts/ranking.ts`, `src/web/ActionRunner.tsx` (Cmd/Ctrl+K).
- Shortcuts window: `src/web/Shortcuts.tsx`.
- Develop page: `src/web/develop/`, `docs/develop.md` (`#develop`).
- W-Pages: `src/web/pages/`, `docs/pages.md` (`#pages`).
- Inbox: `src/web/Inbox.tsx` (`#inbox`).
- Terminal: `src/web/Terminal.tsx`, `src/web/TerminalKeyRow.tsx` (`#terminal`; off unless `SPACE_TERMINAL_ENABLED=1`).
- Remote desktop viewer: `src/web/remote-desktop/Desktop.tsx` (`#desktop`).
- Settings → General, Appearance, Automation (tasks, events), Usage, Status, Packages, Account: `src/web/App.tsx`, `src/web/ThemeSettings.tsx`, `src/web/Tasks.tsx`, `src/web/Events.tsx`, `src/web/Activity.tsx`, `src/web/SettingsStatus.tsx`, `src/web/Packages.tsx`, `src/web/Auth.tsx`.
- Fix this (随手改) button on app pages and its settings: `src/web/feedback-widget/`, `src/web/FeedbackSettings.tsx`, `src/space/feedback/`.
- Sign-in (built-in auth): `src/web/Auth.tsx`, `docs/auth.md`.
- Add an app from a link, uninstall dialog: `src/web/AppForms.tsx`.
- Chat cards with Undo: `src/web/ChatCards.tsx`, `docs/chat-cards.md`.
- The chat widget apps embed: `src/web/chat-widget/`, `docs/chat.md`.
- Desk pet: `src/web/Pet.tsx`, `src/web/PetField.tsx`.
- Electron shell around the panel (tabs, Quick Chat, tray, floating ball, host settings sections): `desktop/electron/`, `docs/electron-desktop.md`.
