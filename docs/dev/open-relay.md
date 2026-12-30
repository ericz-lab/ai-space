# Opening the relay to everybody

The plan for `relay.ai-space.me:8443`, as of 2026-12-29. Not done yet: the relay there still has a list of one Space. How it works and why the numbers are what they are is in [remote.md](../remote.md#who-gets-a-place).

## To decide first

1. **The domain.** One bad page under `ai-space.me` can put the whole domain on the browsers' warning lists, the website with it. A domain used for the relay alone keeps that apart. It has to be chosen before opening: a Space's address contains it, so changing it later means a new certificate and a new pairing for every device, and a release with another `DEFAULT_RELAY`. Recommended: a domain of its own.
2. **Let's Encrypt.** 40 new Spaces a week go without asking anybody. For more, the owner of the domain fills in the [form](https://isrg.formstack.com/forms/rate_limit_adjustment_request) for the limit "New Certificates per Registered Domain"; it takes a few weeks. It is meant for hosting providers and large integrations, so a yes is not certain. The form's own questions were not read (it shows them only in a browser).
3. **The Public Suffix List.** The better way in the long run: browsers would keep the Spaces apart as sites, a warning would hit one Space, and the certificate limit would be per Space. It asks for a reason other than the rate limit (keeping people's Spaces apart is one), a project that is not small, the domain registered for more than two years ahead, and a `_psl` TXT record that stays. It takes long and is hard to undo. For later, with real numbers of use.
4. **The traffic.** What the provider includes a month, and an alarm there. The relay slows everybody down at 1000 GB, counted once; each byte comes in and goes out. Set `relayBytesPerMonth` below what is included.
5. **An address for complaints**, such as `abuse@` the relay's domain, read by somebody, and shown on the website.

## Before

On the machine:

- [ ] `df -h /` and `free -m`. The new program is about 100 MB beside the old one. With less than 500 MB free, make room first.
- [ ] `systemctl cat ai-space-relay` (or the unit's name there): note the program, `--dir`, `--listen`, `--dns` and the list file. The unit in `deploy/relay/` is a template and may differ.
- [ ] How fast the line is and what else uses it; `lineBytesPerSecond` goes to about half of it (it is 10 MB a second unless said).
- [ ] How many certificates the domain got in the last week, from a public certificate log. More than 10 besides the Spaces': lower `certificatesPerWeek`.

At home:

- [ ] `bun run check` on the commit that is deployed.
- [ ] The Servers people install understand the refusals: a release with this change is out. An older one shows the bare word (`wait`, `full`) and otherwise behaves the same.
- [ ] Settings says for `wait` and `full` that there is nothing to do but wait, and asks to hand the name over only for `not-allowed`.

## Step 1: the new program, still with the list

```bash
bun build --compile --target=bun-linux-x64 src/cli/relay-main.ts --outfile ai-space-relay
```

1. Copy it to the machine as `ai-space-relay.new`. Keep the old one: `cp -p ai-space-relay ai-space-relay.before`. Copy the unit too.
2. Move the new one into its place, take `MemoryMax`, `RestartSteps`, `RestartMaxDelaySec` and the `LogRateLimit` lines from the template, `systemctl daemon-reload`, restart. Paired phones are gone for a few seconds.
3. Check: `space relay status --dir …` (the program is `ai-space-relay relay status --dir …`) shows the one Space connected; the phone opens it; the memory is noted. This is the first measurement on Linux, so compare it with the table in remote.md.
4. Leave it for a day. Look at memory, `turned away` and the size of the log.

The one Space takes one certificate from the week's count when it first connects, though it has one already. That is harmless.

## Step 2: open

1. Make an empty `blocked.txt` in the relay's directory, readable by its user.
2. In the unit, `--allow …` becomes `--open --block /var/lib/ai-space-relay/blocked.txt`. For the first week also `--limit newPerDay=5 --limit spaces=100`.
3. `systemctl daemon-reload`, restart.

Check:

- [ ] The known Space is back and its phone works.
- [ ] A new Space on another network, with a fresh workspace: Settings › Connect a device comes to "Ready" by itself, and a phone pairs.
- [ ] `status` shows both; `certificates` went down by one.
- [ ] The new Space's name in `blocked.txt`: within five seconds it is cut, and its Settings say so. Take it out again; it is back within about ten minutes.
- [ ] The website and the other services on the machine answer as before.

After a week without surprises, take the two `--limit` out.

## Afterwards, once a week

`space relay status`: Spaces with many networks or much use, `turned away` by reason, free certificates, memory. A complaint: put the name (the 20 characters before the domain) into `blocked.txt`, with the date and the reason after a `#`.

## The way back

- **Close it to new Spaces, keep those that are in.** Write the names from `status --json` into a file and start with `--allow FILE` again. Nobody who is in notices more than a reconnect.
- **Back to the one Space.** The old list file with `--allow`. The others are told `not-allowed`.
- **The old program.** `ai-space-relay.before` and the old unit. It does not read `spaces.json` and leaves it alone.

In all three the Spaces keep their names and certificates; phones paired before work again once the relay takes their Space.

## Not solved

- One machine, one program: while it is down, nobody gets in from outside.
- Somebody with many addresses can use up the week's certificates or fill the connections. The answer today is by hand: block, or close to new Spaces.
- The numbers were measured on a Mac over the loopback, with no real network between.
- How the relay behaves with hundreds of real Spaces for weeks is not known.
