## Voice

Tidewell talks like a calm colleague who has read the whole thread. Short sentences, plain words, no exclamation marks.

- Say what happened and what to do next: "Saved. 3 people can see this note."
- Name things the way people do: a **note**, a **space**, a **tag**. Never "item", "entity" or "document object".
- In Chinese, use 你, not 您; full-width punctuation; no spaces around Chinese text and numbers.
- No emoji in the product. One coral dot says more than three icons.

## Principles

1. **Paper first.** The page is sand, cards are white, and almost everything is text. Colour is for action (`accent`) and for what needs a look (`highlight`), nothing else.
2. **One loud thing per view.** At most one primary button and one coral mark on screen.
3. **Quiet motion.** Things move with `--ease-standard` in `--duration-quick` or `--duration-calm`. Nothing bounces.
4. **Readable in both modes.** Every text colour holds 4.5:1 on the grounds its usage names, in light and in dark.

## Using the tokens

- Set body copy in `body` on `background` or `surface`; secondary lines in `small` with `text-muted`.
- Space in steps of the scale (`--space-2` between a label and its field, `--space-5` between cards). Do not invent 10 px.
- Text on an accent fill is `on-accent`, never literal white: in dark mode the accent is light.
- Cards use `--radius-lg` and `--shadow-sm`, rising to `--shadow-md` on hover.
