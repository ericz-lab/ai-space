# Roadmap: what a space still owes an operating system

Status: a standing comparison, not a commitment. ai-space is the system a set of apps and agents
live in, so the useful question is not "what feature is next" but "what does an operating system
give the programs on it that a space does not give its apps yet". This document holds that
comparison and the order the gaps are worth closing in. It is rewritten when a row changes, and
the reasoning in each row matters more than its verdict.

The analogy is a tool, not a goal. A space is not a kernel and does not want to be one: apps are
ordinary processes, storage is SQLite and object storage, and the network is HTTP on loopback.
What the comparison is good for is noticing when two apps have solved something privately that
the system should have solved once — the way three hand-written point-to-point contracts turned
out to be an event bus.

## The comparison

| Concept | In a space today | What is missing |
| --- | --- | --- |
| **init, process management** | Yes, opt-in per machine: under `SPACE_SUPERVISOR=space` the space writes a user unit per app and starts, restarts, stops and removes it with the manifest ([supervision.md](supervision.md)). Under `operator` (the default when unset), the operator's units as before; `setup` offers `space` on a fresh machine, and `space app supervise` hands an app over from the operator's unit with a rollback ([supervision.md](supervision.md#hand-over)). | Memory and CPU limits, ordering between apps, and the machines still on `operator`. |
| **Process lifecycle, graceful stop** | The space drains its own work on SIGTERM ([scheduler.md](scheduler.md#stopping-and-restarting)); a supervised app gets SIGTERM and 30 seconds from its unit. | An app's own drain: what the app does with the SIGTERM is still up to the app. |
| **cron, scheduling** | Yes: interval, cron and one-shot schedules, event triggers, http/command/agent targets, run history, backoff ([scheduler.md](scheduler.md)). | A global queue: priorities, a per-app concurrency limit, backpressure. Today one global limit decides who runs, in due-time order. |
| **IPC, message bus** | Yes: events with persisted, retried http and stream deliveries, calls between apps, mirroring across peers ([events.md](events.md)). | Finer permissions on a delivery, versioned contracts. |
| **System calls, intents** | Yes: an app declares `events:` and `provides:` in its manifest, the catalogue reaches agents and the panel ([events.md](events.md#catalogue)). A start on system-wide verbs: the command box and the Shortcuts window run one action catalogue (built-in actions, app capabilities, tasks) from typed sentences ([shortcuts.md](shortcuts.md)). | Verbs an agent can invoke anywhere as well as a person, and generic ones ("save this", "send it to X") rather than per-app actions. |
| **File system, storage** | Yes: per-app databases and blob stores, provisioned and handed over as environment variables ([storage.md](storage.md)), snapshots and restore ([backup.md](backup.md)). | A managed blob API; a shared area apps can read from each other without an HTTP round trip. |
| **Device drivers** | Yes, and it works well: the runtime adapter layer, one registry, several backends ([runtimes.md](runtimes.md)), with tiers and a fallback chain across runtimes and machines ([model-machines.md](model-machines.md)). | Budgets that follow an account across runtimes (a budget today is per app or for the Space, whatever runtime answers); `skills:` on scheduled agent tasks is parsed but not applied (`skills:` is linked into `<workspace>/.claude/skills/` and `<workspace>/.agents/skills/` and indexed in agent chat turns; `memory:` is mounted, [app-spec.md](app-spec.md#memory)). |
| **Virtual memory → an agent's memory** | An agent's own memory: plain Markdown files, an index in every turn's prompt, the workspace's or the app's, kept by the agent and corrected by the person in Settings › Memory ([app-spec.md](app-spec.md#memory)). | A shared knowledge layer. Notes, documents, graphs and clippings each sit in their own app, so an agent in one of them cannot see the others. The workspace memory is not in a backup snapshot yet. |
| **Global search** | Nothing. | One search across every app's content. This is the clearest line between a system and a pile of separate sites. |
| **Users, permissions, audit** | At the edge, the access layer or the built-in sign-in (the owner's password, sessions, device credentials, [auth.md](auth.md)); inside, the operator token and one token per app (`SPACE_APP_TOKEN`), with a capability's `callers:` as the first fine-grained rule. | Per-app capability permissions, an audit log (which agent did what, when), a secrets service of its own — secrets live outside the system today, and `${VAR}` substitution is the only bridge. |
| **Package management** | Yes: install from a link, default apps, an installer, uninstall ([panel.md](panel.md)); signed packages with install, upgrade, a health check after activation and rollback to the retained code ([app-packages.md](app-packages.md)). | Declared dependencies between apps. |
| **Logs, metrics, tracing** | Partial: the log routes and `space logs` wrap the operator's log command; model calls have a ledger. | Per-app request rate, error rate and latency; a trace from a click through an app, the model service and a runtime, with what it cost. Diagnosing an incident today means reading the journal and querying the database by hand. |
| **Quotas** | The ledger records spend, and a daily token or money budget per app and for the whole Space refuses an app's calls and agent tasks past it (`429 budget exceeded`, recorded as such); the usage window and `space model` show each budget and each runtime's last credit, quota or rate limit ([model.md](model.md#budgets)). | Agent chat and topic turns write no ledger row, so no budget sees them; budgets over other periods (a week, a rolling 5 h) and a warning before one is used up. Nothing yet stops a failing call from being retried at full price. |
| **Network, service discovery** | Yes: one wildcard tunnel rule and a proxy whose configuration the space writes, so a new app needs no registration ([router.md](router.md), [ingress.md](ingress.md)); peers merge machines into one panel ([peers.md](peers.md)); an app on the hub reads its counterpart's API on a peer through the hub's app proxy, GET and WebSocket only ([peers.md](peers.md)). | Any other app-to-app call across machines (a write, or a peer reaching the hub's apps) still goes through a hand-made forward. |
| **Notification centre** | The notify service sends to chat channels, and the panel's inbox keeps what every app sent, grouped by key, read and unread, open and done ([notify.md](notify.md#inbox)); a notification can name a reply target (an Orders topic, a chat session) and declare actions, and the thread takes a reply, answers what the target waits on and presses the actions ([notify.md](notify.md#replying-from-the-inbox)). | Replies through the chat apps themselves (Telegram, Feishu); peers' inboxes in the hub. |
| **Shell** | Yes: one `space` command over every operation ([cli.md](cli.md)), and a web terminal ([terminal.md](terminal.md)). | — |
| **Locale, time** | Yes ([i18n.md](i18n.md)). | — |
| **Backup, disaster recovery** | Yes, per app: snapshots, retention, verification, restore ([backup.md](backup.md)). | Rebuilding a whole machine from a bucket and one `.env`. The install documents are written for a person to follow; there is no single path back. |

## The order

1. **Service supervision.** The space starts, restarts and limits an app's process instead of
   probing something the operator installed. It is the prerequisite for upgrades with rollback,
   for resource limits, and for an uninstall that stops the app's work before moving its
   directory. The supervisor, `setup` offering it on a fresh machine and `space app supervise`
   are in ([supervision.md](supervision.md)); what remains is resource limits and handing the
   running machines over app by app.
2. **Metrics and tracing.** With tens of apps, "what was running when that restart happened, and
   what did it cost" has to be answerable from one place. The log routes are the start; per-app rates and a trace with cost are the rest.
3. **Budgets.** The ledger without a limit only tells you afterwards what a loop cost. A daily
   budget per app and for the Space is in ([model.md](model.md#budgets)); what remains is in the
   Quotas row above.
4. **Shared memory and global search.** The difference between a system and a pile of sites.
5. **Dependencies and replies.** Declared dependencies between apps (versions, upgrades and
   rollback are in, [app-packages.md](app-packages.md)); a reply from the inbox reaches the topic or
   session that asked ([notify.md](notify.md#replying-from-the-inbox)), and replies through the chat
   apps themselves remain.

## Not on this list

Not everything an operating system has belongs here. A space does not want its own scheduler for
threads, its own memory allocator, its own file formats, or a sandbox around each app: apps are
ordinary processes with ordinary permissions, and the machine already has all of that. The rows
above are about what several apps would otherwise each build for themselves.
