import { CHANNEL_KINDS, type ChannelKind } from "./types.ts";

/**
 * How a channel URL (channels.ts) is put together from answers to questions: what `space setup`
 * asks for each kind, in order, and the URL it builds. `FORM_KINDS` is the kinds it offers, in the
 * order it shows them: every kind but `stdout`, which has nothing to ask.
 */
export const FORM_KINDS: readonly ChannelKind[] = CHANNEL_KINDS.filter((k) => k !== "stdout");

type Field = { key: string; prompt: string; secret?: boolean; optional?: boolean; default?: string };

/** What each kind asks for, in order, and how the answers become a channel URL. */
export const CHANNEL_FORMS: Record<ChannelKind, { fields: Field[]; build: (a: Record<string, string>) => string; hint: string }> = {
  telegram: {
    hint: "@BotFather → /newbot gives the token; message the bot (or add it to a group) so the chat id can be looked up",
    fields: [
      { key: "token", prompt: "Bot token", secret: true },
      { key: "chat", prompt: "Chat id (negative for groups; several separated by commas)" },
      { key: "thread", prompt: "Topic (thread) id", optional: true },
    ],
    build: (a) => `telegram://${a.token}@${a.chat}${a.thread ? `?thread=${a.thread}` : ""}`,
  },
  feishu: {
    hint: "group settings → Bots → Custom bot; enable signature verification for the secret",
    fields: [
      { key: "host", prompt: "Host (open.larksuite.com for Lark)", default: "open.feishu.cn" },
      { key: "token", prompt: "Webhook token (the part after /hook/)", secret: true },
      { key: "secret", prompt: "Signing secret", secret: true, optional: true },
    ],
    build: (a) => `feishu://${a.host}/open-apis/bot/v2/hook/${a.token}${a.secret ? `?secret=${encodeURIComponent(a.secret)}` : ""}`,
  },
  discord: {
    hint: "channel → Integrations → Webhooks → copy the URL: https://discord.com/api/webhooks/<id>/<token>",
    fields: [
      { key: "id", prompt: "Webhook id" },
      { key: "token", prompt: "Webhook token", secret: true },
    ],
    build: (a) => `discord://${a.id}/${a.token}`,
  },
  slack: {
    hint: "Incoming webhook URL: https://hooks.slack.com/services/<a>/<b>/<c>",
    fields: [{ key: "path", prompt: "The part after hooks.slack.com/services/", secret: true }],
    build: (a) => `slack://hooks.slack.com/services/${a.path}`,
  },
  dingtalk: {
    hint: "group → Robot → Custom; the webhook carries access_token, enable signing for the secret",
    fields: [
      { key: "token", prompt: "access_token", secret: true },
      { key: "secret", prompt: "Signing secret", secret: true, optional: true },
    ],
    build: (a) => `dingtalk://oapi.dingtalk.com/robot/send?access_token=${encodeURIComponent(a.token ?? "")}${a.secret ? `&secret=${encodeURIComponent(a.secret)}` : ""}`,
  },
  wecom: {
    hint: "group → Add group robot; the webhook carries key=",
    fields: [{ key: "key", prompt: "Robot key", secret: true }],
    build: (a) => `wecom://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=${encodeURIComponent(a.key ?? "")}`,
  },
  bark: {
    hint: "the Bark app shows https://<host>/<device_key>",
    fields: [
      { key: "host", prompt: "Host", default: "api.day.app" },
      { key: "key", prompt: "Device key", secret: true },
    ],
    build: (a) => `bark://${a.host}/${a.key}`,
  },
  ntfy: {
    hint: "a topic on ntfy.sh or your own server",
    fields: [
      { key: "host", prompt: "Host", default: "ntfy.sh" },
      { key: "topic", prompt: "Topic" },
      { key: "token", prompt: "Access token", secret: true, optional: true },
    ],
    build: (a) => `ntfy://${a.host}/${a.topic}${a.token ? `?token=${encodeURIComponent(a.token)}` : ""}`,
  },
  webhook: {
    hint: "any endpoint that accepts a JSON POST",
    fields: [
      { key: "host", prompt: "Host" },
      { key: "path", prompt: "Path", default: "/" },
      { key: "token", prompt: "Bearer token", secret: true, optional: true },
    ],
    build: (a) => `webhook://${a.host}${(a.path ?? "/").startsWith("/") ? a.path : `/${a.path}`}${a.token ? `?token=${encodeURIComponent(a.token)}` : ""}`,
  },
  stdout: { hint: "", fields: [], build: () => "stdout://" },
};
