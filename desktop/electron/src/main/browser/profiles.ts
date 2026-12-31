/**
 * The profiles of the client's browser (docs/browser.md#profiles): each has a name and sign-ins of its
 * own (`browserPartition`). The first, with id "", is always there. Kept in the client's settings, with
 * which one agents use when they name none, and which Chrome profile each was imported from.
 */
import { randomBytes } from "node:crypto";
import { type BrowserKept, type BrowserProfile, browserKept, freeName } from "../../shared/browser.ts";
import type { Ctx } from "../ctx.ts";

const SETTINGS = "browser";

export class Profiles {
  private kept: BrowserKept;

  constructor(private readonly ctx: Ctx) {
    this.kept = browserKept(ctx.settings.feature(SETTINGS));
  }

  all(): BrowserProfile[] {
    return [{ id: "", name: this.kept.first || this.ctx.i18n.t("browserProfileFirst") }, ...this.kept.profiles];
  }

  has(id: string): boolean {
    return !id || this.kept.profiles.some((p) => p.id === id);
  }

  name(id: string): string {
    return this.all().find((p) => p.id === id)?.name ?? "";
  }

  /** The one an agent means: by its name or id, or none named, the one kept for agents. */
  find(said: string): BrowserProfile | undefined {
    const all = this.all();
    return said ? (all.find((p) => p.name === said) ?? all.find((p) => p.id === said)) : all.find((p) => p.id === this.agents);
  }

  /** The profile of an agent's task that names none. */
  get agents(): string {
    return this.kept.agents ?? "";
  }

  /** The one a Chrome profile was imported into before. */
  fromChrome(dir: string): BrowserProfile | undefined {
    return this.kept.profiles.find((p) => p.chrome === dir);
  }

  /** An id nobody has: sign-ins may be put under it before the profile is there to see. */
  freeId = (): string => `p-${randomBytes(5).toString("hex")}`;

  add(id: string, name: string, chrome?: string): void {
    this.keep({ profiles: [...this.kept.profiles, { id, name: freeName(name, this.all()), ...(chrome ? { chrome } : {}) }] });
  }

  rename(id: string, name: string): void {
    const clean = freeName(name, this.all().filter((p) => p.id !== id));
    this.keep(id ? { profiles: this.kept.profiles.map((p) => (p.id === id ? { ...p, name: clean } : p)) } : { first: clean });
  }

  remove(id: string): void {
    this.keep({ profiles: this.kept.profiles.filter((p) => p.id !== id), ...(this.agents === id ? { agents: undefined } : {}) });
  }

  /** The first profile imported into is what agents work with, unless they were given another. */
  brought(id: string): void {
    this.keep({ agents: this.kept.agents ?? id });
  }

  forAgents(id: string): void {
    this.keep({ agents: id });
  }

  private keep(more: Partial<BrowserKept>): void {
    this.kept = { ...this.kept, ...more };
    void this.ctx.settings.setFeature(SETTINGS, this.kept);
  }
}
