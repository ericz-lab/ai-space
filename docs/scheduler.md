# Scheduler design

The scheduler is the Space-layer service for scheduled and event-driven tasks. Apps declare *when* something should run (a clock, an event another app publishes, or both) and *what* to run; ai-space keeps the clock, routes the events, executes the work, records every run, and exposes all of it through one API. Nothing is written to the system crontab. System cron or systemd only keeps the ai-space process alive.

## Goals and non-goals

Goals:

- One place to see every scheduled task across apps: schedule, last result, next run, history.
- Task definitions live next to the app code and are versioned with it.
- Apps written in any language can participate; the contract is an HTTP endpoint, a shell command, or a prompt file.
- Tasks can run on events as well as on the clock: an app publishes, tasks subscribe, ai-space coalesces. No broker.
- Survive restarts without losing schedules or silently skipping runs.
- Small enough to read in one sitting; no external queue or broker.

Non-goals:

- Sub-minute polling loops that need in-process state. Those stay inside the app.
- Distributed execution across machines. One scheduler serves the apps on its own machine.
- Workflow orchestration (step graphs, approvals). A task is one unit of work; "A finished, so run B" is an event, not a graph.

## Model

New task definitions follow [Time and timezone conventions](time.md#scheduling-and-calendar-arithmetic): declare an explicit cron zone and include `Z` or an offset in one-shot timestamps. The optional zone in the existing API remains a compatibility behavior, not the recommended default for new apps.

A task is a schedule and/or event triggers, a target, and bookkeeping state.

| Field | Meaning |
| --- | --- |
| `app`, `name` | Identity. Manifest tasks are keyed by the pair, so re-syncing is an upsert. |
| `schedule` | `at` (one ISO timestamp), `every` (fixed interval anchored to creation time), `cron` (5- or 6-field expression with optional IANA `tz`), or `manual` (no clock; only for a task with `triggers`). |
| `triggers` | Event triggers, see [Event triggers](#event-triggers): `event` (`<app>/<event>` or `<app>/*`), optional `filter` on the event's data, optional `debounce` and `maxWait`. |
| `target` | `http` (request to an app endpoint), `command` (shell in the app directory), or `agent` (one of the space's runtimes fed a prompt file). |
| `timeoutMs` | Hard limit per run. Past it the request is aborted or the process tree is killed. Default 10 minutes. |
| `enabled`, `overrides` | The manifest value and the operator's overrides (`enabled`, `schedule`). Overrides survive re-sync. |
| `source` | `manifest` or `api`. |
| `orphaned` | A manifest task that disappeared from its manifest, or any task of an app that was uninstalled. Kept for history, never runs. |
| `state` | `nextRunAt`, `runningAt` (with `runningTrigger` and `runningEvents`), `lastRunAt`, `lastStatus`, `lastError`, `lastDurationMs`, `consecutiveErrors`, and `pending` (queued event ids and when they are due). |

Effective values: a task runs when `overrides.enabled ?? enabled` is true and it is not orphaned, on `overrides.schedule ?? schedule`.

Every execution produces a run record: start, end, status (`ok`, `error`, `skipped`), error text, the first few kilobytes of output, what started it (`trigger`: `schedule`, `manual` or `event`) and the ids of the events it carried. The store keeps the latest 500 runs per task.

## Storage

One SQLite file, `<workspace>/data/space.db`, with a `tasks` table (indexed identity columns plus JSON blobs for schedule, target, triggers, overrides, state), a `runs` table and an `events` table (published events, kept for `SPACE_EVENTS_RETENTION_DAYS`, default 30, at most 50 000 rows). Ticks write only the state blob. Schema migrations follow the additive rule: new nullable columns only, applied on open.

## Engine

The engine is a single timer plus an in-flight set.

1. **Arm.** After every change the timer is pointed at the earliest `nextRunAt` among enabled, non-running tasks. The delay is clamped to 60 seconds so the loop recovers quickly after a process suspend or a wall-clock jump.
2. **Tick.** Load tasks. Clear `runningAt` markers older than two hours that no in-flight run owns. Give every enabled task without a `nextRunAt` one. A task is due when its `nextRunAt` or its pending events' due time has passed; launch due tasks in that order until the concurrency limit is reached. Re-arm.
3. **Run.** Mark `runningAt`, take the pending events along and clear them, persist, execute the target with an `AbortSignal` that fires at `timeoutMs`. The tick does not wait for the run.
4. **Finish.** Write state and the run record, compute the next `nextRunAt`, re-tick so a waiting task can take the freed slot.

Rules the engine enforces:

- **No overlap.** A task with `runningAt` set is never launched again. A manual run of a running task is refused.
- **HTTP connections are per run.** Each HTTP job opens a fresh connection so a busy app cannot reject it on an expired pooled connection. A dropped POST is not automatically replayed: it may already have performed work. A refused connection to this machine (`127.0.0.1`, `localhost`, `[::1]`) is different: no request left, so it is tried again every 250 ms for up to 30 s (within the task's timeout), which covers a service that was just started or is restarting for a deploy. After that the run fails with "nothing listening at <host>:<port>".
- **Timeouts are real.** HTTP requests wait until the task's `timeoutMs`, with Bun's connection idle timeout disabled so a quiet long-running job is not reported as failed early. Aborting the request does not terminate work inside the app: the app must enforce its own execution deadline. Commands and agents start in their own process group where `setsid` exists (elsewhere, as on macOS, the child and every descendant `ps` lists) and the whole tree is killed; after that the engine stops waiting on their pipes so an orphaned grandchild cannot hold a slot.
- **Errors back off.** Consecutive failures push the next run to at least 30 s, 1 m, 5 m, 15 m, then 60 m after the failure, never earlier than the natural next slot. Success resets the counter. An `at` task has no next slot, so a failed one is tried again after the same waits (30 s, 1 m, 5 m, 15 m), five runs in all; make it safe to repeat, as an event's run is. A successful run, by hand too, ends that.
- **Missed runs execute.** A tick that finds nothing due only fills in missing `nextRunAt` values. It never advances a past-due value, so a run that was missed while the process was down or busy executes instead of being skipped. Nor does a run started by hand or by an event: a slot that comes due while it is going runs after it.
- **First run.** An `every` task that has never run runs as soon as it is created or enabled, so a new app's sync runs its interval tasks at once, in the moment its service is being started (the refused-connection grace above lets an `http` task wait for it). An `every` task that has run before and is re-enabled waits for its next interval slot instead. `cron` and `at` wait for their natural moment; `manual` never has one.
- **Events coalesce.** A burst of matching events, or events arriving while the task runs, produce one more run, never one per event.
- **Restart.** On start, stale `runningAt` markers are cleared, past-due tasks are due immediately, and the manifest sync is idempotent.

Concurrency is a single limit for the whole scheduler (`SPACE_MAX_CONCURRENCY`, default 2). A slow task holds a slot for its whole duration, so size the limit to the number of long-running tasks that may overlap, not to CPU count.

## Targets

| Kind | What ai-space does | What the app provides |
| --- | --- | --- |
| `http` | Sends the request with interpolated url, headers and body. Any 2xx is `ok`. A 2xx JSON body of `{ "status": "ok" \| "error" \| "skipped", "error"?: string }` overrides that verdict. | An endpoint on `127.0.0.1` that does one round of work and reports honestly. |
| `command` | Runs `sh -c <command>` with the app directory as cwd and the app's `.env` merged into the environment. Non-zero exit is an error. | A command that does one round of work and exits. |
| `agent` | Runs the named runtime ([runtimes.md](runtimes.md); `claude` by default) in the app directory and feeds the prompt file on stdin. Read-only by default (the headless CLI refuses tools that write); `permissionMode` (`acceptEdits`, `bypassPermissions`, `plan`) and `tools` (auto-approved, as `--allowedTools` takes them) come from the manifest. A runtime that takes its tools from its own profile (dsh) refuses a task that sets either. | A prompt file, and that runtime configured on the space. |

`${VAR}` and `${VAR:-default}` placeholders in http urls, headers, string bodies and command strings resolve from the scheduler's own environment (`<workspace>/.env`), then the app's `.env` and `space.env` on top, and `PORT` set to the app's `service.port` when it declares one (so `http://127.0.0.1:${PORT}/jobs/refresh` reaches the app's own service; command tasks get `PORT` in their environment too). This keeps secrets and machine-specific paths out of manifests. Inside a command, shell variables are written as `$VAR` so the shell, not the scheduler, expands them.

The verdict protocol matters for apps with an internal on/off switch: an app can answer `skipped` with a reason instead of failing, and the scheduler records it without counting it as an error.

## Event triggers

A task can run because something happened rather than because it is time. An app publishes an event; every enabled task whose `triggers` match runs once with the event as its payload. The scheduler engine is unchanged: an event is one more reason a task becomes due.

### Declaring

```yaml
tasks:
  - name: curate
    schedule: "30 14 * * *"                  # optional: a daily sweep as the safety net
    timezone: Asia/Shanghai
    triggers:
      - event: feed/item.added               # <app>/<event>; <app>/* matches every event of that app
        filter: { channel: [news, markets] } # top-level data fields, string equality; a list means any of
        debounce: 15m                        # quiet period after the last matching event; default 0
        maxWait: 1h                          # run at the latest this long after the first queued event; default 2 x debounce
    run:
      agent: { runtime: claude, prompt: prompts/curate.md }
```

`triggers` is a list, or a single event name. A task with `triggers` and no time form gets `schedule: { kind: manual }`: it runs on events and on `POST /api/tasks/:id/run`, never on a clock. A task needs at least one of the two. The key is `triggers` rather than `on` for the same reason notify uses `when`: YAML 1.1 reads a bare `on` as true.

### Publishing

```
POST /api/events
Authorization: Bearer <SPACE_APP_TOKEN>
{ "name": "item.added", "data": { "id": 42, "channel": "news" } }
```

The publishing app comes from the token, and the event is stored as `<app>/<name>`; an app cannot publish under another app's name. The operator token (`SPACE_API_TOKEN`) is also accepted and then requires `app` in the body, for the CLI and for tests. `data` is a JSON object of at most 64 KB. The response is `202` with the stored event and the tasks it reached (`matched`). A command task already has `SPACE_API_URL` and `SPACE_APP_TOKEN` in its environment, so the last line of a pipeline is one `curl`.

Tasks run locally on the machine that defines them, while a hub mirrors local events published on its peers (`peer: <name>`) and dispatches them to matching tasks on the hub ([events.md](events.md#across-machines-peers)).

### Delivery

- **Match.** Name first (exact, or `<app>/*`), then every `filter` field against the event's top-level `data` by string equality. No expressions; an app that needs more publishes a more specific event.
- **Queue, do not run.** A match adds the event to the task's `state.pending` and sets its due time to now plus the trigger's `debounce` (the longest one, when several triggers match). Another matching event before that restarts the quiet period, but never past the first queued event plus the trigger's `maxWait` (default twice the `debounce`; with several triggers, the longest). So the run starts at the earlier of *last event + debounce* and *first queued event + maxWait*, and a steady stream of events, each inside the quiet period of the one before, still gets its run. `maxWait` needs a `debounce` and cannot be shorter than it; the deadline is kept in `state.pending.deadlineAt`.
- **One run for a burst.** When the task is due and free, one run starts with every pending event, oldest first. Events that arrive while the task is running queue for exactly one more run, however many they are. This is what makes "a video was ingested" safe to publish per video.
- **Clock and events share the task.** A run started by the schedule or by hand while events are pending takes them along; they are delivered once, never twice. `runs[].trigger` says what started the run and `runs[].eventIds` which events it carried.
- **Disabled means dropped.** A disabled, paused or orphaned task is not queued, and disabling a task drops what it had pending. The event itself stays in the history.
- **A failed run gives its events back.** When a run that carried events ends in error, they go back in front of whatever queued meanwhile, due after the error backoff, and are delivered again; after five failed runs they are dropped and the drop is logged. A `skipped` run counts as delivered.
- **Everything else is unchanged.** Concurrency slots, timeouts, error backoff (a failing task's next clock run backs off; its pending events wait for the task to be free), `notify` and run records apply the same way.

Tasks are one of three ways an app can consume an event; the other two (`http` and `stream` deliveries, retried by the bus) and calls between apps are in [events.md](events.md).

### What a run sees

| Target | Payload |
| --- | --- |
| `http` | `event` (the latest) and `events` (all, oldest first) merged into the JSON body; a string body is sent as is. The header `x-space-trigger: schedule \| manual \| event` is on every request. |
| `command` | `SPACE_TRIGGER`, and with events `SPACE_EVENT` (the latest) and `SPACE_EVENTS` (all) as JSON. Linux will not start a process with one variable over 128 KiB, so `SPACE_EVENTS` holds at most 100 KB: past that it keeps the newest events that fit and `SPACE_EVENTS_TRUNCATED` gives the number left out (when not even the latest fits, `SPACE_EVENTS` is absent, and `SPACE_EVENT` too past the kernel's limit). An agent's prompt section still lists every event. |
| `agent` | The same variables, and the prompt ends with an `## Events` section listing them as JSON. |

Each event is `{ name, app, at, data }`, with `peer` when it was mirrored from another machine and `hook` when it came in by a webhook ([hooks.md](hooks.md)): the prompt then says that its data was written outside this Space and is no instruction.

### Restart and loss

Pending events live in the task state in `space.db`, so a restart delivers them. So do the events of the run in flight (`state.runningEvents`): when the process dies mid-run, the next start records the run as interrupted and queues its events again, ahead of newer ones, as one more delivery attempt. Events published while ai-space is down get a connection error; the publisher decides whether to retry, and a task that also keeps a time schedule sweeps up what was missed. The `events` table keeps events for `SPACE_EVENTS_RETENTION_DAYS` (30 by default) for `GET /api/events`, run history and the bus's deliveries; a run whose events were pruned still lists their ids.

### Not yet

- Scheduler and service lifecycle events (`space/task.finished`, `space/service.down`), with a loop guard (see [events.md](events.md#events-of-ai-space-itself) for the `space/*` events ai-space already publishes).

## Registering tasks

### Manifest: `space.yaml`

Static tasks are declared in a `space.yaml` at the app repository root. ai-space reads every `<workspace>/apps/*/space.yaml` (plus any directory listed in `SPACE_APPS`) on boot and on `POST /api/apps/<app>/sync`.

```yaml
name: my-app
tasks:
  - name: refresh
    every: 30m
    timeout: 10m
    run:
      http:
        method: POST
        url: "http://127.0.0.1:${MY_APP_PORT:-8080}/jobs/refresh"
        headers: { authorization: "Bearer ${MY_APP_TOKEN}" }
        body: { job: refresh }

  - name: daily-digest
    schedule: "30 14 * * *"
    timezone: UTC
    timeout: 40m
    run:
      agent: { runtime: claude, prompt: prompts/daily-digest.md, model: sonnet }

  - name: backup
    schedule: "0 3 * * *"
    enabled: false
    run:
      command: "${MY_APP_PYTHON:-python3} scripts/backup.py"

  - name: index
    triggers: [{ event: feed/item.added, debounce: 5m }]
    run:
      http: { method: POST, url: "http://127.0.0.1:${MY_APP_PORT:-8080}/jobs/index" }
```

Rules:

- At most one of `at` / `every` / `schedule`, and/or `triggers`; a task needs at least one of the two. Exactly one of `run.http` / `run.command` / `run.agent`. Durations accept `30s`, `10m`, `6h`, `1d`.
- An optional `notify: { when: [error, ok, recover, skipped], channel }` (or `notify: true` for `when: [error]`) makes the notify service report the task's outcomes; see [notify.md](notify.md). Independently, `SPACE_NOTIFY_TASKS=<channel>` reports every task that fails three times in a row.
- Sync is idempotent. A new task is created, a changed one updated, a missing one marked orphaned. A schedule change resets `nextRunAt`.
- Operator overrides set through the API are kept across re-sync. Clear one by patching it to `null`.
- A manifest that fails to parse rejects the whole app. Nothing partially applies.
- Manifest tasks cannot be deleted through the API; remove them from the manifest and re-sync. Orphaned tasks can be deleted.

### API: dynamic tasks

Tasks created through `POST /api/tasks` have `source: api`. They follow the same engine rules and can be edited or deleted freely. This is the path for tasks an agent creates during a conversation, such as a one-shot reminder with an `at` schedule; one whose time is already past is refused with 400, on `PATCH` too (a manifest may keep such a task: it does not run). The body takes `triggers` in the manifest shape, and may omit `schedule` when it has them.

An API task belongs to the app it names. When that app is uninstalled, or its directory is gone at boot or at a workspace sync, the task becomes orphaned with the app's manifest tasks: it stops, keeps its run history, and can be deleted. When the app is back and active (reinstalled, or its directory returned), its orphaned API tasks run again like its manifest tasks do: same id, same schedule, still off where they were off, and a one-shot whose moment passed meanwhile does not run. A task whose `app` names no app of the workspace is left alone.

## API

Listens on `SPACE_HOST:SPACE_PORT` (default `127.0.0.1:8700`). Mutating routes require `Authorization: Bearer $SPACE_API_TOKEN` when the token is set.

```
GET    /healthz
GET    /api/tasks                 effective view of every task, with state
POST   /api/tasks                 { app, name, schedule?, triggers?, target, description?, timeoutMs?, enabled? }
GET    /api/tasks/:id
PATCH  /api/tasks/:id             { enabled?, schedule?, model? }   null clears a manifest override
DELETE /api/tasks/:id             API tasks and orphaned manifest tasks only; a run in flight is stopped
POST   /api/tasks/:id/run         force a run now (202, or 409 when already running; an orphaned task is refused, 400)
GET    /api/tasks/:id/runs?limit  history, newest first, each with trigger and eventIds
POST   /api/events                publish { name, data? }; app token, or operator token plus app (202)
GET    /api/events?limit&name&app recent events, newest first
POST   /api/apps/sync             discover every app directory and re-read each space.yaml (registers new apps, forgets the ones whose directory is gone: `gone`)
POST   /api/apps/:app/sync        re-read the app's space.yaml
```

## Workspace and deployment

Everything lives under the workspace (`~/.ai-space` by default, `SPACE_HOME` to override): `core/` for this code, `apps/` for app checkouts, `app-src/` for app source checkouts during development, `repos/` for the bare repositories a `git push` deploys through (`repos/<name>.git`, each with a `post-receive` hook; only on a machine that takes pushes), `data/` for SQLite and per-app data, `logs/`, and `.env`. The workspace is created on first boot or by `bun run init`.

ai-space runs as a background service installed by `space service install` (a user-level systemd unit on Linux, a LaunchAgent on macOS, or a Windows Task Scheduler task; `deploy/ai-space.service` and `deploy/install.sh` also remain for Linux installs). Apps that need a long-running process run under their own unit, and the scheduler reaches them over `127.0.0.1`. A bare-repo `post-receive` hook (`deploy/post-receive`, installed in `<workspace>/repos/ai-space.git`) turns `git push <host> main` into checkout, install and restart.

## Stopping and restarting

A restart is the most common way for work to vanish, because every deploy, every app install
that changes the workspace `.env`, and every operator `systemctl restart` is one. The shutdown
is therefore a drain, not a stop:

1. The clock stops and no new run is launched, not even when a run ends and frees a slot; the bus,
   notify and peers stop too.
2. The runs in flight, and the model calls apps are blocked on (`POST /api/model/run`), get
   `SPACE_DRAIN_SECONDS` (300 by default) to finish. The HTTP server keeps serving while they do,
   because a command task in flight may still be calling back into the space.
3. Whatever is still going then is aborted: the run lands in the history as an `interrupted: …`
   failure (not a timeout, and without counting toward the error backoff) and the model call in
   the ledger as interrupted. The task keeps the slot the run was serving, so, as after a crash,
   it is due again and runs at the next start (up to the third time in a row, below). Nothing disappears silently.

Two unit settings have to agree with this, and `deploy/ai-space.service` sets both:

- `KillMode=mixed`, so only the main process is signalled. The default (`control-group`) sends
  SIGTERM to every child the moment the restart begins — the `ssh`, `bun` and `python` processes
  that *are* the runs — which kills exactly the work the drain exists to save.
- `TimeoutStopSec` above `SPACE_DRAIN_SECONDS`, or systemd SIGKILLs the process mid-drain.

Why five minutes: a drain returns as soon as the work is done, and on this space nothing is in
flight 88% of the time, so the window costs nothing on a normal deploy. It only decides how much
of the tail survives. Measured over 18 days of run history and 9,000 model calls: task runs are
p95 97s and p99 191s, model calls p99 80s with an app's long-form calls averaging four minutes.
A deploy waits longer than a minute about 3% of the time and longer than five about 0.4%.

A run the process could not finish at all (SIGKILL, power loss) is recorded on the next start:
the stale `runningAt` marker becomes a run with `interrupted: …` as its error, so the history
shows it and a task with `notify: { when: [error] }` reports it. It does not count towards the
error backoff — the run did not fail, it was cut off — and the task stays due, so it runs again. The events it carried go back into `pending` and ride on that run.

A run that is cut off every time may be what takes the process down (it eats the memory, or it restarts
the service), and would start again with each start. So a slot's run cut off three times in a row, by a
crash or at the drain's end, counts as a streak of three failures (`consecutiveErrors`): the task waits
for its next slot, no earlier than the backoff, and the alarm of three failures in a row goes out
([notify.md](notify.md), [ops.md](ops.md)). `state.interrupted` keeps the count for the slot; a run that
ends by itself clears it. A run by hand or by an event serves no slot and is not counted.

## Migrating an app

1. Add a `space.yaml` next to the app code. For each crontab entry, the `command` is usually the same line the crontab ran; for each in-process poller, expose one trigger endpoint and use an `http` target with the poller's interval.
2. Give the app a switch that disables its internal timers when the scheduler is in charge, and have the trigger endpoint answer `skipped` for anything the app has switched off locally.
3. Check the app out under `<workspace>/apps/<name>`, restart ai-space or call the sync endpoint, and remove the crontab entries once the first runs show up in `/api/tasks`.

What stays in the app: polling loops faster than a few minutes, loops that depend on in-memory state, and long-lived connections. Those are not scheduled tasks.

## Failure modes considered

| Situation | Behaviour |
| --- | --- |
| Process restarts mid-run | The run gets the drain's grace to finish; past it, it is aborted and recorded as interrupted. A run killed outright is recorded as interrupted on the next start, and the task is due again and runs once. Cut off three times in a row in one slot, it counts as failed: backoff and the usual alarm. An app that is still busy with the previous round answers `skipped`. |
| Target hangs forever | Aborted or killed at `timeoutMs`; recorded as an error; backoff applies. |
| Target fails repeatedly | Backoff grows to one hour; the task keeps its natural schedule otherwise. |
| Clock jumps forward | Timer fires within 60 s; every past-due task runs once. |
| More due tasks than slots | Earlier `nextRunAt` goes first; the rest wait and run as slots free up. |
| Manifest edited with a typo | Whole app rejected with a message; existing tasks untouched. |
| App down | `http` targets fail with a connection error and back off; one on this machine first waits up to 30 s for the service to listen. |
| Fifty events in a minute for one task | One run (after the debounce) with all fifty; anything published during it makes one more run. |
| An event every ten minutes for a task with `debounce: 2h` | The quiet period never passes; the run starts `maxWait` (default 4h) after the first queued event and carries all of them. |
| Event for a task that is disabled | Not queued; `matched` is empty. The event is still in `GET /api/events`. |
| Publisher calls while ai-space is restarting | Connection refused; nothing stored. The publisher retries or the task's clock catches up. |
| Task fails with events aboard | The events are queued again, due after the backoff; five failed runs and they are dropped (logged). |

## Model selection in the task panel

Motivation: an operator should be able to preserve a task's capability tier and change its provider without editing app code. The task detail panel now offers configured runtime/tier choices and a reset to the declared default. Changes affect the next scheduled, manual or event-triggered run; an in-flight run retains its choice. Overrides live in `tasks.overrides.model` and survive manifest sync and restart.

Use the four tiers from [runtimes.md](runtimes.md#capability-tiers): `basic` (Haiku/Luna), `junior` (Sonnet/Terra), `intermediate` (Opus/Sol), and `advanced` (Fable/Astra). Migrate a previous Sonnet task to junior and an Opus task to intermediate, not to basic.

Agent tasks support model selection directly. Only runtimes with the `agent` capability are offered for them (Claude Code, DeepSeek Harness, Codex CLI and Antigravity CLI (`agy`); see [runtimes.md](runtimes.md)). Agent tier aliases are resolved before starting the CLI, and the model ledger records the actual runtime and concrete model. When the app's daily budget, or the Space's, is used up, an agent task fails before its runtime starts, with the budget's words as its error and a ledger row of its own ([model.md](model.md#budgets)).

HTTP and command tasks explicitly opt in by declaring a task-level `model` in `space.yaml`. This is a contract: the app must consume the selected model, not merely declare the field. The parser stores the default in `target.model` (API-created tasks set that field directly):

```yaml
tasks:
  - name: summarize
    every: 1h
    model: codex/junior
    run:
      http:
        url: http://127.0.0.1:8799/space/run
        body: { task: summarize }
```

HTTP runs carry `x-space-model: codex/junior`; command runs receive `SPACE_TASK_MODEL=codex/junior`. The app forwards this choice as `model` to `POST /api/model/run`. For a shared HTTP server, keep the value in a request-local context (for example, AsyncLocalStorage), never in `process.env` or a global variable: two tasks of one app may run simultaneously with different models. Apply it only after the app's normal authentication check. Calls outside a scheduler run retain their app defaults. A task without this contract shows as unsupported in the panel instead of accepting a setting that would be ignored.

API:

- `GET /api/tasks/models` lists runtime/tier options and their concrete model IDs and capabilities.
- `PATCH /api/tasks/:id` accepts `{ "model": "codex/intermediate" }` or `{ "model": null }` alongside existing fields, with the operator bearer token.
- On a hub the Tasks page also lists each peer's tasks under the peer's name; the list, the runs, the options and this change are forwarded to the peer (`/api/peers/:peer/tasks…`, [peers.md](peers.md)), so the options are the peer's own.
- `PATCH /api/panel/tasks/:id/model` accepts only that model field, requires a matching Origin and JSON content type, and uses the panel's access perimeter like terminal/chat. It cannot edit schedules, commands or enabled state and never exposes the operator token to the browser.
- Task views include the effective `model`, `modelSelectable`, and `base.model`. Unknown runtimes and incompatible capabilities are rejected on save. A concrete model may still be unavailable to an account; execution then fails explicitly, without a fallback to another tier.

### Agent business verification

An agent target may set `verify: bun run verify-task` (inside `run.agent` in a manifest).
After the runtime succeeds, Space runs this app-owned command in the same directory and environment,
with the untruncated final answer on stdin and the same cancellation/timeout budget.
Nonzero exit, a missing verifier or timeout makes the task fail even if the agent exited successfully.
The agent and verifier receive `SPACE_AGENT_VERIFICATION=1`; apps can use it to tag task-owned drafts.
The verifier should check a structured final report and actual persisted outcomes, allowing a valid
no-work result but rejecting unfinished work. Existing targets without `verify` are unchanged.
Failed event-triggered runs use the existing bounded event redelivery (five total attempts with
backoff). Apps must reuse existing work on redelivery; manual runs without events are not auto-replayed.
