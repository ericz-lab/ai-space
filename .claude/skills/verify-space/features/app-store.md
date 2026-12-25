# App Store

The built-in App Store over the app catalog: Discover, Installed and Updates tabs with search, an app's details with every change it can take (install with or without source, from source, rebuild, update, update over changed source, uninstall), batch install, and the publisher trust prompt.

## Sub-features

- store-window: the dialog, mounted only while open, `src/web/Store.tsx` (`Store`)
- tabs-and-search: Discover (recommended first), Installed, Updates with a count, one search over names, titles, descriptions and publisher, `src/web/Store.tsx` (`tabApps`, `discoverOrder`)
- app-card: icon, title, publisher, release, one state button (Install, Update to X, Open, From source), `src/web/Store.tsx`
- app-details: description, release, how it is installed, where its source is, publisher and key, needs, online-only, licence, repository, and the actions, `src/web/Store.tsx` (details view)
- install-and-upgrade: `useCatalog` actions and the progress line (download bytes, check, install, copy source), `src/web/AppCatalog.tsx` (`useCatalog`); `src/space/packages/app-catalog.ts` (`/api/app-catalog/:app/install|upgrade`, `/api/app-catalog/progress`)
- batch-install: Batch Install ticks installable cards, then Install N chosen, `src/web/Store.tsx`
- update-all: Updates tab, one after the other, refusals listed, `src/web/Store.tsx`
- uninstall: in-page confirmation, then the package lifecycle (`DELETE /api/panel/packages/apps/:app`), `src/web/Store.tsx`; `src/space/packages/lifecycle.ts`
- trust-and-source prompts: untrusted publisher, update over changed source, `src/web/Store.tsx` (`role=alertdialog` modals); `src/space/packages/publishers.ts`, `src/space/packages/source-copy.ts`
- tile-badge: the tile counts apps with an update from cached catalogs, `GET /api/app-catalog/updates`, `src/web/App.tsx`
- welcome-card: home screen card when no catalog app is installed, Open the App Store / Not now, `src/web/AppCatalog.tsx` (`CatalogWelcome`)
- catalog-config: `SPACE_APP_CATALOG`, `src/space/packages/catalog-sources.ts`

## How to get to it (user POV)

- Home or library: the App Store tile (`builtin:store`); in a browser it opens a new tab at `/classic?page=store`.
- Links: `#store` opens it over the launcher. The home screen's first-use card has "Open the App Store". The Add app dialog (library `+`, or edit mode's Add tile) has a way to it too.
- Inside: tabs on top, search beside them, click a card for its details; the back row "App Store" (`button.setpage-back`) or Escape goes back from details; Escape again closes the window (not on its own page).

## Driving it with control-space

Run live against a fresh `up` (2026-12-07), which reads the public catalog over the network (24 apps then); every line works there:

```bash
bun .claude/skills/verify-space/control-space.ts doctor
bun .claude/skills/verify-space/control-space.ts lang en
bun .claude/skills/verify-space/control-space.ts goto '/classic#store'
bun .claude/skills/verify-space/control-space.ts wait-settle
bun .claude/skills/verify-space/control-space.ts snapshot --within 'role=dialog[name="App Store"]'
bun .claude/skills/verify-space/control-space.ts type 'role=searchbox[name="Search apps"]' 'notes'   # Reading Room, Cubby, Flashcard Coach
bun .claude/skills/verify-space/control-space.ts click 'role=button[name="Installed"]'     # "No app matches." (nothing installed)
bun .claude/skills/verify-space/control-space.ts click 'role=button[name^="Updates"]'      # "Updates", or "Updates 2" with a count
bun .claude/skills/verify-space/control-space.ts click 'role=button[name="Discover"]'
bun .claude/skills/verify-space/control-space.ts click 'role=button[name="Details of Cubby"]'
bun .claude/skills/verify-space/control-space.ts screenshot --name store-details
bun .claude/skills/verify-space/control-space.ts press Escape                              # back to the list (or role=button[name="App Store"])
bun .claude/skills/verify-space/control-space.ts click 'role=button[name="Batch Install"]' # turns into "Cancel" [pressed]; cards get "Choose <title>"
bun .claude/skills/verify-space/control-space.ts click 'role=button[name="Cancel"]'
bun .claude/skills/verify-space/control-space.ts goto '/classic?page=store'
bun .claude/skills/verify-space/control-space.ts network-log --failed
```

Not run live (each changes the instance and downloads a package, and installs start an app): Install, From source, Update, Update all, Uninstall, the trust prompt (`role=alertdialog`), batch Install N. Needs an installed app with an update: the Updates count, the tile badge.

- Window: `role=dialog[name="App Store"]` / "应用商店". Header: "Batch Install" / "批量安装" (`aria-pressed`), "Refresh" / "刷新".
- Tabs: "Discover" / "发现", "Installed" / "已安装", "Updates" / "更新". The count is a `.store-count` span inside, so with a count the accessible name is "Updates 2" (seen with a span added to the live page): target it with `role=button[name^="Updates"]`. Search: `role=searchbox[name="Search apps"]` / "搜索应用" (`input[type=search]`).
- Details: the back button "‹ App Store" is `role=button[name="App Store"]`; Install, the "with source you can change" checkbox and From source sit under the title.
- Cards: `role=button[name="Details of <title>"]` / "<title> 的详情", title in the panel's language. A tick in batch mode: checkbox named "Choose <title>".
- Actions: "Install" / "安装", "with source you can change" / "附带可修改的源码" (checkbox, on by default), "From source" / "从源码安装", "Open" / "打开", "Uninstall" / "卸载", "Update all" / "全部更新"; prompts are `role=alertdialog` ("Trust and go on" / "信任并继续").
- Progress: `.store-progress[role=status]`; `GET /api/app-catalog/progress` every 0.5 s while a change runs.
- Network: `GET /api/app-catalog` (`?refresh=1` from Refresh), `POST /api/app-catalog/<app>/install|upgrade`, `GET /api/app-catalog/updates`.

## Gotchas

- Install, update, rebuild and uninstall are real: they download signed packages, start services, write `<workspace>/apps/` and `app-src/<app>`, and pin the app to the home screen (a layout change on the Space). Uninstall keeps the data and `app-src/<app>`. Prefer read-only paths (tabs, search, details) unless the change under test needs an install, and then uninstall afterwards.
- The isolated instance reads the default public catalog over the network; offline it shows its last copy or none. With `SPACE_APP_CATALOG=none` the window says "No app catalog is set for this Space (SPACE_APP_CATALOG=none)." and has no tabs. A catalog that cannot be read shows its last copy, marked stale or unreachable.
- The catalog is cached for 6 hours; Refresh reads it now. The tile badge never waits for the network.
- An untrusted publisher is asked about once, over the page; the answer is stored on the Space (`app_catalog_trust`) and outlives the test. `DELETE /api/app-catalog/publishers/<keyId>` forgets it.
- An update over source changed in `app-src/<app>` asks first; taking it moves your copy to `app-src/<app>.saved-<date>-<time>`.
- The install request answers only when everything is done; a long install is normal. Watch progress instead of timing out on the request.
- The window is mounted only while open: closing it drops search, tab and details.
- The welcome card's "Not now" is kept in localStorage `catalog-welcome-dismissed`.
- A spec-1 app (a git checkout deployed by push) shows "deployed the old way" and the store does not change it.
- Electron: the store is a tab of the client (`/classic?page=store` becomes its tab). Inside the iPhone client it opens over the page instead.
- Strings: `store.*` and `catalog.*` in `src/web/messages.ts`, both languages. The catalog itself is the separate ai-space-apps repository (`docs/app-catalog.md`).
