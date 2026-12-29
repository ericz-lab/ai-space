# Browser: pages an agent works in and the person can take over

Status: a prototype, off unless `SPACE_BROWSER_ENABLED=1`. It works on one machine: a task's page is taken over at that machine's own panel address. Not built: see [What is missing](#what-is-missing).

## Problem

An agent's work on a website stops where only the person can go on: a sign-in, a code sent to their phone, the last look before something is published. The person is often not at the machine the work runs on.

## Decision

Each task is a page in a headless Chrome on the machine that does the work. One side has the page at a time:

- **The agent** reads it as text and acts on numbered things (`space browser`, [cli.md](cli.md)).
- **The person** has it after the agent's `ask`, or after pressing Take over at `/browser#<task>`. They see the page as pictures and answer with touches and text. While they have it, every act of the agent is refused, looking included, and an answer already on its way is dropped.

Only a person's client opens the view (`personsClient`, [auth.md](auth.md)): the operator's token, which agents hold, gets a 403, so an agent cannot give a page back to itself through this API.

This is not a wall against an agent with a shell on the same machine: it can read the profile's folder. It keeps codes and passwords out of what the model reads in ordinary work.

## Accounts

An account is a Chrome profile in `data/browser/accounts/<name>` (mode 0700). Sign-ins stay there between tasks and restarts, except cookies a site sets for the session only. Chrome's cookie store is not protected by the system keychain (a server has none), so the folder is as sensitive as the sign-ins in it. A profile stays on its machine and is never copied to another. Its Chrome runs while a task uses it.

## Reading a page

`snapshot.ts` runs in an isolated world, out of the page's scripts' reach. A password's value is never in the text. Frames are named and not read.

## The picture

Chrome's screencast sends a JPEG whenever the page changes and nothing while it is still. At most three pictures are on their way to the viewer; of the ones between, only the newest is kept. The screencast has one pixel per pixel of the view, so the page is drawn at twice its size for a phone's screen, and touches are scaled to match. (A screenshot of the still page is as sharp, but one that meets a navigation can hang the page's input for many seconds.) While the person has the page it is laid out at the size of their screen; afterwards it is 1280x800 again.

Text is typed with the phone's own keyboard and sent whole, so an input method works as anywhere else.

## Routes

`src/space/browser/api.ts` lists them. A socket opens with a one-time ticket, as the terminal's does.

## Configuration

```bash
# SPACE_BROWSER_ENABLED=1
# SPACE_BROWSER_CHROME=/path/to/chrome   # unset = Google Chrome or Chromium where they usually are
```

## What is missing

- Other machines: taking over a peer's page from the hub's panel, as [desktop.md](desktop.md#across-machines) does for a screen.
- Which agent may use which account, and how far (read, save a draft, publish).
- Uploads, downloads (refused), frames, and saving a QR code shown on the page.
- Tasks surviving a restart of the Server.
- A place in the panel; the link comes in a notification.
