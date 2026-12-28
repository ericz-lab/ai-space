# The watch over the Space

ai-space looks after itself: every five minutes the Server looks at the apps' services, the scheduled tasks and backups, the machine it runs on and its peers. What keeps failing becomes a **problem**, which is notified once when it opens and once when it is over. Settings › Status shows the problems of every machine in one list, `space ops` prints them, and the built-in Operator looks into them. The code is `src/space/ops/`.

**Why it is built in.** This was an app of its own, Space Ops. Every machine needed it installed, it read over HTTP what the Server already holds, it kept each observation (85 MB in a month on one machine), and its notifications were off until someone found the switch. Inside the Server the watch needs no installation and no port, reads the state directly and writes only what changes.

What was left behind on purpose: the 3D machine room, incidents and repair notes entered by hand, stored diagnosis reports (a conversation with the Operator is one), and custom HTTP rules (a site outside the Space is watched by a task that calls it, which then counts like any task).

## What is watched

| Check id | A problem when | Over when |
|---|---|---|
| `service:<app>` | the health probe of an active app's service fails in 3 scans in a row | 2 good scans in a row |
| `task:<task id>` | the task failed 3 times in a row; ran a minute past its own timeout, or is over 3 minutes late to start (each in 2 scans); or was skipped 3 times without a reason and has not succeeded for a day | the next good run |
| the same, for a backup task | 2 failures in a row, or no good run within two periods and the task's timeout | the next good run |
| `host:cpu`, `host:memory`, `host:load` | 90% busy, 95% used, a 15-minute load average of twice the cores, in 3 scans in a row | 2 scans clear of the limit |
| `host:disk` | the disk that holds the workspace is 90% full | 2 scans clear of the limit |
| `peer:<name>` | the peer cannot be reached in 3 scans in a row; one that [may sleep](#keeping-it-quiet), after a day | 2 good scans in a row |

- Nothing is expected of a task that is turned off, of a paused or archived app, or of an app that starts on demand and is off. A problem whose subject goes away (the app uninstalled, the task turned off) closes without a notification.
- A source that cannot be read in one scan leaves its problems as they were: not knowing is neither a failure nor a recovery.
- A figure is clear of its limit 2 points below it, so a disk that hovers at 90% is one problem and not ten.
- A skip that prints a JSON object with a `reason` and no error is planned (a holiday, nothing new) and counts as good.

### This machine

CPU covers the time between two scans, so the first scan after a start has none. Memory leaves out what the system can take back: `MemAvailable` on Linux, `kern.memorystatus_level` on macOS. Elsewhere there is only an estimate, which counts caches as used; it is never a problem and the panel does not show it. Windows has no load average.

### Inspections

An app's `checks:` ([app-spec.md](app-spec.md#checks)) say what work it promises for the day. Each scan reads them, and the status page shows them as done, not due yet, not done, not today or unclear. They are never a problem: work not done yet is usually just not due.

## A Server that is down

The watch runs in the Server, so it cannot say that the Server itself is down. Peers do: each machine watches those it is a hub for. A single machine has nobody to tell; its unit restarts it ([supervision.md](supervision.md)).

Each machine's view travels in its peer snapshot (`ops`, [peers.md](peers.md)). When a peer has no channel for notifications, a machine that has one sends the peer's news with the peer's name in front, so one channel on the hub is enough for all of them. What a peer says about its own peers is not passed on. A peer that runs an older version sends no view; only whether it can be reached is watched.

## Notifications

One when a problem opens (`warn`) and one when it is over (`success`), through the Space's `default` channel and into the inbox; without a channel they are in the inbox only ([notify.md](notify.md)). More than three at once are sent as one message. A failing task is not announced here when `SPACE_NOTIFY_TASKS` or the task's own `notify` already does it; it is still listed.

### Keeping it quiet

- **Ignore a check:** it is still watched and listed, last and grey, and no longer notified. A peer's check ignored on the hub (`<peer>/<check>`) is ignored by the hub only.
- **A peer may sleep:** for a laptop. While it is away it is grey, and only a day out of reach is a problem.
- **All notifications off:** the switch on the status page, or `space ops set --notify off`.

The limits for disk, memory and CPU are set with `space ops set --disk 95`.

## The status page

Settings › Status starts with the problems (what, on which machine, since when, the error), then each machine with its CPU, memory and disk (a peer still on the older channel says so), then the day's inspections. **Ask the Operator** opens a new conversation with the problem in its box; nothing is sent until the person sends it.

## The agents

| Agent | Does |
|---|---|
| `space/operator` (Operator, 运维助手) | finds out how the Space is doing and why something fails; may run the commands that only read without asking, and repairs only when asked |
| `space/platform-engineer` (Platform Engineer, 平台工程师) | maintains ai-space itself: upgrades, backups and restores, the router, connections between machines, reviews of platform changes |

Their prompts and what they may run are in `src/space/ops/prompt.ts`; anything more follows the Space's permission level ([permissions.md](permissions.md)).

## Routes

| Route | Policy | Does |
|---|---|---|
| `GET /api/ops` | `app-read` | this machine's view, the settings, and `machines`: each peer with its health, whether it may sleep, and its view |
| `POST /api/ops/scan` | `owner` | looks now, then the same answer |
| `PATCH /api/ops/checks` | `owner` | `{ check, ignored?, sleeps? }`; `sleeps` for `peer:<name>` only |
| `PATCH /api/ops/settings` | `owner` | `{ notify?, diskPercent?, memoryPercent?, cpuPercent? }`, percentages from 50 to 100 |

A view (`OpsView` in `src/space/ops/types.ts`) holds `scannedAt` (absent until the first scan, a minute after the start), `watching`, `problems` (open), `recent` (over in the last week), `resources`, `inspections`, `backups` (whether a destination is set) and `outbound` (whether its news leaves the machine). A problem carries a `code` that clients word themselves and a `detail` in English for one they do not know. Instants are UTC ISO strings ([time.md](time.md)).

## Data

In space.db: `ops_problems` (one row per problem, at most one open per check, kept 90 days after it is over), `ops_marks` (ignored checks, peers that may sleep), `ops_settings` and `ops_relayed` (a peer's problems passed on and not over yet). The counts of scans in a row are in memory: a restart starts them again and leaves open problems open.
