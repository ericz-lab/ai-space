import { describe, expect, test } from "bun:test";
import { asSaid, correct, correctNamed, type Doc, pieces, type Said, shown, toggle, toShown, toText, typed, typedShown, unsure } from "./spoken-edits.ts";

const doc = (text: string): Doc => ({ text, marks: [] });
const made = (text: string, from = 0) => correct(doc(text), from);
/** Struck words in [ ], the rest as it stands. */
const drawn = (d: Doc) => pieces(d).map((p) => (p.struck ? `[${p.text}]` : p.text)).join("");

describe("what is plainly a correction", () => {
  const cases: [string, string][] = [
    ["明天下午3点开个会，不对，是4点", "明天下午[3点]4点开个会"],
    ["明天下午3点开个会，不对，是4点。", "明天下午[3点]4点开个会。"],
    ["明天下午3点开个会。不对，是4点", "明天下午[3点]4点开个会。"],
    ["明天下午三点开个会，不对，四点半，带上电脑。", "明天下午[三点]四点半开个会，带上电脑。"],
    ["明天下午3点开会，不对，明天下午4点开会。", "明天下午[3点]4点开会。"],
    ["周三下午开会，啊不对，周四。", "[周三]周四下午开会。"],
    ["来三个人，不对，是五个人。", "来[三个]五个人。"],
    ["预算300块，说错了，应该是500块。", "预算[300块]500块。"],
    ["把文件发给小王，不对，小李。", "把文件发给[小王]小李。"],
    ["下周去上海开会，不对，去北京开会。", "下周去[上海]北京开会。"],
    ["3点开会，不是3点，是4点。", "[3点]4点开会。"],
    ["下午3点开会，把刚才说的3点改成4点。", "下午[3点]4点开会。"],
    ["先改标题，再改颜色，算了，后半句不要了。", "先改标题[，再改颜色]。"],
    ["先改标题。再改颜色。刚才那句话不要了。加个按钮。", "先改标题。[再改颜色]加个按钮。"],
    ["打开 AI spec，是 A I S P A C E。", "打开 [AI spec]aispace。"],
    // As the recognizer wrote them (Qwen3-ASR).
    ["明天下午三点开会，说错了，应该是周五下午四点。", "[明天下午三点]周五下午四点开会。"],
    ["约小王周四下午见，不是小王，是小李。", "约[小王]小李周四下午见。"],
    ["把这个功能加到 AI Space 里，是 AI 空格 SPACE。", "把这个功能加到 AI Space 里[，是 AI 空格 SPACE]。"],
    ["把这个功能加到 AI spec 里，是 AI 空格 SPACE。", "把这个功能加到 [AI spec]ai space 里。"],
    ["帮我看一下 Kubernetes 的配置，拼写是 K U B E R N E T E S。", "帮我看一下 Kubernetes 的配置[，拼写是 K U B E R N E T E S]。"],
    ["这个用 coder 来写，q o d e r coder。", "这个用 [coder]qoder 来写。"],
    ["帮我订一张去上海的票，顺便把周报也发了。算了，后半句不要。", "帮我订一张去上海的票[，顺便把周报也发了]。"],
    ["大概5天后，周五天黑前再说，不对，3天后。", "大概[5天]3天后，周五天黑前再说。"],
    ["明天3点见，不对，下午4点。", "明天[3点]下午4点见。"],
    ["开个会，在二楼，不对，在三楼。", "开个会，在[二楼]三楼。"],
    ["let's meet at 3 pm, no, 4 pm.", "let's meet at [3 pm]4 pm."],
    ["send it to Bob on Monday, sorry, Tuesday", "send it to Bob on [Monday]Tuesday"],
    ["Add a button. Make it red. Scratch that. Add a menu.", "Add a button. [Make it red]Add a menu."],
  ];
  for (const [said, want] of cases)
    test(said, () => {
      const d = made(said);
      expect(drawn(d)).toBe(want);
      expect(asSaid(d).text).toBe(said);
    });

  test("corrected twice: the first words are the ones struck", () => {
    const d = made("明天3点开会，不对，4点，不对，5点。");
    expect(drawn(d)).toBe("明天[3点]5点开会。");
    expect(asSaid(d).text).toBe("明天3点开会，不对，4点，不对，5点。");
  });
  test("two corrections of different words", () => {
    const d = made("周三3点开会，不对，4点，不对，周四。");
    expect(drawn(d)).toBe("[周三]周四[3点]4点开会。");
    expect(asSaid(d).text).toBe("周三3点开会，不对，4点，不对，周四。");
    expect(toggle(d, 0).text).toBe("周四3点开会，不对，4点。");
    expect(toggle(d, 1).text).toBe("周三4点开会，不对，周四。");
    expect(toggle(toggle(d, 0), 1).text).toBe("周三3点开会，不对，4点，不对，周四。");
    expect(toggle(toggle(d, 1), 0).text).toBe("周三3点开会，不对，4点，不对，周四。");
  });
});

test("while more is said: another time at once, words taken back or spelled when they are over", () => {
  const live = (text: string) => drawn(correct(doc(text), 0, [], true));
  expect(live("明天3点开会，不对，是4")).toBe("明天[3]4点开会");
  expect(live("先改标题，再改颜色，后半句不要")).toBe("先改标题，再改颜色，后半句不要");
  expect(live("先改标题，再改颜色，后半句不要了，加个按钮")).toBe("先改标题[，再改颜色]，加个按钮");
  expect(live("打开 AI spec，是 A I S P A")).toBe("打开 AI spec，是 A I S P A");
});

describe("what is not one", () => {
  const as_is = [
    "他说这个方案不对，是上个月的版本。",
    "把按钮改成红色。",
    "这个按钮太大了，把按钮改成红色。",
    "这个按钮不要了，删掉。",
    "这不是问题，是特性。",
    "我觉得这个不行，不对，我们再看看。",
    "他3点来，是4点走。",
    "他说：“这个方案不对，是上个月的版本。”",
    "这个按钮不好看，不是按钮，是图标画得不好。",
    "明天下午3点开会，不对，周五4点。",
    "算了，明天再说。",
    "There is no 4 pm meeting, I think.",
    "Is it A or B?",
  ];
  for (const said of as_is) test(said, () => expect(made(said)).toEqual(doc(said)));
  test("only what was spoken asks: what was typed before stands", () => {
    const typed = "明天3点开会，不对，是4点。";
    expect(made(typed, typed.length).text).toBe(typed);
    expect(drawn(made("明天3点开会，不对，是4点", "明天3点开会".length))).toBe("明天[3点]4点开会");
  });
});

describe("the person's own words back", () => {
  test("off and on again, as it was", () => {
    for (const said of ["明天下午3点开个会，不对，是4点。", "先改标题，再改颜色，算了，后半句不要了。", "打开 AI spec，是 A I S P A C E。", "看 Kubernetes，拼写是 K U B E R N E T E S。"]) {
      const d = made(said);
      const off = toggle(d, 0);
      expect(off.text).toBe(said);
      expect(off.marks[0]!.on).toBe(false);
      expect(toggle(off, 0)).toEqual(d);
    }
  });
  test("one that is off is not made again", () => {
    const off = toggle(made("明天3点开会，不对，是4点"), 0);
    expect(correct(off)).toEqual(off);
    expect(unsure(off)).toBe(false);
    expect(drawn(correct({ ...off, text: `${off.text}，在5号楼，不对，6号楼` }))).toBe("明天3点开会，不对，是4点，在[5号]6号楼");
  });
});

describe("writing around it", () => {
  const d = made("明天下午3点开个会，不对，是4点。");
  test("places", () => {
    expect(shown(d)).toBe("明天下午3点4点开个会。");
    expect(toShown(d, 3)).toBe(3);
    expect(toShown(d, 4)).toBe(6);
    expect(toShown(d, d.text.length)).toBe(shown(d).length);
    expect([3, 4, 5, 6, 7].map((p) => toText(d, p))).toEqual([3, 4, 4, 4, 5]);
  });
  test("words before, behind and at the end leave it", () => {
    const before = typedShown(d, `请${shown(d)}`, 1);
    expect(drawn(before.doc)).toBe("请明天下午[3点]4点开个会。");
    expect(before.caret).toBe(1);
    expect(toggle(before.doc, 0).text).toBe("请明天下午3点开个会，不对，是4点。");
    const behind = `${shown(d)}带电脑`;
    expect(toggle(typedShown(d, behind, behind.length).doc, 0).text).toBe("明天下午3点开个会，不对，是4点。带电脑");
  });
  test("written at the very end, the words that asked stay before it", () => {
    const end = made("明天3点开会，不对，是4点");
    const next = `${shown(end)}，带电脑`;
    expect(toggle(typedShown(end, next, next.length).doc, 0).text).toBe("明天3点开会，不对，是4点，带电脑");
  });
  test("a struck word that is deleted into goes, and the correction stands", () => {
    const { doc: left, caret } = typedShown(d, "明天下午34点开个会。", 5);
    expect(left).toEqual(doc("明天下午4点开个会。"));
    expect(caret).toBe(4);
  });
  test("the new word written into is the person's", () => {
    expect(typedShown(d, "明天下午3点45点开个会。", 8).doc).toEqual(doc("明天下午45点开个会。"));
    expect(typed(toggle(d, 0), "明天下午3点开个会，不对，是5点。", 15).marks).toEqual([]);
  });
});

describe("what a model names", () => {
  const ask = (text: string, ...said: Said[]) => correct(doc(text), 0, said);
  test("taken when the words are there", () => {
    expect(drawn(ask("下周去上海，不对，北京。", { kind: "fix", old: "上海", now: "北京", said: "不对，北京" }))).toBe("下周去[上海]北京。");
    expect(drawn(ask("找章伟，弓长张。", { kind: "char", old: "章伟", now: "张伟", said: "弓长张" }))).toBe("找[章伟]张伟。");
    expect(drawn(ask("打开爱斯贝斯，A I space。", { kind: "spell", old: "爱斯贝斯", now: "ai-space", said: "A I space" }))).toBe("打开[爱斯贝斯]ai-space。");
  });
  test("left when they are not, or when it would write words of its own", () => {
    const text = "下周去上海，不对，北京。";
    for (const s of [
      { kind: "fix", old: "上海市", now: "北京", said: "不对，北京" },
      { kind: "fix", old: "上海", now: "深圳", said: "不对，北京" },
      { kind: "fix", old: "北京", now: "上海", said: "下周去上海" },
      { kind: "delete", old: "上海", now: "北京", said: "不对，北京" },
    ] satisfies Said[]) expect(ask(text, s)).toEqual(doc(text));
  });
  test("named late: not over the person's own words", () => {
    const s: Said = { kind: "fix", old: "上海", now: "北京", said: "不对，北京" };
    const d = correctNamed(doc("下周去上海，不对，北京。多穿点"), [s]);
    expect(drawn(d)).toBe("下周去[上海]北京。多穿点");
    expect(correctNamed(toggle(d, 0), [s])).toEqual(toggle(d, 0));
  });
  test("asked only when there may be one", () => {
    expect(unsure(doc("下周去上海，不对，北京。"))).toBe(true);
    expect(unsure(doc("找章伟，伟大的伟。"))).toBe(true);
    expect(unsure(doc("下周去上海开会。"))).toBe(false);
    expect(unsure(made("明天3点开会，不对，是4点。"))).toBe(false);
  });
});
