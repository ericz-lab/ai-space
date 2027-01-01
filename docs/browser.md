# Browser: pages an agent works in and the person can take over

Status: a prototype, off unless `SPACE_BROWSER_ENABLED=1`. It needs [ego lite](#ego), or [the desktop client](#in-the-client), on the machine the work runs on. The person takes a page over at that machine's panel or at a hub's ([Across machines](#across-machines)). Not built: see [What is missing](#what-is-missing).

## Problem

An agent's work on a website stops where only the person can go on: a sign-in, a code sent to their phone, the last look before something is published. The person is often not at the machine the work runs on.

## Decision

Each task is a space of its own in ego lite, or a tab of the desktop client's browser, on the machine that does the work. One side has the page at a time:

- **The agent** reads it as text and acts on numbered things, or on a point of a screenshot (`space browser`, [cli.md](cli.md)).
- **The person** has it after the agent's `ask`, or after pressing Take over at `/browser#<task>`. They see the page as pictures and answer with touches and text. While they have it, every act of the agent is refused, looking included, and an answer already on its way is dropped.

Only a person's client opens the view (`personsClient`, [auth.md](auth.md)): the operator's token, which agents hold, gets a 403, so an agent cannot give a page back to itself through this API.

This is not a wall against an agent with a shell on the same machine: it can drive ego itself. It keeps codes and passwords out of what the model reads in ordinary work.

## ego

ego lite is a Chromium the person and agents share. A task is one `ego-browser nodejs` script that lives as long as the task (`bridge.ts`), connected to the Server over a loopback socket with a random path. When the socket closes, also because the Server died, the script ends its space, so nothing is left open. Spaces ai-space did not make are never touched.

The first version started its own headless Chrome with fresh profiles. Sites met a new device that says it is automated: on 2026-12-28 X answered its sign-in page with an error, and Xiaohongshu stopped the sign-in ("IP at risk", 300012), while the same account in ego on the same network opened as usual. In ego the person is already signed in, in the browser they use anyway, so most tasks need no sign-in at all. The cost: ego has to be installed, on a machine with a desktop session.

An account is one of ego's profiles (`space browser accounts --in ego`); without `--account` it is ego's default one. Sign-ins stay in ego.

## In the client

The desktop client has a browser of its own (Space › Browser): a window with tabs, the person's and those of agents' tasks side by side. It is the Chromium the client already carries, so nothing is installed for it. `space browser open --in client` opens a task there; without `--in`, what `SPACE_BROWSER_IN` names is used, else ego where it is installed, else the client.

- **Profiles.** <a id="profiles"></a>As in Chrome, each profile has tabs and sign-ins of its own, and a name. The first is always there; "+" in the bar makes another, and its menu renames it, gives it to agents, or deletes it with its sign-ins (not while a task is in it). `profiles.ts` keeps them in the client's settings.
- **Tasks.** Each task is a space of its own beside the profiles, with every page it opened; its sign-ins are those of the profile it is in. Without `--account` that is the one marked AI: the first profile, until the person imports into another or marks one. `--account` names a profile, and `space browser accounts` lists them. The bar shows the tabs of one space at a time. A task that starts, opens a page or closes one changes nothing in the space the person is at, nor takes their keyboard; a page handed to them comes up by itself only while they are not in this window. Ending a task's space ends the task.
- **Sign-ins** are kept in a session for each profile (`persist:browser`, `persist:browser-<id>`), apart from every Space's. On disk their values are sealed with a key in the system's keychain (`enableCookieEncryption`, `package.ts`); a client run from source with the stock Electron keeps them as plain text, so sign in there with test accounts only. The person signs in once, by hand; the next task finds it.
- **The link.** The client connects to the Space on this computer (`GET /api/browser/engine`), and to no other: agents elsewhere would work with the sign-ins kept here. One socket carries every task. When it closes, the tasks end. It is refused to an agent's token.
- **Handing over.** The strip over a task's page says who has it, with Take Over and Give Back; `/browser#<task>` on a phone works as with ego.
- **What a page sees.** Its pages name themselves Chrome, of the Chromium version they run on, as ego's do; an Electron name gets less from many sites, or nothing. This is the user agent and `navigator.userAgentData`. Nothing else is imitated: no `Sec-CH-UA` headers are sent (Electron sends none), and no check a site makes is answered for the person. Google does not support signing in from a browser inside an app and may refuse it; use ego or Chrome for such an account.
- **Reading** is `look.ts`, run in an isolated world. It reads open shadow roots and frames of the same site; a frame of another site is only named. A covered thing is not clicked, and the answer says what covers it.
- **Covered windows.** macOS stops the frames of a window nobody can see, and Chromium then holds clicks back. A task's page has focus emulation on, which keeps it drawing.

### Sign-ins from Chrome

"Import from Chrome" in the window's bar (macOS only) brings sign-ins over, so that the person need not sign in again. The sheet lists Chrome's profiles; pressing one, or "Import All" for each of them, copies all its sign-ins into a new profile here with the same name, or, imported before, into the profile it went to then. The first profile imported into becomes the agents' one, if none was marked. It is a copy made once: signing in or out in Chrome later changes nothing here until the person imports again.

- **Only the person starts it**, in that sheet. No command, route or agent's task can. Agents that work in that profile can then use every one of those sites as the person, and the sheet says so.
- **What is read.** `chrome-cookies.ts` copies the profile's cookie database, reads the copy and deletes it. Chrome's files are not written. To open the values, macOS asks the person for Chrome's key in the Keychain ("Chrome Safe Storage"). Values go straight into the client's session: none is logged, shown, or sent to the Server.
- **Access.** macOS 27 refuses an app that reads another's folder without asking the person. The sheet then offers two ways. "Choose Folder" is the system's folder panel, already at Chrome's folder: macOS should open a folder chosen there to the client. In the one real import so far the first look after the panel was still refused and a later one worked, and it is not proved that the panel was what allowed it; the client looks again for three seconds. "Allow by Dragging" is Full Disk Access, with the [permission helper](electron-desktop.md#the-permission-helper)'s icon to drag into its list: wider, since the client may then read the whole disk.
- **What does not come.** Saved passwords, extensions, a site's local storage, and cookies partitioned by the site around them. A site that ties a session to the browser it began in, as Google can, may ask for a new sign-in.

Permissions a page asks for are refused, and so are downloads while an agent has the page. Closing the window while tasks are open only hides it.

## What an agent is told

Where the browser is on, the prompt of every agent a person talks to, Space Assistant's and the Developer's alike, says how to use it (`BROWSER_RULE`, `src/space/browser/prompt.ts`): use it rather than another browser a skill offers (the `ego-browser` skill asks to be read whenever a browser is needed, and a model followed it), act by number, hand a sign-in, a code or a check to the person with `ask` and go on when it returns, and ask before paying, sending, publishing or deleting. An app's agent is also told to keep to another browser its app's instructions name. Not told: the Fix Engineer and the page editor, which do one job; a turn without a run token (another Space's delegate); and a Develop session opened as its runtime's own CLI.

## Reading a page

What follows is ego's.


The text is ego's own snapshot: things that can be acted on are numbered (`@3`), and a password shows only as filled. It is cut at 20,000 characters. ego 0.6.6.20 writes `[ref=3, …]` instead; that is turned into `@3 […]`.

Every raw DevTools call makes ego forget its numbers, and a page somebody watches needs one for each picture. So when ego calls a number stale, the locator it wrote beside that number is tried (`role:button[name="Save"]`); ego refuses one that fits several elements. After a new document none is kept.

### What has no number

This and [press and hold](#press-and-hold) work in ego only; in the client's browser they are refused.

A canvas has no number in the snapshot, nor has a picture that is not a link, and a number says nothing about where inside a thing to press. `click` and `hold` therefore also take a point in place of the number:

```bash
space browser screenshot 3f2a page.png
space browser click 3f2a 420,260
```

The point is in the pixels of `screenshot`, from its top left corner. The screenshot shows what is in sight, one pixel for each CSS pixel, also on a screen with twice as many, so a place read from the picture is the place to name. A point outside it is refused. A snapshot covers the whole page and a screenshot does not: for what is further down, scroll there first (`press ID ArrowDown`).

### Press and hold

```bash
space browser hold 3f2a @3                      # one second
space browser hold 3f2a 420,260 --for 2s        # 100 ms to 10 s
space browser hold 3f2a 420,260 --touch         # with a finger
```

A hold is real input: down, the wait, up. With the mouse the page gets pointer and mouse events and, at the end, a click; it gets no touch events, as from any mouse. `--touch` is for a page that listens to those only: pointer and touch events while it lasts, the mouse events only after it.

Nothing stays pressed when a hold is cut short. It ends at once, with the button up, when the person takes the page or is asked for it, when the task is closed and when the Server dies; the page sees a shorter press, click included. One case is late: while the person has the space in ego's own window, ego refuses the release too, and it is made up for when ego lets the task go on.

A thing in a frame of the page can be clicked by its number but not held; name its point.

## The picture

Chrome's screencast sends a JPEG whenever the page changes and nothing while it is still. At most three pictures are on their way to the viewer; of the ones between, only the newest is kept. While the person has the page it is laid out at the size of their screen; afterwards it has the size of its window in ego again.

Text is typed with the phone's own keyboard and sent whole, so an input method works as anywhere else. It is sent by its button, by return, and by the next touch on the page, so it always lands in the field it was typed for. While the keyboard is up, the page is laid out in the room above it, with the field in sight.

Some sites only fit a computer's screen, whatever they say. When much of a page's text starts past the right edge of the phone, or the browser had to draw it wide, it is laid out 1280 pixels wide and shown whole: two fingers zoom, one moves, and touching a field zooms in on it. The Desktop button switches by hand, and the choice stays for that site while the view is open. Its pictures are several times larger, so it is slower on a thin connection.

The screencast has the pixels of the computer's own screen: on ThinkBook's, at 125 %, a phone got a blurred page. Where the pictures come out smaller than asked for, each only says that something changed, and a screenshot is sent in its place (about 70 ms there).

No picture is over 1 MB, the most a connection between machines carries in one message: a larger one is not sent, and the page is drawn at a lower scale.

A picture whose shape is not the one asked for is not shown, and the size is set again: on 2026-12-29 ego once put a page back to its window's size, cause unknown.

A sideways swipe drags what is under the finger, as slider checks want; up and down scrolls. The Drag button drags in every direction.

## Across machines

The hub needs no browser of its own. `/browser#<peer>/<task>` at the hub's panel opens a page on a peer: the hub forwards the request for a ticket and bridges the socket over the [connection](app-packages.md#connected-space-api), as the desktop's ([desktop.md](desktop.md#across-machines)).

- **Scope.** The peer serves three routes under the peer scope `browser`: the list, `view` and the socket. Opening a page, reading it and acting on it are not among them. Full trust includes the scope.
- **A person.** The hub checks that a person's client asks, then forwards; the peer takes the hub's word. An agent at the hub gets the 403 it gets at home.
- **The notification.** The peer publishes `space/browser.asked` `{ id, name }`. The hub mirrors it with the peer's other events, reads the task, and, if it still waits for the person, notifies through its own channels with its own address. That needs the scope `events` too, and takes up to the 30 seconds between two readings. The peer notifies as well, with its own address.

Tried on 2026-12-29 from a Mac as the hub with ThinkBook as the peer, both temporary Servers, over an SSH tunnel: sign in on the phone's page, slider, give back, the agent goes on. A tap brought the keyboard after 0.4 to 1.8 s (0.06 s with the page on the Mac itself); a picture of 500 KB took 2 to 3 s.

## Routes

`src/space/browser/api.ts` lists them. A socket opens with a one-time ticket, as the terminal's does.

## Configuration

```bash
# SPACE_BROWSER_ENABLED=1
# SPACE_BROWSER_EGO=/path/to/ego-browser   # unset = on the search path, then ~/.local/bin
# SPACE_BROWSER_IN=client                  # ego or client, for a task that names neither; unset = ego where installed, else the client
```

## What is missing

- Telling the hub at once that a page waits, instead of within 30 seconds.
- Which agent may use which account, and how far (read, save a draft, publish).
- Uploads and downloads from the phone, and saving a QR code shown on the page.
- Tasks surviving a restart of the Server.
- A place in the panel; the link comes in a notification.
- In the client: pressing and holding, clicking a point of the screenshot, importing sign-ins on Windows and Linux, Chrome extensions, saved passwords, frames of other sites in what an agent reads, and a browser on a machine without the client running.
