# Model settings and gateway

Settings → Models (default model, the agent CLIs on each machine, per-app models) and Settings → Gateway (the built-in model gateway: providers and keys, models, test, groups, tiers, speech, pictures, runtimes through it, magpie).

## Sub-features

- settings-window: the Settings dialog with its section nav, last section remembered, `src/web/App.tsx` (`settingsWindow`), `src/web/SettingsNav.tsx` (`SettingsNav`, `savedSection`)
- default-model: the Space's default model for app calls and new Space Assistant chats, `src/web/ModelPreference.tsx`; `src/space/model/preferences.ts`
- machine-clis: AI CLIs by machine with sign-in state, Check again, Add to runtimes.yaml, a link to Gateway, `src/web/MachineClis.tsx` (`MachineClis`, `GatewayLink`); `src/space/model/inventory.ts`, `src/space/model/health.ts`
- app-models: per-app and per-tag model overrides, a page per app, `src/web/AppModels.tsx`; `src/space/model/app-models.ts`
- gateway-status: whether the gateway answers, or why not, and the `gateway.yaml` path, `src/web/GatewaySettings.tsx` (`GatewaySettings`)
- providers: per provider Test, Edit, Replace key, Turn off / on, Remove; Add provider (preset or custom, key, model list, kinds), `src/web/GatewaySettings.tsx` (`ProviderRow`, `AddProvider`); `src/space/gateway/settings.ts`, `src/space/gateway/edit.ts`
- groups: ordered failover groups, `src/web/GatewaySettings.tsx` (`GroupsEditor`); `PUT /api/model/gateway/groups`
- tiers: four text tiers for Claude Code through the gateway, `src/web/MachineClis.tsx` (`TierPickers`); `PUT /api/model/gateway/tiers`
- speech-and-pictures: Speech orders and tests, Pictures and a test picture, `src/web/GatewayMedia.tsx` (`SpeechCard`, `ImageCard`); `src/space/gateway/settings-media.ts`, `src/space/gateway/speech-edit.ts`
- runtimes-through-it: Add a Claude Code runtime with `gateway: space`, `src/web/GatewaySettings.tsx` (`addRuntime`); `POST /api/model/gateway/runtimes`
- magpie: the external gateway's row and tier pickers, `src/web/MachineClis.tsx` (`MagpieRow`), `src/web/GatewaySettings.tsx` (`MagpieCard`)

## How to get to it (user POV)

- The Settings built-in tile (`builtin:settings`); in a browser it opens a new tab at `/classic?page=settings`. Pick "Models" / "模型" or "Gateway" / "网关" in the left nav (on a phone, a scrolling row on top).
- Links: `#settings=models`, `#settings=gateway` open the Settings window over the launcher on that section; `/classic?page=settings&section=gateway` is the page form.
- From Models: "Open Gateway" / "打开网关设置" under the CLI table jumps to Gateway.
- Escape steps back: out of a focused field, then from a sub-page (an app's models) to its section, then out of Settings.

## Driving it with control-space

Run live against a fresh `up` (2026-12-07); every line works there:

```bash
bun .claude/skills/verify-space/control-space.ts doctor
bun .claude/skills/verify-space/control-space.ts lang en
bun .claude/skills/verify-space/control-space.ts goto '/classic#settings=models'
bun .claude/skills/verify-space/control-space.ts wait-settle
bun .claude/skills/verify-space/control-space.ts snapshot --within 'role=dialog[name="Settings"]'   # the CLI table: each CLI "Not signed in"
bun .claude/skills/verify-space/control-space.ts click 'role=button[name="Check again"]'
bun .claude/skills/verify-space/control-space.ts wait-settle
bun .claude/skills/verify-space/control-space.ts network-log                 # 200 POST /api/model/status/probe
bun .claude/skills/verify-space/control-space.ts click 'role=button[name="Open Gateway"]'
bun .claude/skills/verify-space/control-space.ts eval 'document.querySelector("nav.setnav [aria-current=page]")?.dataset.section'   # gateway
bun .claude/skills/verify-space/control-space.ts click 'nav.setnav button[data-section="models"]'
bun .claude/skills/verify-space/control-space.ts click 'nav.setnav button[data-section="gateway"]'
bun .claude/skills/verify-space/control-space.ts click 'role=button[name="Add provider"]'
bun .claude/skills/verify-space/control-space.ts snapshot --within 'role=dialog[name="Settings"]'   # Vendor, Name, API key, Models it offers, Cancel, Add
bun .claude/skills/verify-space/control-space.ts screenshot --name settings-add-provider
bun .claude/skills/verify-space/control-space.ts click '.gw-add .setbtns .btn2:not(.primary)'   # the form's Cancel: the form closes
bun .claude/skills/verify-space/control-space.ts goto '/classic?page=settings&section=gateway'
bun .claude/skills/verify-space/control-space.ts network-log --failed
```

Needs a provider with a real key (not in a fresh `up`, and it writes `gateway.yaml` and `.env`), not run live: the provider row's Test / Edit / Replace key / Turn off / Remove, and the Groups, Tiers and "Runtimes through it" sections, which appear only once a provider exists. Needs a signed-in CLI: the default-model and per-app model choices (every tier is disabled "(not signed in)").

- Window: `role=dialog[name="Settings"]` / "设置"; close `role=button[name="Close"]` / "关闭". Nav: `nav[aria-label="Settings"]`, each section a `button[data-section="<key>"]`, the current one `aria-current="page"`. Section keys: `general appearance models gateway automation feedback usage status packages account`.
- Models: "AI CLIs by machine" / "各机器上的 AI CLI" card (`.machine-clis`), buttons "Check again" / "重新检测", "Add to runtimes.yaml" / "加到 runtimes.yaml", "Open Gateway" / "打开网关设置"; "Default model" / "默认模型".
- Gateway headings (`p.sethead`, text, not `heading` roles): "Built-in model gateway" / "内置模型网关", "Providers" / "供应商", "Speech", "Pictures", "Magpie"; with a provider also "Groups" / "路由组", "Tiers" / "档位", "Runtimes through it" / "经它运行的运行时". A fresh instance shows "No provider yet." and the `gateway.yaml` path inside its temporary workspace. Buttons: "Add provider" / "添加供应商", "Test" / "测试", "Add" / "添加", "Save" / "保存" (tiers), "Add a Claude Code runtime" / "添加 Claude Code 运行时".
- Results: a saved change shows `p.setnote[role=status]` in the card that made it; a failure `role=alert`.
- Network: `GET /api/model/gateway`, `POST /api/model/status/probe` (Check again), `POST /api/model/gateway/providers/<name>/test`, `PUT /api/model/gateway/groups|tiers`.

## Gotchas

- Saves are real and immediate: they edit `<workspace>/gateway.yaml` in place, a typed key goes into the workspace `.env` as `SPACE_GATEWAY_<NAME>_KEY` and into the running process, and Speech writes `providers.yaml`. No restart, no undo. Copy those files before a test and put them back after.
- Test is not free on a `messages` base: one request with `max_tokens: 1` is billed. The speech and picture tests cost too. They run only on click.
- A key set in the service's real environment is shown as "set by the environment"; Replace key is refused (409) for it.
- The gateway section can be read-only (a flow-style `providers:`, or a file that does not load): the file is shown as text with the reason and nothing is editable. With `SPACE_HOST` on a non-loopback address there is no gateway at all.
- "Add to runtimes.yaml" from Models needs a restart of ai-space before the runtime is offered; "Add a Claude Code runtime" under Gateway applies at once.
- Every route here is the operator's; an app token gets 403. With built-in sign-in, an Account section appears only when signed in.
- The section shown last is kept in localStorage `settings-section`; `#settings=<key>` overrides it once. A malformed section name is ignored.
- On `/classic?page=settings` Escape does nothing; ✕ goes to `/`.
- "Add" (`gateway.addConfirm`, twice inside the form), "Cancel" (Speech's own, disabled) and "Remove" also appear elsewhere on the page; scope to the form with CSS (`.gw-add …`). `role=button[name="Cancel"]` happened to work at 1440 only because Speech's Cancel was below the fold.
- Escape after a click inside Settings closes the whole window, the Add provider form with it (focus is on a button, not in a field); use the form's Cancel to close only the form.
- On a hub, Models lists each peer's apps under its name and saves to that peer.
- Electron: Settings is a tab of the client, and the client adds its own sections (`client:voice` and others) through `window.__panelHost` (`src/web/settings-host.ts`); a browser has none. `#settings=client:voice` is valid only there.
- Strings: `gateway.*`, `clis.*`, `magpie.*`, `settings.*` in `src/web/messages.ts`, both languages. The term rules (AI runtime vs model gateway vs model provider) are in `docs/model-gateway.md#terms`.
