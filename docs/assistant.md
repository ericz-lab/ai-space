# The assistant

One entry for every app's assistant: a chat with the app's own agent (`/api/agents/<app>/<agent>/*`), the same in the panel's agent chat and, later, in the assistant widget on the app's page. This page holds the part both share today: which machine and which model a chat runs on.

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
