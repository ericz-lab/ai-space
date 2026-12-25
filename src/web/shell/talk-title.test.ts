import { expect, test } from "bun:test";
import { shortTitle, talkTitle } from "./talk-title.ts";

test("a title from the first message is its first clause", () => {
  expect(shortTitle("给待办加一个本周视图，先看看现在有什么，再决定怎么分工")).toBe("给待办加一个本周视图");
  expect(shortTitle("What broke the backup last night? It worked before")).toBe("What broke the backup last night?");
  expect(shortTitle("昨晚的备份成功了吗？没有就重跑")).toBe("昨晚的备份成功了吗？");
  expect(shortTitle("买牛奶")).toBe("买牛奶");
  expect(shortTitle("做一个应用，记我每天喝了几杯水，点一下加一杯")).toBe("做一个应用，记我每天喝了几杯水");
});

test("a greeting is not a title, and a point inside a word ends nothing", () => {
  expect(shortTitle("你好，帮我看看备份，谢谢")).toBe("你好，帮我看看备份");
  expect(shortTitle("Update a.ts to version 3.5 today")).toBe("Update a.ts to version 3.5 today");
  expect(shortTitle("看看 https://example.com/a?b=1 说了什么")).toBe("看看 https://example.com/a?b=1 说了什么");
});

test("a long clause is cut, at a word where there are words", () => {
  expect(shortTitle("把家里的电费账单和去年十二月的对一对看看为什么高了这么多钱")).toBe("把家里的电费账单和去年十二月的对一对看看为什么…");
  expect(shortTitle("Compare the electricity bills of this winter with the ones of the last")).toBe("Compare the electricity bills of this winter…");
});

test("a title somebody gave stands", () => {
  const title = "电费，煤气费，水费：全部对账，一项不漏";
  expect(talkTitle({ title })).toBe(title);
  expect(talkTitle({ title, derived: true })).toBe("电费，煤气费，水费");
});
