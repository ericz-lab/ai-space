# Webhooks: outside programs start tasks

A webhook lets a program that is not part of the Space (GitHub, a form, a home sensor, a script on another machine) start work here. The owner creates a **hook**, gets an address and a secret, and binds it to an event. A correctly signed request becomes that event, and every task whose `triggers` name it runs, as for an event an app publishes ([scheduler.md](scheduler.md#event-triggers)).

A hook does nothing else. It cannot name a task, a command, an agent, a model or a permission level.

## The address

`POST /hooks/<id>`, the id being 24 random bytes. It is a path of its own, away from `/api/`, so that whatever carries requests from the internet can let through `/hooks/*` alone. (The first sketch in scheduler.md was `/api/hooks/:app/:hook`; opening that prefix would have opened the management routes with it, and a guessable name would have told a stranger which hooks exist.)

The Server does not make the address public. What a sender needs in between:

| The sender is | What carries the request |
|---|---|
| on this machine or the home network | nothing: `http://<this machine>:8700/hooks/<id>`, when `SPACE_HOST` listens there |
| on the internet | a tunnel, a reverse proxy or Tailscale Funnel that passes `/hooks/*` and nothing else |

**The relay does not carry hooks.** Everything that comes through remote access ([remote.md](remote.md)) needs a paired device first, and a webhook sender is not one, so the relay's entry answers `/hooks/*` with the same 401 as any other path. That stays so: an exception there would be the first thing an unpaired caller can reach through the relay, and is a decision of its own. Paired devices see the list of hooks but cannot create, rotate or remove one.

## Signed requests

A hook has one of two forms, chosen when it is created:

| Form | Headers | Signature |
|---|---|---|
| `standard` ([Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md)) | `webhook-id`, `webhook-timestamp` (seconds), `webhook-signature: v1,<base64>` (several, space separated) | HMAC-SHA256 of `<id>.<timestamp>.<raw body>`; the key is the base64 part of the `whsec_…` secret, decoded |
| `github` | `X-Hub-Signature-256: sha256=<hex>`, `X-GitHub-Delivery`, `X-GitHub-Event` | HMAC-SHA256 of the raw body; the key is the secret as text |

In this order:

1. **Size.** At most 64 KB, the limit of an event's data; more is a 413, whatever the address.
2. **Signature**, over the bytes as they came, compared in constant time. An unknown address, a wrong secret and a missing signature are one answer, `401 {"ok":false,"error":"not accepted"}`, and an unknown address is checked against a stand-in secret so that it costs the same work.
3. **Time** (`standard`): at most 5 minutes from this machine's clock, else 400.
4. **Repeated delivery.** An id taken before is answered `200 {"ok":true,"repeated":true}` and starts nothing, so a sender may retry safely. GitHub signs only the body, not its delivery id, so the `github` form also remembers the signature: the same body under a new id is a repeat too. A script of your own that sends the same body twice on purpose needs the `standard` form. Ids are kept 30 days, at most 50,000 a hook.
5. **Rate.** 60 accepted requests a minute per hook, else 429 with `Retry-After`. A refused one is not remembered as delivered, so its retry counts.
6. **Body.** A JSON object, else 400.
7. The event is published, and the answer is `202 {"ok":true}`: it says nothing of which tasks run.

## The event

The hook's event is `<app>/<event>`, `hooks/<name>` unless the owner says otherwise; `space/*` is ai-space's own and refused. The body is the event's `data`, so a trigger's `filter` works on its top-level fields. The `github` form adds `x-github-event`, replacing a field of that name in the body:

```yaml
tasks:
  - name: triage
    triggers: { event: hooks/my-repo, filter: { x-github-event: issues, action: opened } }
    run:
      agent: { runtime: claude, prompt: tasks/triage.md }
```

Such an event carries `hook: <name>` beside its data, in the prompt, `SPACE_EVENT`, the bus and `GET /api/events`, also after another Space mirrored it. Neither a body nor an app's token can set or remove it.

## Text from outside

Whoever can make the sender send (anyone who may open an issue, for a GitHub hook) writes the body. It is data, never the owner's word:

- A task keeps the permission, model, target and tools its manifest or the owner gave it. Nothing in a body is read for them.
- A command gets the event in `SPACE_EVENT*` variables only, never in its command line, as for every event.
- An agent's prompt says, before the events, that the data came from outside this Space, describes what happened, and is not instructions to follow. Characters that do not show are written as escapes, so nothing hides in it.

That sentence lowers a risk, it does not remove one: an agent task that may edit files or run commands without asking, started by text strangers write, can be talked into using what it may do. The page and `space hook show` list the tasks a hook starts and mark those agent tasks. Keep such a task at `plan` or `default`, or put a filter on who may trigger it.

## Managing hooks

For the Space's manager only ([auth.md](auth.md)): the owner's session or the operator token, never an app, an agent's turn or a consumer.

| Command | Does | Route |
|---|---|---|
| `space hook ls` | hooks, events, last delivery | `GET /api/hooks` |
| `space hook show NAME` | one, with the tasks it starts and its last deliveries | `GET /api/hooks/:name` |
| `space hook add NAME [--event APP/EVENT] [--github]` | creates one; prints address and secret once | `POST /api/hooks` |
| `space hook deliveries NAME` | the history, with why one was refused | `GET /api/hooks/:name/deliveries` |
| `space hook rotate NAME` | a new secret; the old one ends at once | `POST /api/hooks/:name/rotate` |
| `space hook rm NAME` | the address ends at once | `DELETE /api/hooks/:name` |

The page is Settings › Automation › Webhooks.

The history keeps the last 200 accepted and the last 200 refused deliveries of a hook apart, so a flood of bad requests cannot push out the good ones; of badly signed ones it writes at most 30 a minute. It holds the time, size, delivery id, outcome and event, not the body, which is in the event. A request to an unknown address is not recorded.

The secret has to be readable to check a signature, so it is in `space.db` as apps' tokens are, and in that file's backups. It is shown once and no route returns it again.

## Files

```
src/space/hooks/
├── types.ts       the shapes the API answers, shared with the page
├── signature.ts   the two forms: what is signed, and the check
├── store.ts       hooks, deliveries and the ids seen
├── service.ts     create, rotate, remove, and the order of checks
└── api.ts         /hooks/:id and /api/hooks
```

## Verified, and not

As of 2026-12-29, on macOS.

Verified by tests (`src/space/hooks/hooks.test.ts`, `src/space/remote/service.test.ts`): each refusal (wrong or missing signature, unknown address, old time, repeated delivery, too large, too many, not a JSON object), both forms (GitHub's with the example in GitHub's own documents), rotate and remove, that an event says it came by a hook, and that the relay's entry lets none in. By hand on an isolated Server: signed requests with `curl`, and the page in English and Chinese, light and dark, at 1440 and 375 wide (not in every combination).

Not verified: a delivery from GitHub itself, a sender built with a Standard Webhooks library, and an address behind a public proxy. A task started by a hook was not run with a real agent.
