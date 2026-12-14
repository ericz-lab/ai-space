# The assistant

One entry for every app's assistant: a chat with the app's own agent (`/api/agents/<app>/<agent>/*`), the same in the panel's agent chat and in the assistant widget on the app's page. Agent mode only: there is no plain model chat. The app declares which agent and at which permission tier ([The manifest](#the-manifest)); the Space serves the widget's script and API on the app's own origin under `/_space/assistant*` ([Routes](#routes)), the same channel Fix this uses, and binds every call to that agent and tier ([What the page may set](#what-the-page-may-set)); who may reach it is in [Trust](#trust). Which machine and model a chat runs on is picked per app agent ([Choices and options](#choices-and-options)). Implemented in `src/space/assistant/` (`spec.ts`, `app-routes.ts`); the widget is `src/web/assistant-widget/`.

## The manifest

`space.yaml` (and a package's spec-2 release manifest) declares the assistant in an optional section ([app-spec.md](app-spec.md#assistant)):

```yaml
assistant:
  agent: planner          # required: one of this app's agents
  placement: launcher     # launcher (default) | inline
  permission: default     # default (read-only) | acceptEdits | plan | bypassPermissions
  presets:                # at most 8
    - { label: Plan today, prompt: Put today's tasks in order, send: true }
i18n:
  zh:
    assistant:
      presets: [{ label: 排今天, prompt: 帮我排今天的顺序 }]
```

- `agent` must be an agent declared under `agents:`; any other name, or none, rejects the manifest at sync (and at `space app release` for a package), like a task's `run.agent.use`. There is no `space app check` verb: the manifest's own validation is the check.
- `placement`: `launcher` puts the assistant on the shared floating button ([feedback.md](feedback.md#one-button-for-every-widget)); `inline` registers no button action, and the page gives the drawer a place of its own.
- `permission` names a tier of the agent chat route (`permissionMode`, [panel.md](panel.md#apps-and-their-agents)): `default` sends none, which is the route's read-only default (an interactive turn asks the person in the drawer before a tool outside it runs); `acceptEdits`, `plan` and `bypassPermissions` as in the panel. `bypassPermissions` is a shell on the machine for whoever may reach the routes; declare it only where that is the owner alone.
- `presets`: `label` at most 40 characters, `prompt` at most 2,000, `send` (default false) sends the prompt at once instead of filling the box. Translations go under `i18n.<lang>.assistant.presets`, one entry per preset in the same order (`label` and/or `prompt`), at most as many as there are presets.

## Routes

On every app hostname the router sends `/_space/*` to the Space with `X-Space-App` and its per-boot key ([router.md](router.md)); the package gateway hands its apps' `/_space/assistant*` over the same way ([app-packages.md](app-packages.md)). Under `/_space/assistant/` each agent route keeps the suffix it has after `/api/agents/:app/:agent/`:

```
GET  /_space/assistant.js                  the loader (public, etag)
GET  /_space/assistant/main.js             the drawer (public, etag)
GET  /_space/assistant/config              { ok, enabled, app, agent: { id, name, title, avatar?, i18n? }, placement, presets, permission,
                                             speech: { live: { available, reason? }, transcribe: { available, reason? } } }
GET  /_space/assistant/options             /api/assistant/options for the manifest's agent
PUT  /_space/assistant/choice              { machine, model } → /api/assistant/choice for it
GET  /_space/assistant/avatar              the agent's avatar file (config's `avatar` points here when it is a file)
POST /_space/assistant/chat                { message, sessionId?, fork?, model?, effort?, interactive?, context?, attach?, images? } → the SSE of the run (x-run-id, x-space-machine)
GET  /_space/assistant/runs                the agent's runs (recent=, limit=)
GET  /_space/assistant/runs/:id            one run
GET  /_space/assistant/runs/:id/events     SSE: replay after `after` (or Last-Event-ID), then live
POST /_space/assistant/runs/:id/stop       stop the turn
POST /_space/assistant/runs/:id/steer      { message, images?, attach? }
POST /_space/assistant/runs/:id/approvals/:rid   { decision, answers?, scope? }: an approval or a question's answers
GET  /_space/assistant/watch               SSE: the agent's runs starting and ending
GET  /_space/assistant/sessions            the agent's sessions
GET  /_space/assistant/sessions/:sid       a session's transcript and its page context
GET  /_space/assistant/sessions/:sid/image?path=   a picture the agent's replies named
POST /_space/assistant/cards/state         { card } → /api/agents/cards/state for this agent
POST /_space/assistant/cards/action        { token, card, action, items? } → /api/agents/cards/action (a token of this app's turns)
GET  /_space/assistant/speech/status       as /api/assistant/speech/status, the app from the router
POST /_space/assistant/speech/transcribe   as /api/assistant/speech/transcribe: tag voice-input, the Space's terms
GET  /_space/assistant/speech/live         WebSocket, as /api/assistant/speech/live
```

`config` answers `{ ok: true, enabled: false, app }` for an app that declares no assistant, an archived one or one whose agent is gone, and `{ ok: true, enabled: false, app, reason: "sign-in" }` to a visitor nobody signed in ([Trust](#trust)): nothing else of the assistant. Every other route answers 404 for such an app and 401 (`{ ok: false, error, signIn: true }`) to such a visitor.

**The machine.** Every agent route takes `machine=<name>` in the query: `""` this machine, else a peer that has the same `app/agent` (`machines` of the options). Without it the route uses the machine in effect ([Choices and options](#choices-and-options)), so a widget that has read the options sends `machine` on every call of a conversation, and the chat's answer names the machine it ran on in `x-space-machine`. A machine the options do not list is a 400. A peer's machine is reached through the hub's own forwarding (`/api/peers/<peer>/agents/<app>/<agent>/…`, [peers.md](peers.md)), as the owner; there the peer's Server runs its agent. The agent's ids (a run, a session) are that machine's.

**The model.** The chat's `model` must be one the machine offers and can run now (`pickError`: listed in its `models`, not `unavailable`), else 400. Without one, a new conversation runs on the pick when the pick is for that machine (the effective model), else on that machine's default; a conversation that goes on (`sessionId`) keeps its own model, as on the panel.

The scripts come from `src/web/assistant-widget/build.ts` (`buildAssistantScript()`: a builder per bundle, `"loader"` or `"main"`, cached for the process like `/_space/feedback.js`).

## What the page may set

The page holds no token and names nothing that decides what runs. The Space takes the app from the router (or the gateway's session), the agent and the tier from the manifest:

- The path names no app and no agent; a body that does (`app`, `agent`), or that sets `permissionMode`, `systemPrompt`, `tools`, `allowedTools`, `intentId`, `develop`, `cwd` or anything else outside the lists above, is a 400 and nothing runs. The tier is added by the Space: `default` sends no permission mode.
- The chat's `model` is checked against the options; `machine` against the machines with the agent.
- `context` (on the first turn of a conversation) and `attach` pass through as on the panel ([panel.md](panel.md#page-context)): text the agent reads as data, which changes neither the agent, its tools nor its tier; a conversation that goes on keeps the context it began with.
- `cards/state` is asked for this agent's app whatever the body says; `cards/action` refuses a token of another app's turn (on this machine; a peer checks its own tokens).
- The calls reach the agent routes as fresh requests with none of the page's headers but `accept` and `last-event-id`: no cookie, no access-layer header, no `Authorization`. They run as the owner, so the run is a background run in the ledger and the conversation shows in the panel's history for that agent.

## Trust

An agent turn is more than a Fix this request: it runs with the app's variables in the app's directory at once, and its answer comes back to the page. So the assistant refuses where Fix this would accept. Each request passes, in this order:

1. **The router names the app.** `X-Space-App` counts only with `X-Space-Router` carrying this boot's key (`routerApp`, the same check as Fix this and the usage beat), else 400; a client on the Space's own port cannot name an app, and the panel's own site drops a client's `X-Space-App`. A package app's request is handed over by the gateway in process, after the gateway checked its session cookie, with the session's app.
2. **The app's own page.** No request with an `Authorization` header (the page holds none; a bearer would also skip the panel's cross-site write check). A write (POST, PUT) and the socket must carry an `Origin` equal to the request's origin (`Host` or `X-Forwarded-Host`), or without `Origin` say `Sec-Fetch-Site: same-origin`; a request that says neither is refused (stricter than `guardBrowserWrites`, which lets a request with neither through as a script's). A read must not come from another origin or site (`Sec-Fetch-Site` `cross-site` or `same-site`): another app on the same domain is another origin. Refusals are 403.
3. **A signed-in person.** One of:
   - the access layer's login: `Cf-Access-Authenticated-User-Email` on the request, which Cloudflare Access adds after its sign-in and the router passes through to `/_space/*`;
   - the package gateway's session: a ticket the Space issued to its owner ([app-packages.md](app-packages.md)), not one opened over a connection by another Space's operator, and not an app served from another Space (those are 404, as for Fix this);
   - on a direct site ([router.md](router.md#the-direct-origin), a name under `SPACE_DIRECT_DOMAIN`, which has no access layer): only when a request on loopback without a credential is already the operator (`SPACE_AUTH=external` and no `SPACE_API_TOKEN`); otherwise refused, whatever headers it carries.

   Without one, `config` says `enabled: false` and every other route is a 401. There is no owner switch like Fix this's: the manifest's `assistant:` is the opt-in, and the person's sign-in is the gate.
4. **The manifest.** The app declares an assistant and its agent exists, else 404.

The routes' policy in the route table is `self` ([auth.md](auth.md#access-policy)): the built-in sign-in's gate does not apply (an app hostname carries no panel session) and each route checks the above itself.

Who can reach them, by deployment:

| Deployment | Who | 
| --- | --- |
| Router behind Cloudflare Access on the app hostnames (`SPACE_AUTH=external` or `builtin`) | whoever the Access policy of that hostname lets in. With a policy wider than the owner, everyone it admits can chat with the agent and read the agent's sessions, the panel's too. |
| Router, an app hostname with no access layer (an Access bypass, or no Access) | nobody: no login header, 401. A client that sends `Cf-Access-Authenticated-User-Email` itself is believed if Cloudflare passes it on unchanged on such a hostname, which this Space does not verify (no check of the Access JWT). |
| Direct origin (`SPACE_DIRECT_DOMAIN`, loopback only) | the browser and programs on this machine, only on a Space where loopback without a credential is already the operator; nobody otherwise. |
| Package gateway (`SPACE_PACKAGE_PORT`) | the holder of a gateway session the owner opened from the panel; not a connected Space's operator, not an app of another Space. |
| An app on a peer | its own Space's routes on its own hostname; the hub forwards nothing on an app origin. |
| No router (an app on its port, a laptop without a domain) | nothing: `/_space/*` is the app's own path there, and the widget finds no config. |

A program on the machine that reaches the router's loopback port directly with an app's `Host` and a made-up login header passes as a signed-in person, as it passes Fix this; the router cannot tell it from the tunnel. A Space where local programs are not trusted needs an access check the Space verifies (the Access JWT) before it relies on this.

## Choices and options

The person picks a machine and a model once per app agent, not per conversation. The Space keeps the pick (`assistant_choices` in space.db, `src/space/assistant/store.ts`), so it follows the person across devices and the panel and the widget see the same one. A pick holds `machine` (`""` = the Space that answers, else a peer's name) and `model` (`""` = the agent's default there, else a `runtime/tier` value that machine offers); this machine with its default is no pick, and no row is kept.

`GET /api/assistant/options?app=<app>&agent=<agent>` answers, in one read:

- `machines`: every machine that has the agent, this one first, then the peers whose snapshot lists the same `app/agent`, in the hub's order. A peer that does not answer stays listed with `online: false` and the `reason` its last refresh failed. Each machine carries `runtime` (what a new chat starts on), `default` (what runs when nothing names a model: `model` when this machine can name it, `source` `manifest` when the agent's `runtime`/`model` or the app's `model.default` decided it, else `default`; a peer's default is its own to resolve and reads `default`), and `models`: the same `modelOptions` `GET /api/agents` lists for the agent (this machine's own, a peer's from its snapshot), each with `images`, whether a turn on it may carry pictures (`supportsChatImages` in `src/space/agents/api.ts`, for an interactive turn; a peer's runtime kind comes from its inventory, and without one it is `false`). An older peer that lists no options has `models: null`. The panel's hidden apps are not left out: an app's page still has its assistant.
- `choice`: the stored pick, or `null`.
- `effective`: what a new chat runs on now: `machine`, `runtime`, `model` (the value to send as the chat's `model`; `""` sends none) and `source`, what decided the model: `choice` (the pick), `manifest` or `default` (the machine's default). A pick of a machine alone runs there on its default. A stored pick that is no longer offered falls back and says so in `fallback: { machine, model, reason }`, `reason` one of `machine-gone` (no longer listed), `machine-offline`, `model-gone` (that machine does not offer it) or `model-unavailable` (offered, but not signed in or its machine offline); a machine that fails is replaced by the first one that answers (this one when it has the agent), a model that fails by the machine's default.

```json
{
  "ok": true, "app": "board", "agent": "analyst",
  "machines": [
    { "machine": "", "name": "mac", "local": true, "online": true, "runtime": "claude",
      "default": { "runtime": "claude", "model": "claude/advanced", "source": "manifest" },
      "models": [{ "value": "claude/basic", "runtime": "claude", "tier": "basic", "model": "haiku", "images": true }] },
    { "machine": "david", "name": "david", "local": false, "online": false, "reason": "connect ECONNREFUSED", "runtime": "codex",
      "default": { "runtime": "codex", "source": "default" },
      "models": [{ "value": "codex/basic", "runtime": "codex", "tier": "basic", "model": "gpt-6-luna", "images": true }] }
  ],
  "choice": { "machine": "david", "model": "codex/basic", "updatedAt": 1765700000000 },
  "effective": { "machine": "", "runtime": "claude", "model": "", "source": "manifest",
    "fallback": { "machine": "david", "model": "codex/basic", "reason": "machine-offline" } }
}
```

`PUT /api/assistant/choice` `{ app, agent, machine, model }` stores a pick (`null` or `""` for this machine or the default model; both clears it) and answers the options as `GET` does. The machine must be listed (an offline one may be picked; what is in effect falls back until it answers) and the model `""` or one of that machine's `models` that is not unavailable; anything else is 400, an agent no machine has 404.

Who may: the owner (the panel) reads and writes any agent's pick; an app's token (`SPACE_APP_TOKEN`) only its own app's agents', including through `SPACE_AGENT_CALLERS`, which reaches other agents' chats but not their picks; any other credential is refused (401 at the gate under built-in sign-in, else 403).

The panel's agent chat (`src/web/Chat.tsx`, `src/web/assistant-choice.ts`) reads the pick for the agent's group when it shows it and writes it on every model pick, on the machine shown: a pick made on one machine shows as the default on another. Its earlier pick in this browser (`chat-base-model:<agent id>` in `localStorage`, per machine) is used until the Space has answered, moved to the Space once when the Space has no pick (the shown machine's first), then removed. The permission menu (`chat-perm`), the machine last opened (`chat-machine:<agent>`) and the Claude model menu of an older peer's agent without options (`chat-model`) stay in the browser. The conversation widget's own pick (`chat_model_choices`, [chat.md](chat.md#model-choice)) is separate and retires with that widget.

## The widget

`src/web/assistant-widget/` is the assistant on the app's page. The page adds one line, and the Space serves the rest on the app's own origin:

```html
<script src="/_space/assistant.js" defer></script>
```

**What the person sees.** The page has one floating button, the shared dock's ([feedback.md](feedback.md#one-button-for-every-widget)). The assistant is its primary action (`assistant`, priority 100) and Fix this is the satellite. A click or ⌘J / Ctrl+J opens a drawer on the right, 420 px wide. Under 520 px it is a bottom sheet the height of the screen, with 16 px inputs and the safe areas kept. Esc closes it and focus goes back to where it was. On every app it has the same parts in the same places:

- **The header**: the agent's avatar and title, a new conversation, the list of past conversations, the dock's other actions as icons (Fix this), and close.
- **The context bar**: what the conversation knows about the page (below).
- **The messages**: the reply streams in with the panel's own pieces (tool rows, approvals, question cards, delegations, chat cards). A restored conversation folds its tool calls. Under a finished reply sit the page's `actions`, and a failed turn has a retry button.
- **The composer**, with these controls:
  - The draft is kept per app and scope (`space-assistant.draft.<app>[.<scope>]`).
  - Enter sends and Shift+Enter makes a new line; an IME composition is never sent. A message sent while a turn runs steers it, or waits until it ends.
  - Stop, and the presets as chips (a preset with `send` sends, else it fills the box).
  - The same four controls on every app:
    - **The machine and model chip** (`machine · runtime · tier`): opens one menu grouped by machine, this one first. An offline machine is greyed with its reason, and a model without pictures says so. A note says that a new machine or runtime starts a new conversation, and for another machine that it runs in that machine's copy of the app with that machine's data. A pick is written with `PUT /_space/assistant/choice`.
    - **Pictures** by +, paste or drop: 4 at most, 5 MiB each, 10 MiB together, PNG, JPEG, GIF or WebP. The + is off, with the reason, when the model takes no pictures.
    - **The microphone**: shown only when the speech status allows it and the page is a secure context. Press to start, press to stop. Live partials replace themselves at the caret and finals stay. Without an AudioWorklet, or with live speech unavailable, it records a clip and sends it to `speech/transcribe`.
    - **Send**.

Words follow the page's `<html lang>` (en, zh), as do the agent's title and the presets from the manifest's `i18n`. The colours follow its `data-theme` or `prefers-color-scheme`. The loader is about 15 KB (6 KB gzip). The drawer, `main.js`, is about 340 KB (107 KB gzip, two thirds of it React) and is fetched only on the first open.

**`window.SpaceAssistant`** is there as soon as the loader runs, before the Space has answered; calls made early are queued:

| Call | |
| --- | --- |
| `configure({ context?, actions? })` | `context({ scope, signal })` describes the page (below); `actions: [{ label, run(reply) }]` become buttons under each finished reply, `reply.text` its text. Later calls merge. |
| `open()`, `close()` | the drawer, through the dock |
| `mount(element)` | draws the assistant inside `element` instead of the drawer; the dock has no assistant action then. Also what `placement: inline` expects. |
| `setScope(scope)` | the page now shows another thing (a note, a board): the draft key and "Current page" follow |
| `refreshContext()` | the same scope changed; the context is read again for "Current page" |
| `offerSelection(text)` | offers selected text as a chip the person may attach |

The widget is never added in a frame or twice. With `config` `enabled: false` (also `reason: "sign-in"`) nothing is added and every call does nothing.

**The page context.** On the first turn of a new conversation the widget calls `context({ scope, signal })` once (it may be async). It sends the answer, `{ summary, items?, view?, more? }` ([panel.md](panel.md#page-context)), as the chat's `context`; with no `context()` it sends `{ summary: document.title }`. It never calls it again for that conversation's turns. If `context()` throws, nothing is sent, the text stays in the box and the reason shows. Before the first message, "Start without page context" sends none. Afterwards the bar reads "This conversation: <summary>", from the session's stored context on a restored one, and opens to the items and view.

After `setScope` or `refreshContext`, when the page differs from the conversation's, a "Current page: <summary>" line offers to attach it to the next message (`attach.items`) or to start a new conversation from it. A `selection` in the answer, or `offerSelection(text)`, shows as a chip that attaches only when clicked (`attach.selection`). Every message that carried something has a small mark (the transcript's `attached`).

On another machine the widget sends `machine=<name>` on every call of the conversation and only the context's `summary`; the bar says the page's items stay on this machine. The widget sends nothing that decides what runs: no permission, agent, system prompt or tools ([What the page may set](#what-the-page-may-set)).
