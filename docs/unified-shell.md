# One entry: conversations, apps and dashboards in one shell

Status: the parts of phases 1 to 4 are in place, and a browser gets the shell at `/`; the old panel is at `/classic` ([Where each one opens](#where-each-one-opens)). Sections titled "As built" say what is there, the rest is the plan as it was made. It replaces the panel's front end and the way conversations are kept; the Server's other services stay. Written after reading Pi Roam's source and docs ([What Pi Roam does](#what-pi-roam-does)).

## Why this change

A record of what ai-space's owner said on 2026-12-25, after using the panel every day. It is the reason for the redesign, and what to go back to when two designs are both possible.

- **Most of the work is handing something to an AI, and most of that is code.** For this the owner kept going to Claude Code and other harnesses: ai-space's agents had no conversation management and none of the rest a harness does well.
- **The apps were the good part.** Ideas, boards and the like are easy to see and easy to keep up in an app of their own. So the owner wanted ai-space's apps without its AI, went back and forth between two programs, and used ai-space less than they would have liked.
- **An app and a harness can live in one program.** Pi Roam gave the idea. Neither has to be the lesser part of the other.

What follows from it:

1. **What opens first is the harness:** a page to talk to the AI. It has to be good enough to work in all day, code first, or the apps around it will not bring anyone back.
2. **Apps stand behind it.** They may be a step or more further in; being quick to reach matters less for them than for a conversation.
3. **An open app has an AI beside it that works with that app's data.** The person looks at the data in the app and asks for the change in words, without explaining which app or where its data is.
4. **The measure is use.** The change worked if the owner does in ai-space what they used to open another harness for.

As built, the first and third are there: `/` opens on a new conversation, and "New conversation" on an open app starts one with that app's own agent in the right pane; the app stays as it is, and the conversation knows what it shows ([talks.md](talks.md#one-way-in)). The second is there in part: the rail lists its pinned entries, apps among them, above the recent conversations. The fourth cannot be said yet.

## The problem

The panel is a launcher. A person who wants something done first has to know which window does it:

| Window | Agent | Where its conversations are kept |
| --- | --- | --- |
| Chat | Space Assistant, or an app's agent | `chat_sessions`, the newest ten per agent ([sessions.md](sessions.md#retention)) |
| Orders | the Director, who delegates | `order_topics`, `orders`, `delegations` ([orders.md](orders.md#data)) |
| Develop | the Developer | `develop_sessions`, this machine only ([develop.md](develop.md#data)) |

Everything the person wants from one entry exists in one of the three, and none has all of it: only the Director may start other agents, only Develop has a sidebar of conversations with their changes and files, only Chat reaches agents on other machines directly. An app opens in another tab, away from the conversation about it.

## What the person asked for

1. One AI to talk to. It can make an app.
2. A new app shows in the sidebar. A conversation started on an app can change what is in the app and the app's code. App code stays where it is (`<workspace>/app-src/<app>/`).
3. Components can appear in a conversation and can be placed elsewhere.
4. The collection of apps is itself a special kind of app, a dashboard, which holds other apps and components.
5. Remote use stays.
6. Peers are native: the conversations of every machine are shown together, and a peer's can be driven from here.
7. A conversation can start child conversations.

## Decision: change ai-space, do not start over

The Server already has the parts that take long to get right: runtimes with live chat, approvals and steering, peers over connections, packages, sign-in, the bus, backups, worktrees. The apps installed today and the desktop and phone clients depend on its contracts. What has to be new is two layers: the conversation record, and the shell that draws it.

| Alternative | Why not |
| --- | --- |
| A new repository and Server | Rebuilds the list above to arrive at the same contracts, or breaks every app and client |
| Build on Pi Roam | It is a public alpha with a harness and plugin API of its own. Its plugins run inside its server process; ours are separate processes in any language. It does not merge the conversations of several servers, which is requirement 6 |
| Another window beside the three | A fourth place to look. The point is to have one |

## What Pi Roam does

Read at `earendil-works/pi` commit `cd9c7cd` (2026-12-25), `apps/roam`; MIT licensed. Ideas are taken, no code.

| Pi Roam | Here |
| --- | --- |
| **Places.** Global, then projects, then sessions. What lives at a place applies below it | Taken, smaller: the Space, an app or a project, a conversation. No sharing roles: a Space has one owner |
| **A rail beside a session.** New, Search, Pinned, the tree, Inbox. The transcript is in the middle, other views open as tabs beside it | Taken as the shell's layout |
| **Content before configuration.** A place's documents and boards show in the rail, its settings do not | Taken |
| **Subagents.** Only a session's main agent starts them; a child may answer and send messages; its final answer comes back as a message, also in the middle of a turn | Taken. `delegations` already works this way for the Director |
| **HTML widgets.** The agent writes one HTML document; versions are kept; it runs in a sandboxed frame with one shared JSON state and can send a value back to the agent | Taken as [made components](#components) |
| **A session's row is readable without starting its agent** | Taken: the list never touches a runtime |
| **Plugins loaded into the running server, changed by the agent and applied live** | Not taken. An app stays a process of its own: a bad app cannot take the Server down. `space app build` already installs, checks health and rolls back |
| **One server that reaches other machines over SSH** | Not taken. Each machine keeps its own Space, and the shell merges them ([Peers](#peers)) |

## Words

- **Conversation**: one thread with an agent, whatever window it began in.
- **Place**: where a conversation belongs, which decides its directory, tools and prompt: the **Space**, an **app**, or a **project** (a directory, as in Develop).
- **Child**: a conversation started by another one.
- **Component**: something drawn from data inside a conversation or on a dashboard.
- **Dashboard**: an app without a process, made of other apps, components and conversations.

## The shell

```
┌───────────────────┬───────────────────────────────┬──────────────────────────┐
│ + New             │ ai-todo · Add a weekly view   │ [App] [Changes] [Child]  │
│ Search            │                               │                          │
│ Needs you (2)     │  you: add a weekly view       │   the app, running       │
│                   │  ai:  started a code task     │                          │
│ PINNED            │   ┌ child: weekly view ─────┐ │                          │
│  Home (dashboard) │   │ working · 3 files       │ │                          │
│ APPS              │   └─────────────────────────┘ │                          │
│  ▾ ai-todo        │   ┌ component ──────────────┐ │                          │
│     Weekly view ● │   │ 今天 5 · 本周 18         │ │                          │
│  ▸ gems           │   └─────────────── Pin ─────┘ │                          │
│ CONVERSATIONS     │                               │                          │
│  Trip plan  david │  ┌──────────────────────────┐ │                          │
│ All apps  ⚙       │  │ Ask or build anything    │ │                          │
└───────────────────┴───────────────────────────────┴──────────────────────────┘
```

- **Rail.** New, Search, Needs you; then Pinned, Apps, Projects, Conversations. An app row folds open to its conversations. Only apps that are pinned, new or recently talked to are listed, since a machine can hold more than seventy; All apps opens the rest. A row from another machine carries the machine's name, and one filter shows a single machine.
- **Middle.** The conversation: Develop's transcript and composer, which are the most complete of the three.
- **Right.** Tabs of what the conversation is about: the app, a component, a child, and Develop's Changes, Files, Terminal and Preview. Opening an app from the rail fills the middle and right; its conversation box stays one key away.
- **New** starts at the Space. The first message decides nothing irreversible: the agent answers, or opens an app or project conversation as a child.
- **Phone.** One pane at a time, the rail as a drawer and the tabs as a row above, as Develop does today. The drawer's foot has "Spaces" too in the clients on a phone, a Linux one included ([its side](electron-desktop.md#on-a-linux-phone)): their sheet with the Spaces and the client's own settings. There the page keeps this layout on its side, however wide. A tablet is no phone: there the width decides.

Orders' voice capture, schedules, goals and races stay features of the Server. A captured order becomes a message in a Space conversation, chosen by the same topic routing.

**One ground, one line.** The rail and the page have the same colour (`--bg`); only cards, boxes and menus on them are lighter (`--solid`). **One line runs across the window** (`--sh-top` in `src/web/shell/shell.css`): above it the heads (the rail's, the page's, the pane's), below it what they are about. A page adds no head or line of its own at that height. In the desktop client on macOS these heads are the window's title bar ([one head](electron-desktop.md#one-head)).

How the shell looks, what its rail and start page show, and what stands in four fixed places of it can be changed in Settings or by asking an agent: [interface.md](interface.md).

### As built: how it looks

- **One colour of its own.** The default scheme, Plain, is greys with a single accent; an icon has its colours only where its app is open. Other schemes are in Settings ([interface.md](interface.md#colours)).
- **One header.** An app's name and controls stand in the shell's bar, drawn by the shell from what the page marks ([app-spec.md](app-spec.md#the-system-bar)). Nothing floats over an app. An app that marks nothing keeps its own header under the bar.
- **All** has a section per kind. Under Assistants, the agents a person talks to are tiles; the built-in ones that others call when there is work for them (the Director, the Engineer, the Fix Engineer, the Page Editor) are a list below, each with what it does. The Director and the Engineer can be added to the sidebar there. They work the same whether or not they are in it.
- **The pane on a phone** lies over the page and fades in as the rail's drawer does (`--dur-1`), at once for a person who asked for less motion. The page under it does not move.
- **The built-in pages look like the rest of it** (`src/web/shell/tools.css`): Settings, the App Store, Orders, Develop, W-Pages, Shortcuts, Terminal, Remote Desktop, Tasks and Inbox have an app's head (icon, name, controls), stand on the ground itself with hairlines between their parts and no box in a box, list their places in rows like the rail's, search in the same borderless field and take their colours from the scheme alone. A phone has the menu button in that head, never a row of its own above it. The old panel's windows keep their own look.
- **Start** is a question and a box to write in, for the Space's assistant or another agent, with the project and the machine under it ([the start](#as-built-the-start)). The list of agents offers the assistant, the agents in the sidebar and those a conversation was with; the others are in All. With no other to choose, the assistant is a name there, not a menu. The list begins with the five the person uses most (how many conversations, and how lately, on every machine; the assistant and the chosen one are always there); "More" shows the rest. Icons keep their colours there, since they are what tells fifty agents apart.
- **Clients** show this same page, so a Server update changes them all; what is native in each is in its own document ([electron-desktop.md](electron-desktop.md), [iOS](../mobile/ios/README.md), [Android](../mobile/android/README.md)).

### Updates

One quiet line stands over the rail's foot when an update waits, in a row of its own so nothing of the foot moves; in a narrow rail it is its icon (`src/web/shell/UpdatePill.tsx`). There is nothing else to say an update is there, and nothing at all without one.

- **Restart to update**, in the desktop client only: its next version is downloaded and checked ([electron-desktop.md](electron-desktop.md#updates)). The client says so in an attribute of the document, `data-client-update`, and a press is the link `aispace://update`.
- **Refresh to update**, in a browser and in every client: the Server serves a newer build of this page than the one that is open. The page knows by the names of its files, which Bun makes from their content: it reads its own address again when the news stream comes back (a Server that was updated drops it), when the page is shown again and every ten minutes (`build-watch.ts`). A development Server names no files, so nothing is said there.

When both wait only the first shows: the client's restart loads the page anyway.

What is typed in a message box is kept in the browser, and saved at once before the page goes (`src/web/leaving.ts`). Messages that wait for a turn to end are known to the page alone, so with any of those a press asks first, in the line's own place; so it does when the client says a restart would cut off a turn, a dictation or a Live Desk session. The question goes away by itself after a few seconds.

### Where each one opens

One page, `index.html`, answers `/`, `/next` and `/classic`, and `src/web/front.ts` decides which front end it draws before the first render:

| Address | A browser, and the desktop client's view of the Space | The desktop client's bundled panel, the iPhone and Android clients (the current ones open `/next`) |
| --- | --- | --- |
| `/` | the shell | the old panel: their native parts talk to it |
| `/classic` | the old panel | the old panel |
| `/next` | the shell, its address turned into `/` | the shell |

The desktop client shows a Space that has the shell as the Space's own page, as a browser does ([electron-desktop.md](electron-desktop.md#a-space-with-the-new-shell)); its bundled panel, for an older Space, is told by `data-panel-host="desktop"` on the root, the phone clients by `AISpaceMobile/` in the user agent. Settings › General has the way from each to the other: "Classic panel" in the shell, "New panel" at `/classic`; neither row shows in a client.

The iPhone client opens `/next` as its main screen and keeps the native launcher for a Space that answers `GET /api/conversations` with 404 ([mobile/ios/README.md](../mobile/ios/README.md#the-shell-as-the-main-screen)). `/` stays the old panel for copies installed before that.

Addresses made for the old panel ([panel links](panel.md#panel-links), [built-in pages](panel.md#built-in-pages)) keep working at `/`, in a notification, an order's link or a bookmark, and when one is clicked in the shell (`oldLink` and `oldAddress` in `src/web/shell/shell-rules.ts`):

| Old address | In the shell |
| --- | --- |
| `#inbox`, `#settings`, `#settings=<section>`, `/?page=inbox`, `/?page=settings&section=<section>` | `#/inbox`, `#/settings/<section>` |
| `#store`, `#shortcuts`, `#terminal`, `#desktop`, `#pages`, and their `/?page=` | `#/tool/<name>`; `run=` is kept for Shortcuts |
| `#orders`, `#order=<id>`, `#group=<id>`, `/?page=orders&order=<id>` | `#/tool/orders`, `/<id>`, `/group-<id>` |
| `#develop`, `#develop=<id>` | `#/tool/develop`, `/<id>` |
| `#chat=<agent>&text=…` | a new conversation with that agent, the text in its box, not sent |
| `/?page=chat&agent=<id>&session=<sid>` | that conversation; `/classic?page=chat…` when the list does not hold it |
| `#library`, `#screen`, `#screen=1` | All; the start |
| `#screen=2` and on, `#new-screen` | `/classic#…`: a screen of one's own has no page here |

At `/classic` the links made for `/` are taken to `/classic` as they are clicked, so a person who chose the old panel stays in it.

Both front ends are in one bundle. The shell draws most of the old windows inside itself, so leaving the old panel out of it would save 39 kB of 598 kB (minified, gzip) and cost a second build.

### As built: the start

`src/web/shell/Start.tsx` says before the first message who answers, about which project and on which machine. Who answers is chosen in the box; the project and the machine are two quiet menus under it (`StartPlace.tsx`, its rules in `start-rules.ts`).

- **The project.** "No project" first, then the five worked in last with the folder each is in; "More" shows the rest, and from six on there is a search by name and path. A project whose folder is gone is listed last and cannot be picked.
- **Before the first conversation** of a Space, an archived one counted, four examples stand under the box: an email, meeting notes, a comparison, a small app. One fills the box and sends nothing. They are not shown while the card below says what is missing (put away, or with messages sent all the same, it no longer does), in a project, with another agent, or where shortcuts stand (`underBox` in `start-rules.ts`): there are none until the person has some put there ([interface.md](interface.md)). A browser that saw a conversation remembers it, so the examples do not come back there.
- **After the first conversation** of a new Space, one card there offers to open it on another device too (`StartDevices.tsx`), until it is put away or followed, once for the whole Space. A Space from before never shows it ([remote.md](remote.md#a-new-space)).
- **With no project yet** the project menu is called "Open a project folder"; its rows are the same.
- **Above a phone's keyboard.** The question, the box and the project with the machine under it end where a keyboard would begin, from the start on (`above-keyboard.ts`), so none of them moves when it opens: the view gives way to a keyboard in one step, and what is laid out by its height jumps. The tallest keyboard seen on the phone counts; before one was seen, 43% of the height. What takes 240 px or less of the view is a browser's bars and no keyboard. A phone is a device whose main pointer is a finger, or one that can be touched and whose screen (not its window) is at most 480 px on its short side (`byFinger` in `src/web/by-finger.ts`): the desktop client on a Linux phone said that its pointer is a mouse's until 0.6.7. On such a phone the client has no browser's bars, and Phosh's keyboard takes 210 px only: there a keyboard is what takes more than 120 px, and 210 px count before one was seen. On a phone the box does not take the focus on arrival, which would open the keyboard. A phone on its side has no room for that and scrolls. The empty line on top of the nine-key Pinyin keyboard is Apple's, and is there in every app.
- **A new conversation begins in the last project**, on its machine: the last choice made in this browser, whichever it was, so after "No project" it begins with the Space Assistant again. A browser where nothing was chosen yet takes this Space's project worked in last. It begins with the Space Assistant here, without a word, when there is no such project, its folder is gone or its machine does not answer. The project is kept in the browser with its name, so it is there at the first paint and checked after; where it has to be looked up first, the names stay unseen until then, 1.5 seconds at most.
- **Machines that do not answer come last**, after every one that does, in each list of machines: this menu, the Terminal and the Desktop, Settings and the assistant on an app's page (`src/web/offline-last.ts`).
- **What names its own target keeps it:** an address with an agent or a machine, a copy, words from a link or a card, and the shortcuts "Make an app" and "Make a dashboard", which are for the Space Assistant. None of them changes the last choice, unless a project is picked there. Leaving the project for another agent or machine is a choice of no project once a message was sent so.
- **New project** takes a name and the folder to save it in, beginning where the newest project is. Its own folder is made there; a name that is taken is refused, so nothing is overwritten. **Another folder** makes a project of one that is there, or picks the project it already is ([develop.md](develop.md#paths)).
- **In a project** the Developer answers. Another agent chosen in the box leaves the project.
- **The machine.** This one and the peers ([peers.md](peers.md)); without peers there is no such menu. The local machine comes first, followed by online peers and then offline peers. Each group keeps its original order. A machine that does not answer, or shares no agents with this Space, is shown and cannot be picked. Another machine has other projects and folders, so the project is let go; the agent stays where that machine has it, else its assistant answers. An agent only another machine has takes the message there.
- **On a peer** the session is made there first, and the first message names it by that Space's number ([develop.md](develop.md#from-another-machine)). From then on it is a peer's conversation like any other. A peer whose core has no such routes says so in the project menu; its agents can still be written to.
- <a id="beside-its-app"></a>**A conversation of an app opens beside the app**, as it began: the app is the page on the left, the conversation a tab of the right pane (`talkPane` in `shell-rules.ts`). The address and the rail's marked row are the conversation's, so a reload, a link and a notification open the same. Closing the conversation leaves the app. "Open in the middle" in its menu makes it the page, and the browser keeps that; the app's button in its head, or a card that opens the app, puts the two side by side again. One begun on the start page stays the page there too. On a phone, and where the app cannot be framed or its machine does not answer, the conversation is the page. Motivation: a person who began in an app found the two with their sides changed when they came back.
- **Where an app's conversation runs.** With an agent of an app on another machine, the model menu beside send has one more row, "Runs on": the app's machine, or this one ([model-machines.md](model-machines.md#the-app-there-the-conversation-here)). Picking this one offers this machine's models and keeps the agent and the app beside it as they are. The choice is kept per agent in the browser. Once the conversation has begun the row only says where it runs.
- **A copy** of a conversation stays on its machine, without a project.
- **No AI yet.** The page reads whether the machine the conversation begins on can answer (`readiness.ts`; [model-machines.md](model-machines.md#readiness)). While it certainly cannot, a card takes the place of the question (`StartSetup.tsx`): what is missing, and one row for each way to change it: what is installed and only wants a sign-in first, then an API key, for which nothing has to be installed, then what a subscription needs installed. A sign-in to Claude Code or Codex goes on in the card ([runtimes.md](runtimes.md#signing-in)); another CLI's, and one on a peer, shows the command to run, and where; a key opens Settings, Model gateway; a CLI that is signed in and that no runtime uses is added and used at once ("Use it"); one that is not there is installed from the card and then signed in to ([runtimes.md](runtimes.md#installing)). On a peer, or in a browser on another computer, the card names the computer to do it on. "Check again" has the machine look again, and so does coming back to the window.
- **Only sending waits.** Everything else works, and the box keeps what is written. Send first looks again, since someone may have just signed in; if nothing changed, it says the message was not sent and opens the card. A message a link or a card brought to be sent at once goes into the box instead. "Not now" puts the card away as one line, kept in the browser for what was missing then; something else missing, or Send, brings it back. Once connected the page says so and sends nothing by itself. What is not known never holds a message, and a limit is only said. Once another look still says no, the card has a way past it ("It does answer: let me send"): nothing is held for that any more on this page, and an answer then shows the machine that it was wrong ([model-machines.md](model-machines.md#status)).

### Progress

`#/work` shows the conversations of every machine by what they need: waiting for the person, running, ended lately; `#/work/<id>` shows what one asks, to allow, refuse or answer. The rail has a row for it while there is another machine or something waits ([work.md](work.md)).

### As built: the conversation

`src/web/shell/Talk.tsx` draws any row of the conversation list with Develop's transcript and message box; what differs is where its turns are read and sent.

- <a id="edge-to-edge"></a>**Edge to edge.** In the phone clients the page fills the screen, under the status bar and the home indicator or Android's own bars, and keeps clear of them itself. What they take is in four variables on the root, `--inset-top`, `--inset-right`, `--inset-bottom` and `--inset-left`, and nothing in the shell reads `env()`: each is `--client-top` and so on where the client sets it, else `env(safe-area-inset-top)`. Android's web view does not report its bars reliably, so that client sets the `--client-*` variables on the root's style, in CSS px, and again when they change (the bottom one is 0 while the keyboard is open). It lays its web view under the bars only while the root has `data-takes-insets`, which it has while the shell is drawn; the panel at `/classic`, a sign-in page and an older Space stay between them. An app's own page in a frame gets none of this: the shell around it keeps clear.
- The home indicator is kept clear of once: the shell's sheet, pane and drawer read `--inset-bottom`, and set `--safe-bottom` to 0 for the pages in them, which use that variable and never `--inset-bottom` (a page at `/classic` or in a window of its own finds the inset in it). The drawer and the message box add only what is missing to their usual spacing.
- **A message added to a running turn** ends one part of the turn and begins the next. Each part has its own line for its work, above its own words: what stood above the message stays as it was, and what is done after it stands below. The order is the same while the turn runs, at its end and read from the transcript. Later updates to a delegation refresh its original card.
- **One turn is one element** from its first word on (`run:<id>`): when the stream ends and the transcript takes over, nothing is drawn again. A transcript read while the turn ran holds a part of it, and is cut at the turn's own message (`startOfRun`, `withEnded` in `src/web/shell/talk-turns.ts`).
- **A conversation opens with its newest turns**, and older ones come before them as the person goes up, without moving what is read ([panel.md](panel.md#a-transcript-in-parts)).
- **The box and a phone's keyboard** (`useRise` in `above-keyboard.ts`). With the touch the conversation takes the height that the keyboard will leave it, so the box goes to its place once and is never out of sight. The first keyboard on a phone is not known yet, and is followed as it comes. What a phone and a keyboard are is the start's rule ([above](#as-built-the-start)), a Linux phone's included.
- **The reader's place** (`src/web/shell/talk-follow.ts`). At the newest words the view follows them; the smallest move up, by finger, wheel or key, lets go at once. It follows again when the person scrolls to the end or presses Newest, and at nothing else (an iPhone's view that springs back from past the end is left alone until it rests): words that got shorter under them bring the end nearer, not the person to it. A running turn shows its newest words and folds the earlier ones into its line; while the person is away from the end nothing folds, from the text they stopped at on, and what stood there folds when they come back to the end. Scrolled up, the line a third down the view stays where it is whatever changes above or below: a picture that loads over it pushes up what is above. While a finger is on the glass or the view glides on after it, an iPhone goes on from its own place and takes back what the page scrolls: until it rests, what came in above is made up for by moving the content (`--tk-owed`), and then by one scroll. Opening or closing something keeps what was pressed in its place. A running answer keeps the elements of its finished blocks (`src/web/develop/transcript/Markdown.tsx`), so what was loaded or selected in them stays. The page does this itself with the browser's scroll anchoring off, because Safari before 27 has none. What scrolls while an answer is written stands in no size container: inside one, Safari takes the page's own scrolling back, and the view jumped 25 times in 5 s. The page's own widths are told by `data-narrow` instead, and those of the Orders window and the message boxes by `data-box` (`src/web/narrow.ts`; `src/web/phone-layout.test.ts` checks the stylesheets). The Orders window follows its conversation with the same code. A conversation opened again shows the transcript read last at once, and reads it again.
- Long links and inline code wrap within the conversation. Wide code blocks and tables scroll sideways inside their own boundaries. No page scrolls sideways: a box that scrolls up and down is written `overflow: hidden auto`, since `overflow-y: auto` alone lets it pan both ways (`src/web/phone-layout.test.ts` checks the stylesheets).
- **A very long message of the person's** (over 40 lines on a phone) shows its first 16 lines and "Show all" (`src/web/LongWords.tsx`), here, in Develop, in Orders and in the old panel. What is folded is decided by the words alone, so nothing changes its height after it is drawn, and all of it is on the page for selecting and copying. Opened, its beginning stays where it is; folded again, the button does.
- **A turn at rest** is the person's words, one line for the work ("Read 3 files, ran a command, 48s", which opens into the steps), one for its [list of steps](#the-list-of-steps) when it wrote one, and the closing words. Nothing stands under those: no Copy, time or model. What must be seen stands below the line in the order it came: a thing shown, a child, a request.
- <a id="the-list-of-steps"></a>**The list of steps** a turn writes for longer work ([runtimes.md](runtimes.md#the-list-of-steps)) stands open under the line of its work, one card that changes in place (`TalkSteps.tsx`): a filled check for what is done, a ring that turns for the step that runs, a dashed ring for what is to come, each with its state in words for a screen reader. With reduced motion the ring stands still. At the turn's end it folds into one line, which opens again: "7 steps done", "5 of 7 steps done", "Stopped with 3 of 7 steps done", "Did not finish: 3 of 7 steps done". The step that ran when the turn stopped is then marked as not finished. The calls that wrote the list are not among the steps of the work, which would say it again. A list first written after a message was added stands in that part, and stays there.
  - **The card is the one place.** The bar over the message box ("3 of 7" and the step that runs) shows only while the turn runs and the card is out of view. Motivation: in the transcript the list is read with the work it belongs to and stays with it afterwards; a bar alone hides the steps behind a press, and both at once say the same thing twice.
- <a id="answers-to-press"></a>**Answers to press.** A reply that ends by asking the person to choose, or to say yes to a next step, ends with the line `[[choices: Commit and deploy | Only commit]]` (`src/space/agents/choices.ts`; every agent a person talks with is told, a delegate, the Fix Engineer and the page editor are not). Quoted or in a code block it is no offer and stays. The shell takes the line out and draws the answers as buttons under the newest turn, the recommended one first; a press sends the words as the person's message, and the box takes any other answer. They go once a message is on its way. Every other reader (the old panel, app pages, notifications, a delegation's result) leaves the line out. Motivation: such a reply made the person type the answer. The runtimes' own questions ([runtimes.md](runtimes.md#live-chat)) keep the turn waiting until its timeout, and two runtimes have none; these cost nothing while the person is away.
- **`[[show kind:id]]`** alone on a line of a tool's output, or of the agent's words outside a code block, is drawn there; over the conversation, once, in the newest turn that names it.
- **A child** is one block: who works on it, how it stands, and what it asks, which is answered on the child's own run. A child no step names stands under the turn it began in. Opened beside, its tab carries the agent's name, and its menu is in the pane's head.
- **Title.** When a chat's first turn ended, a basic-tier call (tag `conversation.title`, `src/space/conversations/names.ts`) names it from the message and the answer, one chat at a time; after a start, the newest 60 without a name get one. A refused or failed call keeps the first message until the next start. Topics are named when they are sorted, Develop sessions by `develop.title`. One the person or a model gave stands. One that is only the first message (`derived` in the list) shows that message's first clause, 24 characters at most; the whole is its tooltip.
- **Permission.** The box shows the level the Space sets for the place, or for a child the level its delegation gave it, until the person picks another, and the pick stays with the conversation in this browser. "Ask first" is sent as `permissionMode: "default"`: a turn that names no mode takes the Space's own. A peer decides for its own agents, so there the box begins at "Ask first".
- **A topic's first message**, while its lead has no conversation, goes as an order (`beginsAsOrder` in `talk-state.ts`): it takes one picture, so the box refuses more and keeps them, and what is open in the app beside it goes with the message after.
- **The model** beside send is the one that answers next; its menu (`ModelPill.tsx`) names models, each once with whose it is, and no tiers: those are for apps, tasks and saved defaults. It has two parts under headings of their own, **Subscriptions** (Claude, ChatGPT, Antigravity, DeepSeek, then the rest) and **API** (the model gateway's models, and a gateway named by its address), with a thin line between vendors; a part with nothing in it is not there. The heading of API says what runs its models, ai-space's own harness or Claude Code, and opens the page to change it; where Claude Code is missing, that page installs it ([model-gateway.md](model-gateway.md#in-a-conversation)). It reads the list again each time it opens. A begun conversation keeps to its kind of model: the others are shown and cannot be picked, and the foot says so. A gateway's model that was removed stays named, "not available" beside it, until another is picked. A model that cannot answer now has why beside its name (not signed in, key refused), and where none can be picked the button says so instead of naming one. In a project on a peer the menu is that machine's. A new conversation always has a model: the one picked last for that agent on that machine, which the Space keeps ([assistant.md](assistant.md#choices-and-options)), so it is there on the phone too; else the agent's default there; and where that cannot answer now, what stands in for it (`standIn`, [runtimes.md](runtimes.md#when-nobody-chose)) or another one that can (`modelToStart`). Choosing the default clears the pick. Permissions and effort are not carried into a new conversation.
- **A running conversation opened again goes on where the page left it** (`src/web/develop/transcript/run-copy.ts`): the page keeps the last five running turns as far as it read them, draws the copy at once and asks for the events after its last seq. One this page has not followed yet says “Catching up…” until what happened before is there, and is then drawn once; a long turn comes with its newest part, and “Show earlier steps” over its first step reads the rest, in front of what is being read. A stream the Space refused is followed again by “Try again” in the same way: the turn on screen stays until there is as much of it or more.
- **Text runs in the direction of its own words**: each block of an answer, the person's bubble, the box and a conversation's name take it from their first letter (`dir="auto"`), so an Arabic or Persian list has its marks, and a quote its line, on the right. An item or a cell of another direction keeps the side of its list or table. Code always runs from the left.
- **What was sent is there from the press** (`saying` in `src/web/shell/talk-state.ts`): the message as a bubble with “Sending…” or “Working” under it, before the Space has answered. The start takes the look of the conversation it becomes. A message that is refused leaves the page and its words are in the box again, with the reason. The run's stream is opened with what the page knows, without asking for the run first.
- <a id="a-message-on-a-bad-line"></a>**A message on a bad line** (`deliver` in `src/web/shell/talk-state.ts`, `OnItsWay.tsx`). Each message is on the page from the press until the Space has it or refuses it. When two answers in a row were lost, or one was waited for in vain, the page says that it may not have arrived and that it asks again, which never sends it twice ([panel.md](panel.md#a-message-is-taken-once)); "Back to the box" stops that and puts the words into the box again. A message for a running turn is asked about too, and waits for the next turn only when the Space refuses it. What waits in the queue does not go while one is on its way.
  - **What is sent meanwhile** is taken into the queue ("Goes once the message before it has arrived") and goes after it in its order, each into the running turn as a message of its own where the runtime takes that, else with the queue when the turn ends. When the one before it does not go, the rest waits for the person. At the start of a conversation both the queue and what is being written move into the conversation the first message began.
- <a id="what-was-not-sent-is-kept"></a>**What was not sent outlives the page** (`src/web/shell/unsent.ts`, `kept.ts`). iOS ends a page in the background without telling it, so the messages on their way and the queue are written to this browser's storage with every change, before a request leaves. Each page writes a record of its own and holds a Web Lock of that name while it lives: a page that starts takes over the records nobody holds, and leaves another open tab's alone. On plain `http://` there are no locks, so there the records of all pages are taken over at the start, and a second tab may show what the first is still sending; its id keeps that from running twice.
  - **Nothing of it is sent without a tap.** The page first asks whether it arrived (`GET …/runs?sent=<id>`): one that did is dropped, since the conversation has it. Any other stands where it was written with "Send" and "Back to the box", and says "Not sent" or, where nobody can tell (an older Space or peer), that it may not have arrived. "Send" sends the same request with the same id. One for a turn that is over goes into the queue. The queue stands under "Waiting since the page closed." until "Send all" or "Send now"; a message for later joins it, one sent now goes at once. The rail marks a conversation that has either.
  - A first message stands at the start of a conversation, also in the start of the app it was written for.
  - **Pictures** are kept while all of it fits in 1.5 million characters (about 1 MB of pictures) and the browser has the room. Otherwise the words are kept alone, the line says how many pictures are missing, and the page asks before it is closed or updated. A record older than 30 days, as long as the Space knows the ids, is dropped.
  - **Words added to a running turn** (`added` in `talk-state.ts`) are the Space's from then on, but a turn that is stopped ends without reading them. They stay with the conversation the same way, left and opened again or loaded again, under "Not read before the work ended", until the transcript tells them or the person takes "Send again" or "Back to the box".
- **The process is started while the person writes** ([runtimes.md](runtimes.md#a-process-before-the-turn)).
- **The first message** creates any project session, one for a start however often it is asked for or tried again (`start-session.ts`), and waits for the server to accept the turn; a machine that seemed unable to answer is looked at again before that, under “Sending…”. The chat POST opens its event stream with a comment so the browser gets `x-run-id` and the conversation address (`x-conversation-id`) without waiting for the runtime’s first event. The run belongs to the Space and is followed by its id, so nothing of the answer is lost. A Space that names no id shows the conversation at the start until the list has its row.
- **Messages while a turn runs** go into it where the runtime takes them, else they wait, and go as one when it ends, also when the conversation was left.
- **A turn that failed** says so once, below what it did, by cause (`failure-words.ts`, over `classifyFailure`) and in the person's language: a sign-in or a key that is refused, a balance or a limit that is used up, too many requests, no network, a conversation too long for the model or one that could not be compacted, or something else. The newest one has the button that helps (sign in again, change the key, another model, try again) and, beside another button, "Try again", which sends the same words. A failure belongs to its own run (`isTurnOf`): where that died before its message reached the transcript, it stands under the conversation, without "Try again", since the newest turn there is an earlier one. What the runtime wrote is folded under it, and left out of the answer where Claude Code wrote it there too. Whose account it was is what the run recorded when it began (`source`, `src/space/agents/run-source.ts`), by what its runtime is and not by its name, so a vendor's refused key is never told as a sign-in to Claude, and neither another default nor the model picked for the next message changes it. Where that is not certain (a CLI that answers with an address or a key of its own, another gateway, an older run), nobody is named. On a peer's conversation it names the machine to sign in on instead of opening the settings here.
- **What is written elsewhere:** a group is written to in Orders, and a conversation of which only the words are left is read, not continued.

### Connection

What the page follows and the conversations it reads tell `src/web/connection.ts` when they do not come, and one line over the page says so (`ConnectionLine.tsx`); how they are had again is in [panel.md](panel.md#following-over-a-poor-network).

- **When.** After 5 s of trouble; a moment that was well in between does not start the count again. It stays at least 2 s and goes once all has been well for 1 s. While the page is hidden nothing is counted, so a phone taken out of a pocket has its 5 s first.
- **Which leg.** "This device is offline" when the browser says so and something failed. "Your Space isn't answering" when what the Space itself holds does not come. "<machine> isn't answering" when the Space answers for it (a 502 to 504 of its own), is heard while the machine's streams are not, or lists the open conversation's machine as offline. Otherwise only that the connection was lost.
- **A sign-in that has expired** at an access layer is none of these: the line says so at once, with "Sign in again", which comes back to the same place with the box and the unsent messages kept ([auth.md](auth.md#a-sign-in-that-expired)). The Space's own sign-in card says it itself.
- **An address the Space does not know** (a 421, [auth.md](auth.md#host-names)) is said at once too, with the setting that adds it: the page itself loads under any name, and would otherwise look empty.
- **Where.** It lies under the top line, over the page and through a press but for its button, so nothing moves as it comes and goes.
- A read that failed is not an answer: a conversation the list does not have is "not here" only once the Space has said so, and a transcript that could not be read is asked for again.
- **An answer on the page stays there** (`src/web/shell/talk-seen.ts`). A turn whose end the page did not see, since the Space no longer has its run or refuses it, is kept as far as it came until the transcript tells it: one read as the turn began has only the person's message. A long turn of which only the newest part was read gives way to the transcript's the same way.

## Conversations

### The record

One table, `conversations`, in `space.db`, owned by a new service in `src/space/conversations/`:

| Column | Meaning |
| --- | --- |
| `id` | A UUID, stable for life. A runtime's session id can change when it resumes; this does not |
| `place`, `place_ref` | `space`; `app` with the app's name; `project` with the project's id |
| `agent`, `runtime`, `model`, `effort`, `permission` | Who answers and how |
| `sid`, `cwd`, `worktree_id` | The runtime's session and its directory. `cwd` never changes: runtimes key a session by directory |
| `parent_id`, `parent_space`, `depth` | The conversation that started it, and that one's Space when it is another machine |
| `forked_from` | The conversation it was copied from. A fork is not a child |
| `title`, `state`, `run_id`, `unread`, `pinned`, `archived` | What the rail shows |
| `created_at`, `last_active_at` | Unix milliseconds ([time.md](time.md)) |

`state` is `working`, `needs-you`, `failed`, `done` or `idle`, with Develop's meanings ([develop.md](develop.md#data)). `agent_runs` gains `conversation_id`.

A conversation an app started ([talks.md](talks.md)) also has `from`: the app and the thing it is about. Its head says so and leads back to the app.

**Retention.** Conversations are archived by the person, not dropped after ten. Going on in an archived chat or topic (a message, or an order in it) brings it back; a turn the person did not start leaves it where it is, and an archived group takes no message. The transcript itself belongs to the runtime, and a runtime may delete old ones on its own schedule. When it is gone, the conversation opens read-only from the text the search index already holds (`session_messages`), and says so.

### As built: the record beside the stores

The first step does not fold anything in. `conversations` (`src/space/conversations/store.ts`) is one more table, one row per chat session, topic (a group too) and Develop session, and a row holds only what its store has no place for: all the list shows of a chat, the pin and the unread mark of a topic, the id and the parent of a Develop session. The rest is read from the topic's and the Develop session's own rows, and a change made in the list is made there, so the older windows show the same.

- **Id.** Given at boot to what was there before, and to a new chat the moment its turn starts, before the runtime named a session. It stays through every session id a runtime reports. The chat routes answer with it in `x-conversation-id` and take it as `conversationId`, which decides over a `sessionId` sent with it.
- **What is left out.** A session that a topic, a group or a Develop session shows is not listed as a chat too. A Developer session without its Develop session is what is left of a removed one, and is not listed. Nothing else is hidden: a turn an app started carries no mark that would tell it from a person's.
- **State.** `needs-you` while an approval waits, for a topic also when its lead ended a turn with a question, until that was read (Orders goes on listing it as waiting), `working`, `failed`, `done` until read, `idle`. At boot a turn the last process left running reads as `failed` and unread.
- **Children.** `parentId` comes from `delegations` on this machine, and is kept once found. Recent indents children below their parent and places each family by its highest pinned or most recent member; its length counts families, so none is cut. Of more than four children three are shown (the open one first, then those that need the person, work, failed or are unread) and one row counts the others, with the most urgent of their marks, and unfolds them. A child whose parent is archived or not listed stands at the top level.
- **Children on another machine.** Peer lists carry opaque keys (`childKeys`) derived from the destination Space id, agent and run or session of a delegation, the ones from before this too. The merged list matches them with its visible rows and sets `railParentId`, for display only: permissions follow `parentId`. A match is remembered in `conversation_links` by Space ids, as a runtime may name the child's session anew, which the delegating machine never hears. The machine that delegated must send the keys: under a parent on an older Server the child stands at the top level.

| Route | |
| --- | --- |
| `GET /api/conversations[?archived=1]` | `{ ok, conversations, machines, outside }`, this machine's and its peers', newest activity first; the archived ones too when asked. `outside`: Claude Code sessions started outside ai-space, which only Progress shows ([work.md](work.md#work-started-outside-ai-space)) |
| `PATCH /api/conversations/:id` | `{ title?, pinned?, archived?, read?: true }` → `{ ok, conversation }`. A peer's id is `<machine>/<id>`, sent as one encoded segment (`david%2F…`) |
| `GET /api/conversations/:id/transcript` | What the page asks for to show a conversation, by its id alone ([panel.md](panel.md#the-first-requests)) |
| `GET /api/conversations/watch[?open=<id>]` | Server-sent events: `{"type":"changed"}` whenever the list changed, whichever window changed it. `open`, once for each: the conversations the page shows, which send no notification meanwhile ([notify.md](notify.md#conversations)) |

All three are the owner's; an app's token gets 403. The types are in `src/space/conversations/types.ts`.

### Moving the three stores

One writer at each step, so no table disagrees with another:

1. `chat_sessions` is folded in: `SessionStore` keeps its interface and reads and writes `conversations`.
2. `order_topics` and `develop_sessions` gain `conversation_id`. The shared columns move to `conversations`; what only they have (goals, schedules, queued orders, previews) stays in their tables.
3. A backfill makes one row per existing session, topic and Develop session. A session that a topic points at gets one row, not two.
4. The old routes keep their shapes, so the current panel and the phone clients work unchanged until they are moved.

The migration only adds. The old columns are dropped one release after the last reader is gone.

### One agent

The person talks to one identity. What it can do follows from the place, not from choosing a bot:

| Place | Directory | It can |
| --- | --- | --- |
| Space | the workspace | answer, call apps' capabilities, make an app, start children anywhere |
| App | the app's agent directory, as today | read and change the app's content through its CLI and capabilities, start a code child |
| Project | the checkout or a worktree | what the Developer does today |

An app that declares an agent keeps its prompt, tools and skills. Most installed apps declare none (14 of 73 on the Mac do); those get the platform's agent with the app's `AGENTS.md`, manifest and capabilities. The Assistant, Director and Developer stop being separate choices. The Fix Engineer and the page editor stay behind their own buttons, and their conversations are listed like any other.

### Changing an app from its conversation

Content and code are different kinds of change, and the person should not have to say which.

- **Content** (add a record, change a setting) happens in the conversation itself, through the app.
- **Code** happens in a child whose directory is the app's source: a worktree of `app-src/<app>/` when the app has a deploy channel, or `app-src/<app>/` itself for an app made here, which ends in `space app build`. The child shows inside the parent as one block with its state, changed files and a button to open it.

Code always goes to a child for two reasons: a conversation cannot change directory, and the diff, checkpoint and pull request panels work per directory. Deploying through a channel asks the person first, as today.

**Making an app** runs `space app create`, which installs a working tile at once ([app-studio.md](app-studio.md#the-loop)). The new app appears in the rail, and the conversation that asked for it continues in a child at that app.

## Child conversations

`delegations` becomes the general mechanism. Today `DELEGATORS` holds one agent; it is replaced by a rule on conversations.

```
space session spawn --place app:ai-todo --task "…" [--model …] [--machine david]
space session send ID "…"      space session answer ID
space session stop ID          space session list
```

- **Who.** Any conversation may spawn, to a depth of two: Space → app → code. A child at the limit may answer and send to its parent, and gets no spawn command.
- **How many.** Six children running at once under one root; a further spawn is refused with that reason. Both limits are settings.
- **Permission.** A child never has more than its parent. What needs approval is asked in the child and also shows in Needs you and on the child's block in the parent.
- **Results** return as they do now: into the parent's running turn, else as a new turn, with at most four such turns in a row without the person ([orders.md](orders.md#the-result-comes-back)).
- **Stop.** Stopping a parent leaves its children running and says how many there are, with one button to stop them all.
- **Token.** Each turn gets a run token bound to its conversation. It reaches that conversation's own children and nothing else.

The person can open a child and write to it directly.

## Components

Three kinds, from the least freedom to the most:

| Kind | Made by | Drawn by | Exists |
| --- | --- | --- | --- |
| **Card** | an app's tool, after a write | the shell | yes ([chat-cards.md](chat-cards.md)) |
| **App widget** | the app's manifest | the shell, or the app's own frame | yes, on the panel only |
| **Made component** | the agent, as one HTML document | a sandboxed frame | new |

- **In a conversation** the agent shows a widget or a made component by reference. The Server checks the reference and stores it with the reply, so a reload shows it again with current data.
- **Pin** puts any widget or made component on a dashboard. Both places show the same thing, not a copy.
- **A made component** keeps every version and one JSON state (at most 1 MiB) shared by every place it is shown in. Its script may change that state and send a value to its conversation, which arrives as the person's message. The frame has an opaque origin: no Space cookie, no API, no other app's data. A component that needs live data or storage of its own should become an app: `space app create --from-component ID`.

**Cards from another app.** A card may act only on the app of the agent that printed it. With one agent working across apps that rule would leave most cards without Undo, and it cannot simply be relaxed, because a printed line can name any app. So a card may also come from a capability's answer: the bus knows which app it called, and that app owns the card. Printed cards keep today's rule.

## Dashboards

A dashboard is an app of kind `dashboard` with no process, port or source. It is a row in a `dashboards` table (`id`, `title`, `items`, `layout`), listed, pinned and searched like an app. It is also a place, so "put this week's spending next to my todos" said on a dashboard changes that dashboard, through `space dashboard`.

An item is `{ ref, x, y, w, h }`, and `ref` is one of: an app's widget, a whole app, a made component, a conversation, or a link to another dashboard. A dashboard does not draw inside another one.

- **Today's screens become dashboards.** Home is the first. Library becomes All apps.
- **A whole app on a dashboard** is a live frame. Four are live at a time; the others show their icon until clicked.
- **An installed app in a frame has a session of its own.** Its ordinary cookie is `SameSite=Strict` and does not reach a frame on another site, as on loopback, so the panel's own page asks the gateway for a session that only its frame can hold ([app-packages.md](app-packages.md#in-a-frame)). The ordinary session is unchanged.
- **A source app on another site** (most apps of other machines) opens in a tab in a browser, which sends such a frame no sign-in cookie. The desktop client signs the frame in, so there it is inside the shell ([electron-desktop.md](electron-desktop.md#apps-of-other-machines)).

## Peers

Each Space owns its conversations; nothing is copied between machines except the rows needed to draw the rail.

- **List.** `GET /api/peer/conversations?since=` returns changed rows, and a stream reports changes while the shell is open. Both need the existing `agents` scope. The hub keeps the rows in `peer_conversations`, without transcripts.
- **As built** (`src/space/conversations/peers.ts`). The hub asks each peer on a timer, every 5 s while someone looks at the list and once a minute otherwise, and names the digest of the last answer, so an unchanged list is not sent again. The rows are kept in `conversation_peers` by the peer's Space id, so they stay over a restart and a renaming. A peer without the route is asked agent by agent, with no pin, no unread mark and no way to change a row there. A `PATCH` goes through `PATCH /api/peer/conversations/:id`.
- **Identity.** A conversation is `<space id>/<conversation id>`, so renaming a machine breaks nothing.
- **Open, send, steer, stop, approve** go through the forwarding that peers' chats use now. The turn runs on its own machine, with that machine's runtimes and sign-ins.
- **New** has a machine picker, defaulting to this one. A child may be started on another machine, as a delegation can today.
- **Files, changes and terminal** of a peer's project conversation need Develop's routes on the peer side, under a new `develop` scope. Without it the conversation works and those tabs say what to grant.
- **Offline.** Rows stay, muted, with the time last heard. Sending is refused rather than queued.
- **Older peers** without the route appear through their per-agent session lists.
- **Widget actions** on a peer are stripped today. They need forwarding under the `apps` scope before a peer's widget is useful in a conversation.

Merging is one level, as in [peers.md](peers.md#shape): a machine shows its own conversations and those of the machines it lists.

## Remote use

Nothing about how a person reaches a Space changes: the tunnel, sign-in, the mesh, the desktop client and the phone apps stay. Two consequences:

- The desktop client shows the Space's own page, so a new shell reaches it with the Server, not with a client release. It ships a copy of the old panel for Spaces that have no shell yet.
- The Android client's main screen is the shell at `/next`, with its Spaces, terminal, remote desktop and shares around it (mobile/android/README.md#the-shell); an older Space keeps its native launcher.
- The iPhone app shows the shell of the Space itself, so a Server update changes it without a new app. Spaces, the terminal, the remote desktop, sharing and app tabs stay native. An app installed earlier keeps the old routes.

## Where the code goes

| Path | Holds |
| --- | --- |
| `src/space/conversations/` | the record, places, the merged list, its routes |
| `src/space/components/` | made components: versions, state, the frame |
| `src/space/dashboards/` | dashboards and the move from screens |
| `src/web/shell/` | the shell, at `/` ([Where each one opens](#where-each-one-opens)) |

The transcript, composer and panels move out of `src/web/develop/` to where both can import them. No new repository and no new dependency.

## Phases

Each phase is usable by itself and can be the last one. Of phase 5, `/` is the shell in a browser; the old windows stay at `/classic` and in the clients until those have moved, and nothing of theirs is deleted yet.

| | What | Done when |
| --- | --- | --- |
| **0** | Two measurements: app frames inside the shell on each machine; how long each runtime keeps transcripts | A table of results is in this document |
| **1** | `conversations`, the backfill, the peer list | The current panel works unchanged, and one API call lists every conversation of every machine |
| **2** | The shell at `/next`: rail, conversation, right tabs, New, phone layout | The person can work a day in it without opening Chat or Develop |
| **3** | One agent, places, children, making and changing an app | "Make an app that…" and "add … to this app" both finish from one conversation |
| **4** | Components in conversations, dashboards, screens moved | Home is a dashboard, and a component pinned from a conversation shows there |
| **5** | `/next` becomes `/`; Chat, Orders and Develop windows, the Library and the Pager are deleted | Their code is gone from `src/web/`, and the desktop client is released |

Phase 5 is part of the work, not a clean-up for later. Two shells kept side by side would cost more than either. No feature is added to the three old windows from phase 2 on; only faults are fixed.

## Risks

| Risk | Answer |
| --- | --- |
| Old conversations are lost or doubled in the backfill | It only adds rows, runs on a copy of each machine's database first, and compares counts per source |
| The one agent is worse than the Director or Developer at their own work | Places keep their prompts and tools. Phase 3 runs the same ten real requests both ways before the old ones go |
| Children multiply cost | The depth and count limits; the root's block shows its children's total |
| Machines on different versions | The peer list is optional, and an older peer falls back |
| A made component leaks data | Opaque origin, no Space API; values leave only by `send`, shown in the transcript |
| The scope grows | Speech, W-Pages, Live Desk and Remote Desktop are not part of this. They open as they do now |

## Open questions

These are the person's to decide. The first option is what this document assumes.

1. **Orders by voice.** Routed to an existing conversation by the topic model, or always a new conversation?
2. **App conversations and code.** Always a child, or allow small edits directly in `app-src/` for apps made here?
