import { describe, expect, test } from "bun:test";
import { addDays, dateIn } from "./time.ts";
import type { Action, ActionInput } from "./types.ts";
import { captureInput, complete, extractWhen, intents, parseConversion } from "./resolve.ts";

/**
 * The command box's deterministic resolver, checked over whole input spaces instead of examples:
 * every currency name, every connector, every way of writing a time of day, every period word.
 * A small reference model states what each phrase means; the resolver must agree on all of them.
 */

const NOW = Date.parse("2026-10-16T23:30:00Z"); // Saturday 17th in Seoul
const TZ = "Asia/Seoul";
const TODAY = dateIn(NOW, TZ);

// ---------------------------------------------------------------- currency

/** Every currency word the box reads, and its ISO code (docs/shortcuts.md). */
const NAMES: Record<string, string> = {
  美元: "USD", 美金: "USD", 刀: "USD", 人民币: "CNY", 元: "CNY", 块: "CNY", 港币: "HKD", 港元: "HKD", 港纸: "HKD",
  欧元: "EUR", 日元: "JPY", 日币: "JPY", 韩元: "KRW", 韩币: "KRW", 英镑: "GBP", 澳元: "AUD", 加元: "CAD", 新加坡元: "SGD", 新币: "SGD", 瑞郎: "CHF", 台币: "TWD", 新台币: "TWD",
  $: "USD", "¥": "CNY", "￥": "CNY", "€": "EUR", "£": "GBP", "₩": "KRW",
};
// `rmb` is in the resolver's table but never reached: any three letters read as a code first, so
// "100 rmb to usd" gives RMB, not CNY. Left out here until that is decided.
const CONNECTORS = ["to", "in", "into", "=", "->", "→", "换成", "换", "兑换成", "兑换", "兑", "转", "等于多少", "是多少", ""];
const partner = (code: string) => (code === "USD" ? "EUR" : "USD");

describe("parseConversion", () => {
  test("every currency word reads as its code, before or after the amount and as the target", () => {
    for (const [name, code] of Object.entries(NAMES)) {
      const other = partner(code);
      expect([name, parseConversion(`100 ${name} to ${other}`)]).toEqual([name, { amount: 100, from: code, to: other }]);
      expect([name, parseConversion(`100${name}换${other}`)]).toEqual([name, { amount: 100, from: code, to: other }]);
      expect([name, parseConversion(`${name}100 in ${other}`)]).toEqual([name, { amount: 100, from: code, to: other }]);
      expect([name, parseConversion(`100 ${other} to ${name}`)]).toEqual([name, { amount: 100, from: other, to: code }]);
      // The same currency on both sides is no conversion.
      expect([name, parseConversion(`100 ${name} to ${code}`)]).toEqual([name, null]);
      // A currency both before and after the amount is not a sentence the box reads.
      expect([name, parseConversion(`${name}100 ${other} to ${partner(other)}`)]).toEqual([name, null]);
    }
  });

  test("three letters that are no currency are words", () => {
    for (const text of ["2026 budget", "100 people", "30 min run", "5 the end"]) expect([text, parseConversion(text)]).toEqual([text, null]);
  });

  test("every connector, any case, a question mark, spaces or none", () => {
    for (const c of CONNECTORS) {
      for (const text of [`100 usd ${c} cny`, `100USD${c}CNY`, `  100 Usd ${c.toUpperCase()} cNy ？`, `100 usd ${c} cny?`]) {
        expect([text, parseConversion(text)]).toEqual([text, { amount: 100, from: "USD", to: "CNY" }]);
      }
    }
  });

  test("amounts: thousands separators (also full-width), decimals; anything else is not a conversion", () => {
    const amounts: [string, number | null][] = [["1,000", 1000], ["1，000", 1000], ["1,000.25", 1000.25], ["0.5", 0.5], ["7", 7], ["1,2,3", 123], [".5", null], ["5.", null], ["-5", null], ["", null], ["1e3", null]];
    for (const [a, n] of amounts) {
      const text = `${a} USD to CNY`;
      expect([text, parseConversion(text)]).toEqual([text, n === null ? null : { amount: n, from: "USD", to: "CNY" }]);
    }
    for (const text of ["100 apples to oranges", "100 USD", "USD to CNY", "100 USD to CNY please", "100 美 to 人民"]) expect([text, parseConversion(text)]).toEqual([text, null]);
  });
});

// ---------------------------------------------------------------- times of day

const DATE: ActionInput = { name: "d", type: "date", label: "Date" };
const TIME: ActionInput = { name: "t", type: "time", label: "Time" };
const PERIOD: ActionInput = { name: "p", type: "period", label: "Period" };
const pad = (n: number) => String(n).padStart(2, "0");

type Phrase = { text: string; h: number; m: number; pm: boolean; am: boolean; night?: boolean };

/** Every way the box reads a time of day, for one hour and minute. */
function phrases(h: number, m: number): Phrase[] {
  const out: Phrase[] = [];
  const bodies: [string, number][] = [[`${h}:${pad(m)}`, m], [`${h}点`, 0], [`${h}点${m}分`, m], [`${h}点${m}`, m], [`${h}点半`, 30]];
  for (const [body, min] of bodies) {
    out.push({ text: body, h, m: min, pm: false, am: false });
    out.push({ text: `上午${body}`, h, m: min, pm: false, am: false });
    out.push({ text: `下午${body}`, h, m: min, pm: true, am: false });
    out.push({ text: `晚上 ${body}`, h, m: min, pm: true, am: false, night: true });
    out.push({ text: `${body}pm`, h, m: min, pm: true, am: false });
    out.push({ text: `${body} am`, h, m: min, pm: false, am: true });
  }
  out.push({ text: `${h}pm`, h, m: 0, pm: true, am: false }, { text: `${h} am`, h, m: 0, pm: false, am: true });
  return out;
}

/** Twelve (or zero) at night: the midnight that ends the day. */
const midnight = (p: Phrase) => Boolean(p.night) && p.h % 12 === 0 && p.h <= 12;

/** The reference: pm adds twelve below noon, 12 am is midnight, twelve at night is 00:00, anything past 23:59 is not a time. */
function expected(p: Phrase): string | undefined {
  let h = p.h;
  if (midnight(p)) h = 0;
  else if (p.pm && h < 12) h += 12;
  if (p.am && h === 12) h = 0;
  return h <= 23 && p.m <= 59 ? `${pad(h)}:${pad(p.m)}` : undefined;
}

const HOURS = [0, 9, 12, 13, 23, 24];
const MINUTES = [0, 7, 59, 60];

describe("extractWhen", () => {
  test("every written time of day, with or without a date in the text", () => {
    for (const h of HOURS) {
      for (const m of MINUTES) {
        for (const p of phrases(h, m)) {
          const want = expected(p);
          const alone = extractWhen(`写报告 ${p.text}`, [DATE, TIME], TZ, NOW);
          expect([p.text, alone]).toEqual([p.text, want ? { text: "写报告", args: { d: midnight(p) ? "tomorrow" : "today", t: want } } : { text: `写报告 ${p.text}`, args: {} }]);
          if (!want) continue;
          // A date in the text stays; the time does not replace it with today.
          expect([p.text, extractWhen(`明天 ${p.text} 写报告`, [DATE, TIME], TZ, NOW)]).toEqual([p.text, { text: "写报告", args: { d: midnight(p) ? addDays(TODAY, 2) : "tomorrow", t: want } }]);
          // A time input on its own reads the same value (captureInput's time path).
          expect([p.text, captureInput(action([TIME]), "t", p.text, TZ, NOW)]).toEqual([p.text, want]);
          // A time is read only when the action also has a date.
          expect([p.text, extractWhen(`写报告 ${p.text}`, [TIME], TZ, NOW).args]).toEqual([p.text, {}]);
        }
      }
    }
  });

  test("twelve at night ends the day named; twelve before dawn starts it, and noon stays noon", () => {
    const cases: [string, string, string][] = [
      ["明天晚上12点 开会", addDays(TODAY, 2), "00:00"], ["明晚12点 开会", addDays(TODAY, 2), "00:00"], ["今晚12点 开会", "tomorrow", "00:00"], ["今天晚上12点半 开会", "tomorrow", "00:30"],
      ["2026-12-31 晚上12点 开会", "2027-01-01", "00:00"], ["今晚8点 开会", "today", "20:00"], ["明天晚上11点 开会", "tomorrow", "23:00"],
      ["明天凌晨12点 开会", "tomorrow", "00:00"], ["明天凌晨3点 开会", "tomorrow", "03:00"], ["tomorrow 12am 开会", "tomorrow", "00:00"], ["tomorrow 12pm 开会", "tomorrow", "12:00"], ["明天12点 开会", "tomorrow", "12:00"],
    ];
    for (const [text, d, t] of cases) expect([text, extractWhen(text, [DATE, TIME], TZ, NOW)]).toEqual([text, { text: "开会", args: { d, t } }]);
    expect(extractWhen("明天中午12点 开会", [DATE, TIME], TZ, NOW).args).toEqual({ d: "tomorrow", t: "12:00" });
    // Without an hour the word is part of the text.
    expect(extractWhen("今晚看电影", [DATE, TIME], TZ, NOW)).toEqual({ text: "今晚看电影", args: {} });
    // A time slot of its own cannot move the date beside it, so it does not take the phrase.
    expect(captureInput(action([DATE, TIME]), "t", "晚上12点", TZ, NOW)).toBeUndefined();
    expect(captureInput(action([DATE, TIME]), "t", "晚上11点", TZ, NOW)).toBe("23:00");
  });

  test("a number that only ends in an hour is no time of day", () => {
    expect(extractWhen("兑换100点积分", [DATE, TIME], TZ, NOW)).toEqual({ text: "兑换100点积分", args: {} });
    expect(extractWhen("buy 100pm things", [DATE, TIME], TZ, NOW)).toEqual({ text: "buy 100pm things", args: {} });
  });

  test("a word that only starts with am or pm is no time of day", () => {
    expect(extractWhen("buy 5 amazing things", [DATE, TIME], TZ, NOW)).toEqual({ text: "buy 5 amazing things", args: {} });
    expect(extractWhen("10:30 amend the doc", [DATE, TIME], TZ, NOW)).toEqual({ text: "amend the doc", args: { d: "today", t: "10:30" } });
  });

  test("day words and ISO dates, anywhere in the text; the first day word wins", () => {
    const days: [string, string][] = [["today", "today"], ["今天", "today"], ["Tomorrow", "tomorrow"], ["明天", "tomorrow"], ["后天", addDays(TODAY, 2)], ["大后天", addDays(TODAY, 3)], ["2026-11-02", "2026-11-02"]];
    for (const [word, value] of days) {
      for (const [text, rest] of [[`${word} ship it`, "ship it"], [`ship ${word} it`, "ship it"], [`ship it ${word}`, "ship it"]] as const) {
        expect([text, extractWhen(text, [DATE], TZ, NOW)]).toEqual([text, { text: rest, args: { d: value } }]);
      }
    }
    // Chinese day words need no spaces; English ones are whole words.
    expect(extractWhen("交报告明天下午", [DATE], TZ, NOW)).toEqual({ text: "交报告 下午", args: { d: "tomorrow" } });
    // What is read out leaves a space, so the words on either side stay apart.
    expect(extractWhen("交2026-11-02报告", [DATE], TZ, NOW)).toEqual({ text: "交 报告", args: { d: "2026-11-02" } });
    expect(extractWhen("写报告15:00提交", [DATE, TIME], TZ, NOW)).toEqual({ text: "写报告 提交", args: { d: "today", t: "15:00" } });
    expect(extractWhen("todays report", [DATE], TZ, NOW)).toEqual({ text: "todays report", args: {} });
    expect(extractWhen("2026-02-30 report", [DATE], TZ, NOW)).toEqual({ text: "2026-02-30 report", args: {} });
    expect(extractWhen("今天 明天", [DATE], TZ, NOW).args).toEqual({ d: "today" });
    expect(extractWhen("明天 2026-11-02", [DATE], TZ, NOW)).toEqual({ text: "2026-11-02", args: { d: "tomorrow" } });
    // Without a date input nothing is read.
    expect(extractWhen("明天 ship", [TIME, PERIOD].filter((i) => i.type !== "period"), TZ, NOW)).toEqual({ text: "明天 ship", args: {} });
  });

  test("every period word, with text on both sides kept apart", () => {
    const periods: [string, string][] = [
      ["this week", "this-week"], ["本周", "this-week"], ["这周", "this-week"], ["这星期", "this-week"], ["本星期", "this-week"],
      ["next week", "next-week"], ["下周", "next-week"], ["下星期", "next-week"],
      ["this month", "this-month"], ["本月", "this-month"], ["这个月", "this-month"],
      ["today", "today"], ["今天", "today"], ["今日", "today"], ["tomorrow", "tomorrow"], ["明天", "tomorrow"],
    ];
    for (const [word, value] of periods) {
      expect([word, extractWhen(`美联储${word}利率`, [PERIOD], TZ, NOW)]).toEqual([word, { text: "美联储 利率", args: { p: value } }]);
      expect([word, extractWhen(word.toUpperCase(), [PERIOD], TZ, NOW)]).toEqual([word, { text: "", args: { p: value } }]);
      expect([word, captureInput(action([PERIOD]), "p", word, TZ, NOW)]).toEqual([word, value]);
    }
    expect(extractWhen("美联储 利率", [PERIOD], TZ, NOW)).toEqual({ text: "美联储 利率", args: {} });
  });
});

// ---------------------------------------------------------------- captured slots

function action(inputs: ActionInput[], over: Partial<Action> = {}): Action {
  return { id: "demo/act", app: "demo", builtin: false, available: true, title: "Act", keywords: [], effect: "read", result: "value", inputs, ...over };
}

describe("captureInput", () => {
  test("a number is taken exactly when it is written plainly and lies within its bounds", () => {
    const bounded = action([{ name: "n", type: "number", label: "N", min: 1, max: 100 }, { name: "free", type: "number", label: "F" }]);
    for (let n = -3; n <= 103; n++) {
      for (const text of [String(n), `${n}.0`, `${n}.5`]) {
        const v = Number(text);
        expect([text, captureInput(bounded, "n", text, TZ, NOW)]).toEqual([text, v >= 1 && v <= 100 ? v : undefined]);
        expect([text, captureInput(bounded, "free", text, TZ, NOW)]).toEqual([text, v]);
      }
    }
    for (const text of ["+5", ".5", "-.5"]) expect([text, captureInput(bounded, "free", text, TZ, NOW)]).toEqual([text, Number(text)]);
    for (const text of ["", "5.", "1e2", "0x10", "Infinity", "NaN", "5 apples", " 5", "1,000"]) expect([text, captureInput(bounded, "free", text, TZ, NOW)]).toEqual([text, undefined]);
    expect(captureInput(bounded, "missing", "5", TZ, NOW)).toBeUndefined();
  });

  test("a choice is the one option whose value or label, in any language and case, is the text", () => {
    const a = action([{ name: "c", type: "choice", label: "C", options: [{ value: "all", label: "Everything" }, { value: "mine", label: "Mine" }, { value: "x", label: "Same" }, { value: "y", label: "same" }] }], { i18n: { zh: { options: { all: "全部", mine: "我的" } } } });
    const cases: [string, string | undefined][] = [["all", "all"], ["ALL", "all"], ["everything", "all"], ["全部", "all"], ["mine", "mine"], ["我的", "mine"], ["Same", undefined], ["none", undefined], ["", undefined]];
    for (const [text, want] of cases) expect([text, captureInput(a, "c", text, TZ, NOW)]).toEqual([text, want]);
    // A task input is matched the same way, by its id or its app · name label.
    for (const [text, want] of [["t1", "t1"], ["market-daily · daily-report", "t1"], ["daily-report", undefined]] as const) expect([text, captureInput(RUN_TASK, "task", text, TZ, NOW)]).toEqual([text, want]);
  });

  test("dates and periods: words become their value, valid literals stay, anything else is refused", () => {
    const a = action([DATE, PERIOD, { name: "s", type: "text", label: "S" }]);
    const dates: [string, string | undefined][] = [["明天", "tomorrow"], ["今天", "today"], ["today", "today"], ["后天", addDays(TODAY, 2)], ["yesterday", "yesterday"], ["2026-11-02", "2026-11-02"], ["2026-02-30", undefined], ["someday", undefined], ["明天 早上", undefined]];
    for (const [text, want] of dates) expect([text, captureInput(a, "d", text, TZ, NOW)]).toEqual([text, want]);
    const periods: [string, string | undefined][] = [["本周", "this-week"], ["last-7-days", "last-7-days"], ["2026-01-01..2026-01-31", "2026-01-01..2026-01-31"], ["2026-01-31..2026-01-01", undefined], ["someday", undefined]];
    for (const [text, want] of periods) expect([text, captureInput(a, "p", text, TZ, NOW)]).toEqual([text, want]);
    expect(captureInput(a, "s", " any text ", TZ, NOW)).toBe(" any text ");
    expect(captureInput(action([TIME]), "t", "下午3点 abc", TZ, NOW)).toBeUndefined();
  });
});

test("complete: exactly when every required input has a value that is not empty", () => {
  const values = [undefined, "", "x", 0, false];
  for (const r1 of [false, true]) {
    for (const r2 of [false, true]) {
      const a = action([{ name: "a", type: "text", label: "A", required: r1 }, { name: "b", type: "text", label: "B", required: r2 }]);
      for (const va of values) {
        for (const vb of values) {
          const filled = (v: unknown) => v !== undefined && v !== "";
          expect([r1, r2, va, vb, complete(a, { a: va, b: vb })]).toEqual([r1, r2, va, vb, (!r1 || filled(va)) && (!r2 || filled(vb))]);
        }
      }
    }
  }
});

// ---------------------------------------------------------------- intents

const CALC: Action = { id: "space/calc", app: "space", builtin: true, available: true, title: "Calculator", keywords: ["calc"], effect: "read", result: "value", inputs: [{ name: "expression", type: "text", label: "Expression", required: true, query: true }] };
const CONVERT: Action = { id: "space/convert", app: "space", builtin: true, available: true, title: "Convert currency", keywords: ["fx"], effect: "read", result: "value", inputs: [] };
const RUN_TASK: Action = {
  id: "space/run-task", app: "space", builtin: true, available: true, title: "Run task", keywords: ["run"], effect: "run", result: "task",
  inputs: [{ name: "task", type: "task", label: "Task", required: true, options: [{ value: "t1", label: "market-daily · daily-report" }, { value: "t2", label: "feed · news-digest" }, { value: "b1", label: "feed · backup" }, { value: "b2", label: "space · backup-verify" }] }],
};
const TODO = action([{ name: "title", type: "text", label: "Title", required: true, query: true }, { name: "due", type: "date", label: "Due" }, { name: "at", type: "time", label: "At" }], { id: "todo/create", app: "todo", title: "Create todo", keywords: ["todo"], effect: "write", result: "receipt", i18n: { zh: { title: "新建待办", keywords: ["待办"] } } });
const NEWS = action([{ name: "period", type: "period", label: "Period", default: "today" }, { name: "q", type: "text", label: "Topic", query: true }], { id: "feed/news", app: "feed", title: "Financial news", keywords: ["news"], description: "markets and rates", i18n: { zh: { title: "财经新闻", keywords: ["新闻"] } } });
const ALL = [CALC, CONVERT, RUN_TASK, TODO, NEWS];

const VOCABULARY = ["", "todo", "待办", "news", "fin", "create", "daily", "backup", "run", "fx", "rates", "明天", "本周", "1 + 2", "100 usd to cny", "report"];
const QUERIES = VOCABULARY.flatMap((a) => VOCABULARY.map((b) => `${a} ${b}`));

describe("intents", () => {
  test("laws over every pair of words: trimmed, order of the catalogue only orders, strong before weak, keys unique", () => {
    const reversed = [...ALL].reverse();
    for (const q of QUERIES) {
      const got = intents(q, ALL, TZ, NOW);
      expect([q, got]).toEqual([q, intents(` ${q}\t`, ALL, TZ, NOW)]);
      if (!q.trim()) expect(got).toEqual([]);
      const keys = got.map((i) => i.key);
      expect([q, new Set(keys).size]).toEqual([q, keys.length]);
      expect([q, [...keys].sort()]).toEqual([q, intents(q, reversed, TZ, NOW).map((i) => i.key).sort()]);
      const strength = got.map((i) => (i.kind === "action" ? i.strong : true));
      expect([q, strength]).toEqual([q, [...strength].sort((x, y) => Number(y) - Number(x))]);
      // A direct result stands alone.
      if (got.some((i) => i.kind !== "action")) expect([q, got.every((i) => i.kind !== "action")]).toEqual([q, true]);
      // The task runner is reached through its tasks only, and a backup task is never strong.
      for (const i of got) {
        if (i.kind !== "action" || i.action.id !== "space/run-task") continue;
        expect([q, i.key.startsWith("task:")]).toEqual([q, true]);
        if (i.key === "task:b1" || i.key === "task:b2") expect([q, i.strong]).toEqual([q, false]);
      }
    }
  });

  test("direct results: arithmetic, and a conversion only with the built-in converter", () => {
    expect(intents("1 + 2", ALL, TZ, NOW)).toEqual([{ kind: "calc", key: "calc", expression: "1 + 2" }]);
    expect(intents("100 usd to cny", ALL, TZ, NOW)).toEqual([{ kind: "convert", key: "convert", action: CONVERT, args: { amount: 100, from: "USD", to: "CNY" } }]);
    expect(intents("100 usd to cny", [CALC, { ...CONVERT, builtin: false }], TZ, NOW).some((i) => i.kind === "convert")).toBe(false);
  });

  test("names and keywords: a whole or leading name is strong and fills the query; a looser one is weak", () => {
    const one = (q: string) => intents(q, ALL, TZ, NOW).map((i) => (i.kind === "action" ? { key: i.key, strong: i.strong, args: i.args } : i.kind));
    expect(one("待办 明天下午3点 交报告")).toEqual([{ key: "todo/create", strong: true, args: { title: "交报告", due: "tomorrow", at: "15:00" } }]);
    expect(one("todo")).toEqual([{ key: "todo/create", strong: true, args: {} }]);
    // An ASCII keyword is a whole word; a longer word is no match.
    expect(one("todos")).toEqual([]);
    expect(one("新闻本周 利率")).toEqual([{ key: "feed/news", strong: true, args: { period: "this-week", q: "利率" } }]);
    expect(one("financ")).toEqual([{ key: "feed/news", strong: true, args: { period: "today" } }]);
    expect(one("rates")).toEqual([{ key: "feed/news", strong: false, args: {} }]);
    expect(one("todo 明天 交报告")).toEqual([{ key: "todo/create", strong: true, args: { title: "交报告", due: "tomorrow" } }]);
    // Of the built-ins only the converter is matched by name; the calculator answers arithmetic only.
    expect(one("fx")).toEqual([{ key: "space/convert", strong: true, args: {} }]);
    expect(one("calc")).toEqual([]);
    // A task whose name merely holds the text is still offered, weakly.
    expect(one("aily-rep")).toEqual([{ key: "task:t1", strong: false, args: { task: "t1" } }]);
    // The task runner's own keyword is not a match; its tasks are, the one typed from its start strongly.
    expect(one("run")).toEqual([]);
    expect(one("daily")).toEqual([{ key: "task:t1", strong: true, args: { task: "t1" } }]);
    expect(one("report")).toEqual([{ key: "task:t1", strong: false, args: { task: "t1" } }]);
    expect(one("backup")).toEqual([{ key: "task:b1", strong: false, args: { task: "b1" } }, { key: "task:b2", strong: false, args: { task: "b2" } }]);
    // An unavailable task runner offers no tasks.
    expect(intents("daily", [{ ...RUN_TASK, available: false }], TZ, NOW)).toEqual([]);
  });

  test("patterns: only the first 32 of an action are read, and they come before name matching", () => {
    const filler = Array.from({ length: 32 }, (_, i) => `filler${i}`);
    expect(intents("记下 开会", [{ ...TODO, patterns: [...filler, "记下 {title}"] }], TZ, NOW)).toEqual([]);
    const one = intents("记下 开会", [{ ...TODO, patterns: [...filler.slice(1), "记下 {title}"] }], TZ, NOW);
    expect(one).toMatchObject([{ key: expect.stringContaining("todo/create:pattern"), strong: true, args: { title: "开会" } }]);
    // One match is what Enter runs; two are ambiguous, each marked.
    expect(one[0]).not.toHaveProperty("ambiguous");
    const two = intents("记下 开会", [{ ...TODO, patterns: ["记下 {title}"] }, { ...TODO, id: "todo/other", patterns: ["记下 {title}"] }], TZ, NOW);
    expect(two.map((i) => i.kind === "action" && i.ambiguous)).toEqual([true, true]);
  });
});
