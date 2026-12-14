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
