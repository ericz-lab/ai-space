# Permissions

What an agent may do on this Space, set by the person in one place (Settings › Permissions): one level and three switches for the Space, and the agents, apps and projects that differ from it. Code: `src/space/permissions/` (the shapes in `types.ts`), the page `src/web/shell/Permissions.tsx`.

## The level

How far a turn goes without asking, from the least free to the most:

| Level | Mode the runtime gets | Without asking the agent may |
| --- | --- | --- |
| Plan only | `plan` | read, and say what it would do |
| Ask first (the default) | none | read |
| Edit files | `acceptEdits` | also change files where it works |
| Full | `bypassPermissions` | run any command, as the user the Space runs as |

An [ACP agent](runtimes.md#permission-levels) runs a level only where its runtime names the agent's mode for it, and refuses the turn otherwise.

The page shows it as **Default mode**: a scale of the first three, and under it a switch, "Full by default", which says what it means and asks before it is on. Turned off, it goes back to the step chosen before, or to Ask first.

The level is what a **new conversation starts with**, and what one goes on with where the person picked no other. The person may pick another in that conversation's message box, for it alone. One start does it for them: App, under the start box, begins at Edit files when the level is Ask first, since making an app is writing its files; the box shows it and making the app itself is still asked. An agent can never raise it: the routes that start a turn or change a permission refuse a run token.

The shell reads the level (`GET /api/permissions/resolve`) and sends its mode with the turn. A conversation on another machine begins at the level set **there**: the hub asks it (`GET /api/peers/<name>/permissions/resolve`, under the `agents` scope, answers the level alone). An older or unreachable machine says nothing, and the conversation asks first; so does a child started on another machine, unless less is set there. The browser keeps the level it heard last for each place, so the box shows it at once. The chat route does not fill in a missing mode, because the panel and the phone clients send none for "ask first".

A turn an **app** starts names its mode itself: with the app's own token, or in the manifest for the assistant on its pages. It is held to the level when the person set one for that agent, its app or the Space; where nobody did, it runs as the app says, as before. The turns ai-space starts itself for orders, delegations, groups and "Fix this" are held the same way, and ask the person where they get less than they wanted. A page's editor (W-Pages) is not: it runs with nobody there to ask.

## Switches

Three things are decided apart from the level, each Allow, Ask or Off:

| Switch | Default | What it decides |
| --- | --- | --- |
| `children` | Allow | start other conversations |
| `apps` | Ask | make an app, build a changed one, install or upgrade one |
| `machines` | Ask | work on another machine |

They hold for a turn that comes with its run token (`SPACE_RUN_TOKEN`, [orders.md](orders.md#who-may-call)). For `apps` these are `POST /api/studio/apps`, `POST /api/studio/apps/:app/build`, `POST /api/app-catalog/:app/install` and `…/upgrade`, and `POST /api/packages`; `space app create`, `build`, `install` and `upgrade` send the token when they run in a turn. `openToRuns` in `run-gate.ts` opens an owner's route to a turn under a switch: Off refuses with the reason, Ask puts the question to the person, and then the request goes on as the owner's. With `--url` naming another Space those commands first ask this one (`POST /api/permissions/elsewhere`, under `machines`), then go there as usual; so do `space dashboard`, `component`, `interface`, `delegate` and `worktree`: a turn's token never leaves for another Space. A token whose turn ended is a 401.

Claude Code would ask about the command and ai-space about the action, so a turn with a run token may run those four commands without the first question.

## Asking

`RunRegistry.askPerson(runId, { title, detail?, zh?, always? })` (`zh`: the same words in Chinese) puts an `approval_request` into the running turn's events, as a runtime's own are, so the chat, Orders, Develop, the inbox and "needs you" show and answer it as any other, through `POST …/runs/:id/approvals/:rid`. It is a no when the turn ends or is stopped first. Only the person answers it, in ai-space: an app's token and an app's own page (its assistant) are refused, though they answer a runtime's approvals for the app's agent.

- **Allow** is for that one time. A yes to making an app also covers building and installing that app for the rest of the turn; the question says so (`makes` and `made` in `app-rules.ts`). A later turn that changes the app asks.
- **Always allow** (scope `always`) also sets the switch to Allow for that agent; the page says it came from an answer.
- **A slow answer.** Agents end a command after a minute or two. After 60 seconds the route answers 409 `permission: "waiting"` and tells the agent to run the same command again, for about ten minutes, and to make nothing else in its place: it read two such answers as a no once, and left the person a page on a port instead of the app. The question stays open meanwhile, and the next run of the command waits on it or takes the answer it already has. A command that was cut off meanwhile (its request is gone) does nothing.

## The microphone

Which apps may listen, apart from the agents' switches above. An installed package that wants the microphone in the shell is asked about the first time, over its page: **Allow** is kept for that app, **Not now** refuses this once and asks again the next time. Settings › Permissions › Microphone lists the apps that ever asked, each Allow, Ask first or Off; Off refuses without a question and says where to change it. `app_microphone` in `space.db` holds the word per app (`src/space/permissions/microphone.ts`); it goes when the app is uninstalled. A source app has the microphone already and is not listed. How it is lent: [app-packages.md](app-packages.md#in-a-frame).

A microphone can still be kept by the browser or the system. Every refusal in the panel, its own dictation's or an app's, is said by one message (`src/web/mic.ts`, `src/web/MicNotice.tsx`):

| Where | What it says | Button |
| --- | --- | --- |
| The app is Off here | it may not use the microphone | Change: Settings › Permissions |
| The desktop client, the system refuses | the system keeps it from AI Space | Open System Settings, on the Microphone page |
| The same, back from there and still refused | it takes effect after a restart | Restart |
| A desktop client from before this | what to turn on, or that the client needs an update | none |
| The iPhone's or Android's client | the system keeps it from AI Space | Open System Settings, on the app's page there |
| Such a client from before this | to find AI Space in the system's settings | none |
| A browser | the icon at the left of the address | none: a page cannot open it |

## Where a value comes from

`PermissionService.resolve({ agent, project? })` takes each value from the first scope that sets it: the agent, its app, the Develop project, the Space, then the default. `from` names the scope. ai-space's own agents (`space/…`) and an agent on another machine have no app scope here.

## Data

`permission_policies` in `space.db`: one row per scope (`kind`, `ref`), `level` and the switches (null: as the scope above), when and how the person set it.

A **team member's level is its team row's** (`team_members.permission`, [orders.md](orders.md#permission)), which delegations and orders read. The page writes it there, and a change made in the team shows on the page. Two things a team row cannot say are kept beside it, with the value written there (`member_level`), and count only while the team still has that value: *plan*, kept as Ask in the team, and *as the Space*, for which the team row is rewritten when the Space's level changes.

Removing an app takes its row and its agents' with it, and a team member that was one of its agents keeps no more than the Space's level: an app installed later under the same name starts as any other. Another version of an installed package keeps them all, as it keeps the app's answers about the microphone and [conversations](talks.md#the-question). Model overrides and budgets are settings, not rights, and stay.

A new table starts with two rows: the Director goes with the Space (unless its level had been changed), and the Fix Engineer may change apps without asking, since pressing "Fix this" already asked for it.

## Routes

The owner's only; an app's token and a run token get 403.

| Route | |
| --- | --- |
| `GET /api/permissions` | `PermissionsView`: the Space's values, the exceptions with their names, icons and values, what else a policy can be set for, the other machines' names |
| `PUT /api/permissions` | `{ scope: { kind, ref }, policy }`: changes the fields `policy` names, null for "as the scope above"; all null removes the exception. Answers the view |
| `GET /api/permissions/resolve?agent=&project=` | `{ ok, resolved }` |
| `GET /api/permissions/microphone` | `{ ok, apps: [{ app, value }] }`: the apps that asked for the microphone, `allow`, `ask` or `off` |
| `PUT /api/permissions/microphone` | `{ app, value }`: the person's word on one. Answers the list |

## Conversations apps start

Whether an app may start a conversation, and in which project's folder, is asked and kept per app, beside these values: [talks.md](talks.md#the-question). Its turns run at the level this page sets for the place, held to the app's own level too. `GET`/`PUT /api/permissions/talks`.

## Limits

This guides an agent, it does not lock it in. A turn's commands run as the Space's user on the Space's machine; one that is allowed to run commands can reach the Space's own API on loopback, or its files, without its run token. What bounds a turn is its level and the runtime's sandbox. An agent on another machine is held by that machine's Space.
