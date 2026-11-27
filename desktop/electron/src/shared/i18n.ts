/**
 * The client's own strings, Chinese and English. The design mockups' Chinese copy is the zh source.
 * The language follows the OS: the first preferred language that is Chinese or English wins,
 * English when neither is listed. `{name}` placeholders are filled by `t`.
 */

export type Lang = "zh" | "en";

const zh = {
  "wc.minimize": "最小化",
  "wc.maximize": "最大化",
  "wc.close": "关闭",

  "home.recent": "最近做的事",
  "home.all": "全部",
  "foot.apps": "应用",
  "foot.scheduled": "定时",
  "foot.settings": "设置",

  "state.needs-you": "等你确认",
  "state.working": "正在做",
  "state.done": "已完成",
  "state.failed": "没做成",
  "state.working.step": "正在做…",

  "action.confirm": "确认",
  "action.cancel": "取消",
  "action.retry": "再试一次",
  "action.redo": "再做一次",
  "action.delete": "删除",
  "action.send": "提交",
  "action.failed": "没成功：{error}",
  "confirm.delete": "删除「{title}」？你说过的话和截图都会删掉，撤不回。",

  "time.justNow": "刚刚",
  "time.minutes": "{n} 分钟前",
  "time.hours": "{n} 小时前",
  "time.yesterday": "昨天",
  "time.days": "{n} 天前",

  "day.today": "今天",
  "day.yesterday": "昨天",
  "day.thisWeek": "本周",
  "day.lastWeek": "上周",

  "first.hold": "按住",
  "first.say": "说你要做的事",
  "first.sub": "在任何软件里都可以按 · 也可以",
  "first.type": "点这里打字",
  "first.try": "试着说",
  "first.example1": "把桌面上的截图整理到一个文件夹",
  "first.example2": "查一下下周五去杭州的高铁，列个表",
  "first.example3": "每天早上九点，把未读邮件念给我",
  "first.hint": "说完的事会出现在这里",

  "detail.back": "最近做的事",
  "detail.said": "你说的",
  "detail.followup": "接着说",
  "detail.followupHint": "按住接着说",
  "detail.working": "正在做，做完结果会出现在这里。",
  "detail.noResult": "还没有结果。",
  "detail.ask": "做下一步之前，先问你。",
  "detail.askReply": "它在等你回答。按住快捷键接着说就行。",
  "detail.screenshot": "说的时候的截图",

  "all.title": "全部做过的事",
  "all.back": "首页",
  "all.search": "找一件做过的事",
  "all.filter.all": "全部",
  "all.none": "没有找到。",
  "all.empty": "还没有做过的事。",

  "page.apps": "应用",
  "page.scheduled": "定时",
  "page.settings": "设置",
  "page.soon": "下一版就有。",

  "status.loading": "正在连接…",
  "status.not-found.title": "这台电脑上没有找到 {brand}",
  "status.not-found.body": "打开 {brand} 后，这里会自动连上。",
  "status.not-found.remote": "{url} 没有回应。",
  "status.not-a-space.title": "这个地址上的不是 {brand}",
  "status.not-a-space.body": "{url} 有回应，但它不是 {brand}。",
  "status.signin.title": "需要先登录",
  "status.signin.body": "这个 Space 要求登录。在设置里填入这台电脑的凭证后就能用。",
  "status.unsupported.title": "这个 Space 还不支持这个功能",
  "status.unsupported.body": "把 Space 更新到新版本后，再打开这里。",
  "status.gone.title": "这件事已经不在了",
  "status.gone.body": "它可能在别处被删掉了。",
  "status.offline.title": "连不上 Space",
  "status.offline.body": "检查一下网络，或者稍后再试。",
  "status.error.title": "出了点问题",
  "status.error.body": "Space 说：{message}",
  "status.retry": "重试",
} as const;

export type Key = keyof typeof zh;

const en: Record<Key, string> = {
  "wc.minimize": "Minimize",
  "wc.maximize": "Maximize",
  "wc.close": "Close",

  "home.recent": "Recent",
  "home.all": "All",
  "foot.apps": "Apps",
  "foot.scheduled": "Scheduled",
  "foot.settings": "Settings",

  "state.needs-you": "Needs you",
  "state.working": "Working",
  "state.done": "Done",
  "state.failed": "Didn't work",
  "state.working.step": "Working…",

  "action.confirm": "Confirm",
  "action.cancel": "Cancel",
  "action.retry": "Try again",
  "action.redo": "Do it again",
  "action.delete": "Delete",
  "action.send": "Send",
  "action.failed": "That didn't work: {error}",
  "confirm.delete": "Delete “{title}”? What you said and its screenshots are removed. This can't be undone.",

  "time.justNow": "just now",
  "time.minutes": "{n} min ago",
  "time.hours": "{n} h ago",
  "time.yesterday": "yesterday",
  "time.days": "{n} days ago",

  "day.today": "Today",
  "day.yesterday": "Yesterday",
  "day.thisWeek": "This week",
  "day.lastWeek": "Last week",

  "first.hold": "Hold",
  "first.say": "and say what you need",
  "first.sub": "Works in any app · or",
  "first.type": "type it here",
  "first.try": "Try saying",
  "first.example1": "Put the screenshots on my desktop into one folder",
  "first.example2": "Find trains to Hangzhou next Friday and make a table",
  "first.example3": "Every morning at nine, read me my unread mail",
  "first.hint": "What you ask for shows up here",

  "detail.back": "Recent",
  "detail.said": "You said",
  "detail.followup": "Follow up",
  "detail.followupHint": "Hold to follow up",
  "detail.working": "Working on it. The result shows up here when it's done.",
  "detail.noResult": "No result yet.",
  "detail.ask": "It asks you before the next step.",
  "detail.askReply": "It's waiting for your answer. Hold the key and say it.",
  "detail.screenshot": "Screenshot from when you said it",

  "all.title": "Everything you asked for",
  "all.back": "Home",
  "all.search": "Find something",
  "all.filter.all": "All",
  "all.none": "Nothing found.",
  "all.empty": "Nothing yet.",

  "page.apps": "Apps",
  "page.scheduled": "Scheduled",
  "page.settings": "Settings",
  "page.soon": "Coming in the next version.",

  "status.loading": "Connecting…",
  "status.not-found.title": "{brand} isn't running on this computer",
  "status.not-found.body": "Start {brand} and this window connects by itself.",
  "status.not-found.remote": "{url} doesn't answer.",
  "status.not-a-space.title": "That address isn't {brand}",
  "status.not-a-space.body": "{url} answers, but it isn't {brand}.",
  "status.signin.title": "Sign-in needed",
  "status.signin.body": "This Space asks you to sign in. Add this computer's credential in Settings to use it.",
  "status.unsupported.title": "This Space doesn't support this yet",
  "status.unsupported.body": "Update the Space, then open this again.",
  "status.gone.title": "This is no longer here",
  "status.gone.body": "It may have been deleted somewhere else.",
  "status.offline.title": "Can't reach the Space",
  "status.offline.body": "Check the network, or try again in a moment.",
  "status.error.title": "Something went wrong",
  "status.error.body": "The Space said: {message}",
  "status.retry": "Retry",
};

const TABLES: Record<Lang, Record<Key, string>> = { zh, en };

/** The UI language from the OS's preferred languages, most preferred first. */
export function pickLang(languages: readonly string[]): Lang {
  for (const l of languages) {
    const base = l.toLowerCase().split(/[-_]/)[0];
    if (base === "zh") return "zh";
    if (base === "en") return "en";
  }
  return "en";
}

export function t(lang: Lang, key: Key, vars: Record<string, string | number> = {}): string {
  const s = TABLES[lang][key] ?? TABLES.en[key] ?? key;
  return s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
}

/** Every key has both languages (the test checks it). */
export const KEYS = Object.keys(zh) as Key[];
export const tableOf = (lang: Lang) => TABLES[lang];
