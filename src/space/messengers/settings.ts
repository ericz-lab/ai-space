import { editEnvFile, parseEnvText, removeEnvText, setEnvText } from "../env-file.ts";
import { APP_ID, Feishu, feishuConfig } from "./feishu.ts";
import { MessengerError, type MessengerService } from "./service.ts";

/** Feishu's app id and secret: in the workspace's `.env`, never answered back, and the connection they make. */

const ID = "SPACE_FEISHU_APP_ID", SECRET = "SPACE_FEISHU_APP_SECRET";
const BLOCK = { header: "# Feishu app, written by Settings › Chat apps (docs/messengers.md)", block: (key: string) => key === ID || key === SECRET };

export class FeishuSettings {
  constructor(private readonly o: { service: MessengerService; env: Record<string, string | undefined>; envFile: string }) {}

  /** Connects when an app is set. */
  start(): void {
    const config = feishuConfig(this.o.env);
    this.o.service.use(config && new Feishu(config), config?.appId ?? null);
  }

  /** What must not leave in an answer. */
  secrets(): string[] {
    return this.o.env[SECRET]?.trim() ? [this.o.env[SECRET].trim()] : [];
  }

  /** Whether the app is set somewhere this cannot change: the service's own environment. */
  async fixed(): Promise<boolean> {
    const file = Bun.file(this.o.envFile);
    const held = (await file.exists()) ? parseEnvText(await file.text()) : {};
    return [ID, SECRET].some((k) => !!this.o.env[k]?.trim() && held[k]?.trim() !== this.o.env[k]?.trim());
  }

  async connect(id: unknown, secret: unknown): Promise<void> {
    if (typeof id !== "string" || !APP_ID.test(id.trim())) throw new MessengerError(400, "appId must be a Feishu App ID, like cli_…");
    if (typeof secret !== "string" || !/^[\x21-\x7e]{8,200}$/.test(secret.trim())) throw new MessengerError(400, "appSecret is not a Feishu App Secret");
    await this.changeable();
    const updates = { [ID]: id.trim(), [SECRET]: secret.trim() };
    editEnvFile(this.o.envFile, (text) => setEnvText(text, updates, BLOCK), { create: true });
    // A person's id belongs to one app: under another one it names nobody.
    const other = this.o.env[ID]?.trim();
    if (other && other !== id.trim()) this.o.service.unbindAll();
    Object.assign(this.o.env, updates);
    this.start();
  }

  async disconnect(): Promise<void> {
    await this.changeable();
    try {
      editEnvFile(this.o.envFile, (text) => removeEnvText(text, [ID, SECRET], BLOCK));
    } catch { /* no .env */ }
    delete this.o.env[ID];
    delete this.o.env[SECRET];
    this.o.service.use(undefined, null);
  }

  private async changeable(): Promise<void> {
    if (await this.fixed()) throw new MessengerError(409, `${ID} and ${SECRET} are set in the service's own environment: change them there`);
  }
}
