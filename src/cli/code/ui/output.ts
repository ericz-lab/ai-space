import { type Component, type Focusable, getKeybindings, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ChatStep } from "../../../space/agents/steps.ts";
import { outputLines, summaryOf, toolName } from "./steps.ts";
import type { Strings } from "./strings.ts";
import { bold, clean, dim } from "./theme.ts";

/**
 * A tool's whole output (Ctrl+O), scrolled in the editor's place: opened in the conversation itself it
 * would push the rest away, and closing it would draw the whole screen again.
 */
export class OutputView implements Component, Focusable {
  focused = false;
  private at: number;
  private top = 0;
  private page = 1;
  private last = 0;

  constructor(private readonly steps: ChatStep[], private readonly dirs: string[], private readonly t: Strings, private readonly height: () => number, private readonly close: () => void) {
    this.at = steps.length - 1;
  }

  handleInput(data: string): void {
    const kb = getKeybindings();
    const go = (by: number) => (this.top = Math.max(0, Math.min(this.last, this.top + by)));
    const other = (by: number) => {
      this.at = Math.max(0, Math.min(this.steps.length - 1, this.at + by));
      this.top = 0;
    };
    if (kb.matches(data, "tui.select.cancel") || matchesKey(data, "ctrl+o") || data === "q") this.close();
    else if (kb.matches(data, "tui.select.up")) go(-1);
    else if (kb.matches(data, "tui.select.down")) go(1);
    else if (kb.matches(data, "tui.select.pageUp")) go(-this.page);
    else if (kb.matches(data, "tui.select.pageDown") || data === " ") go(this.page);
    else if (matchesKey(data, "left")) other(-1);
    else if (matchesKey(data, "right")) other(1);
  }

  invalidate(): void {}

  render(width: number): string[] {
    const { t } = this;
    const step = this.steps[this.at]!;
    const command = clean(step.text).trim();
    const body = [...(command.includes("\n") ? command.split("\n").map(dim) : []), ...outputLines(step)].flatMap((line) => wrapTextWithAnsi(line, width));
    this.page = Math.max(3, this.height() - 7);
    this.last = Math.max(0, body.length - this.page);
    this.top = Math.min(this.top, this.last);
    const shown = body.slice(this.top, this.top + this.page);
    return [
      truncateToWidth(`${bold(toolName(step, t))} ${dim(summaryOf(step, this.dirs))}`, width, "…"),
      ...shown,
      ...wrapTextWithAnsi(dim(`${t.lines(this.top + 1, this.top + shown.length, body.length)} · ${t.outputKeys}`), width),
    ];
  }
}
