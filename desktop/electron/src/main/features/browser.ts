/**
 * The client's browser (docs/browser.md#in-the-client): the person's window (Space › Browser), and the
 * same browser offered to the Space on this computer for its agents' tasks, over one socket
 * (src/space/browser/client.ts). Only the Space of this computer: another one's agents would work with
 * the sign-ins kept here.
 */
import { messageParts } from "../../shared/browser.ts";
import { isLocalSpace } from "../../shared/preview.ts";
import { ClientBrowser } from "../browser/window.ts";
import type { Fields } from "../browser/page.ts";
import type { Ctx, Feature } from "../ctx.ts";
import { sessionCookies } from "../protocol.ts";
import { spaceSocketHeaders, spaceSocketUrl } from "../space-socket.ts";
import type { Space } from "../spaces.ts";
import type { SocketLike } from "../voice-flow.ts";
import { headerSocket } from "../voice-space.ts";

const ENGINE = "/api/browser/engine";
const LOOK_EVERY_MS = 10_000;

const isFields = (v: unknown): v is Fields => !!v && typeof v === "object" && !Array.isArray(v);

export const browserFeature: Feature = {
  name: "browser",
  register(ctx) {
    const browser = new ClientBrowser(ctx);
    ctx.menu.add("space", { id: "browser.open", label: () => ctx.i18n.t("browserMenu") }, () => browser.show());
    if (ctx.flags.screenshot || ctx.flags.selftest) return;
    const link = new EngineLink(ctx, browser);
    const timer = setInterval(() => void link.look(), LOOK_EVERY_MS);
    timer.unref?.();
    ctx.spaces.onChange(() => void link.look());
  },
};

/** The socket to this computer's Space, opened while that Space has agents' browser switched on. */
class EngineLink {
  private socket: SocketLike | null = null;
  private looking = false;

  constructor(
    private readonly ctx: Ctx,
    private readonly browser: ClientBrowser,
  ) {}

  async look(): Promise<void> {
    if (this.socket || this.looking) return;
    const space = this.ctx.spaces.all().find((s) => isLocalSpace(s.conn.url) && s.monitor.status.kind === "ready");
    if (!space) return;
    this.looking = true;
    try {
      const said = await space.client.get("/api/browser");
      if (isFields(said) && said.enabled === true) await this.connect(space);
    } catch {
      // A Space without it, or one that is just starting: asked again.
    } finally {
      this.looking = false;
    }
  }

  private async connect(space: Space): Promise<void> {
    const url = spaceSocketUrl(space.conn.url, ENGINE);
    if (!url) return;
    const ws = headerSocket(url, spaceSocketHeaders(space.conn.url, await sessionCookies(space, url.replace(/^ws/i, "http")), space.session.getUserAgent()));
    this.socket = ws;
    ws.onopen = () => this.ctx.log("browser: offered to this computer's Space");
    ws.onmessage = (e) => void this.asked(ws, e.data);
    ws.onclose = () => {
      if (this.socket !== ws) return;
      this.socket = null;
      this.browser.endAll();
    };
  }

  private async asked(ws: SocketLike, data: unknown): Promise<void> {
    if (typeof data !== "string") return;
    const m: unknown = JSON.parse(data);
    if (!isFields(m)) return;
    const task = String(m.task);
    const say = (o: Fields) => {
      if (this.socket !== ws) return;
      for (const part of messageParts(JSON.stringify(o))) ws.send(part);
    };
    try {
      if (m.op === "profiles") return say({ id: m.id, value: { profiles: this.browser.accounts() } });
      const value = m.op === "open"
        ? { account: await this.browser.open(task, { name: String(m.name ?? ""), account: String(m.account ?? "") }, (event, more) => say({ ...more, event, task })) }
        : await this.browser.act(task, String(m.op), m);
      say({ id: m.id, value });
    } catch (e) {
      say({ id: m.id, error: (e instanceof Error ? e.message : String(e)).slice(0, 500) });
    }
  }
}
