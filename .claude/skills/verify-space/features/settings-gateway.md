# Model settings and gateway

Settings → Models (default model, the agent CLIs on each machine, per-app models) and Settings → Model gateway (the built-in model gateway: providers and keys, models, test, speech, pictures, and under Advanced groups, Claude Code on it, prices). Each part is a line (`src/web/Fold.tsx`) that opens in place.

## Sub-features

- settings-window: the Settings dialog with its section nav, last section remembered, `src/web/App.tsx` (`settingsWindow`), `src/web/SettingsNav.tsx` (`SettingsNav`, `savedSection`)
- default-model: the Space's default model for app calls and new Space Assistant chats, `src/web/ModelPreference.tsx`; `src/space/model/preferences.ts`
- machine-clis: AI CLIs by machine with sign-in state, Check again, Add to runtimes.yaml, a link to Gateway, `src/web/MachineClis.tsx` (`MachineClis`, `GatewayLink`); `src/space/model/inventory.ts`, `src/space/model/health.ts`
- app-models: per-app and per-tag model overrides, a page per app, `src/web/AppModels.tsx`; `src/space/model/app-models.ts`
- gateway-status: said only when the gateway cannot answer, or its file cannot be edited here, `src/web/GatewaySettings.tsx` (`GatewaySettings`)
- providers: per provider Test, Models and addresses, Replace key, Turn off / on, Remove, Details; adding one (vendor button, key; More options; Custom address), `src/web/GatewaySettings.tsx` (`ProviderRow`, `AddProvider`); `src/space/gateway/settings.ts`, `src/space/gateway/edit.ts`
- groups: ordered failover groups, `src/web/GatewaySettings.tsx` (`GroupsEditor`); `PUT /api/model/gateway/groups`
- tiers: four text tiers for Claude Code through the gateway, `src/web/MachineClis.tsx` (`TierPickers`); `PUT /api/model/gateway/tiers`
- speech-and-pictures: Speech orders and tests, Pictures and a test picture, `src/web/GatewayMedia.tsx` (`SpeechLines`, `ImageLine`); `src/space/gateway/settings-media.ts`, `src/space/gateway/speech-edit.ts`
- runtimes-through-it: "Claude Code on these models", adds one with `gateway: space`, over its tiers, `src/web/GatewaySettings.tsx` (`addRuntime`); `POST /api/model/gateway/runtimes`

## How to get to it (user POV)

- The Settings built-in tile (`builtin:settings`); in a browser it opens a new tab at `/classic?page=settings`. Pick "Models" / "模型" or "Model gateway" / "模型网关" in the left nav (on a phone, a scrolling row on top).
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
bun .claude/skills/verify-space/control-space.ts click 'role=button[name="DeepSeek"]'   # with a provider there already: "Add provider" first
bun .claude/skills/verify-space/control-space.ts snapshot --within 'role=dialog[name="Settings"]'   # API key, More options, Cancel, Add
bun .claude/skills/verify-space/control-space.ts screenshot --name settings-add-provider
bun .claude/skills/verify-space/control-space.ts click '.gw-add .setbtns .btn2:not(.primary)'   # the form's Cancel: back to the vendors
bun .claude/skills/verify-space/control-space.ts goto '/classic?page=settings&section=gateway'
bun .claude/skills/verify-space/control-space.ts network-log --failed
```

A key is tried before it is saved, so a made-up one is refused by a real vendor (the request leaves this machine): use a stand-in vendor on a loopback port as Custom address, or an address where nothing listens. On a throwaway instance such a provider can be added (it writes that workspace's `gateway.yaml` and `.env`): its line, opened, has Test / Models and addresses / Replace key / Turn off / Remove, and the Advanced lines appear. A Test that answers needs a real key, or a stand-in vendor on a loopback port given as Custom address. Needs a signed-in CLI: the default-model and per-app model choices (every tier is disabled "(not signed in)").

- Window: `role=dialog[name="Settings"]` / "设置"; close `role=button[name="Close"]` / "关闭". Nav: `nav[aria-label="Settings"]`, each section a `button[data-section="<key>"]`, the current one `aria-current="page"`. Section keys: `general appearance models gateway automation feedback usage status packages account`.
- Models: "AI CLIs by machine" / "各机器上的 AI CLI" card (`.machine-clis`), buttons "Check again" / "重新检测", "Add to runtimes.yaml" / "加到 runtimes.yaml", "Open Gateway" / "打开网关设置"; "Default model" / "默认模型".
- Gateway headings (`p.sethead`, text, not `heading` roles): "Providers" / "供应商", "Speech and pictures" / "语音和图片", and with a provider "Advanced" / "高级". Lines are `button.fold-line[aria-expanded]`, found by `text="<title>"`: a provider's name, "Speech to text" / "语音转文字", "Text to speech" / "文字转语音", "Pictures" / "图片", "Fallback groups" / "备用组", "Claude Code on these models" / "让 Claude Code 用这些模型", "Prices" / "价格". A fresh instance shows the vendor buttons at once. Buttons: "Add provider" / "添加供应商", "Test" / "测试", "Add" / "添加", "Save" / "保存".
- Results: a saved change shows `p.setnote[role=status]` in the card that made it; a failure `role=alert`.
- Network: `GET /api/model/gateway`, `POST /api/model/status/probe` (Check again), `POST /api/model/gateway/providers/<name>/test`, `PUT /api/model/gateway/groups|tiers`.

## Gotchas

- Saves are real and immediate: they edit `<workspace>/gateway.yaml` in place, a typed key goes into the workspace `.env` as `SPACE_GATEWAY_<NAME>_KEY` and into the running process, and Speech writes `providers.yaml`. No restart, no undo. Copy those files before a test and put them back after.
- Test is not free on a `messages` base: one request with `max_tokens: 1` is billed. The speech and picture tests cost too. They run only on click.
- A key set in the service's real environment is shown as "set by the environment"; Replace key is refused (409) for it.
- The gateway section can be read-only (a flow-style `providers:`, or a file that does not load): the file is shown as text with the reason and nothing is editable. With `SPACE_HOST` on a non-loopback address there is no gateway at all.
- "Sign in" from Models runs the real CLI, which opens the real browser of this Mac: put a stand-in `claude`/`codex` (and `open`) first on the `PATH` of `up`.
- "Install" from Models downloads the real CLI (some 200 MB) into the throwaway home.
- "Add to runtimes.yaml" from Models and "Add this Claude Code" under Model gateway apply at once.
- Every route here is the operator's; an app token gets 403. With built-in sign-in, an Account section appears only when signed in.
- The section shown last is kept in localStorage `settings-section`; `#settings=<key>` overrides it once. A malformed section name is ignored.
- On `/classic?page=settings` Escape does nothing; ✕ goes to `/`.
- "Add" (`gateway.addConfirm`, twice inside the form), "Test" and "Remove" also appear elsewhere on the page; scope to the form with CSS (`.gw-add …`).
- Escape after a click inside Settings closes the whole window, the Add provider form with it (focus is on a button, not in a field); use the form's Cancel to close only the form.
- On a hub, Models lists each peer's apps under its name and saves to that peer.
- Electron: Settings is a tab of the client, and the client adds its own sections (`client:voice` and others) through `window.__panelHost` (`src/web/settings-host.ts`); a browser has none. `#settings=client:voice` is valid only there.
- Strings: `gateway.*`, `clis.*`, `settings.*` in `src/web/messages.ts`, both languages. The term rules (AI runtime vs model gateway vs model provider) are in `docs/model-gateway.md#terms`.
