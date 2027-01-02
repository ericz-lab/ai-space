import { describe, expect, test } from "bun:test";
import { correct, pieces } from "./spoken-edits.ts";
import { joined, tidy, unfilled } from "./spoken-words.ts";

describe("hesitations", () => {
  const cases: [string, string][] = [
    ["嗯，明天早上八点开个会。", "明天早上八点开个会。"],
    ["嗯。明天早晨九点，开个会。", "明天早晨九点，开个会。"],
    ["嗯，呃，明天", "明天"],
    ["开个会，嗯，在二楼。", "开个会，在二楼。"],
    ["我觉得嗯这个不错", "我觉得这个不错"],
    ["开个会，嗯。", "开个会。"],
    ["开个会。嗯，带电脑。", "开个会。带电脑。"],
    ["开个会，嗯", "开个会"],
    ["在二楼啊，不对，在三楼。", "在二楼，不对，在三楼。"],
    ["额，金额是三百。", "金额是三百。"],
    ["是九点。然后呢？呃，那个叫上小王。", "是九点。然后那个叫上小王。"],
    ["那个，帮我看一下这个文件。", "帮我看一下这个文件。"],
    ["改一下标题，就是说，短一点。", "改一下标题，短一点。"],
    ["然后，然后我们走。", "然后我们走。"],
    ["我我觉得可以，你你看看。", "我觉得可以，你看看。"],
    ["Um, let's meet at 3.", "Let's meet at 3."],
    ["I think, um, we should go.", "I think, we should go."],
    ["I think uh we should go", "I think we should go"],
    ["Let's go. Uhm, at nine.", "Let's go. at nine."],
  ];
  for (const [said, want] of cases) test(said, () => expect(unfilled(said)).toBe(want));

  const stays = ["嗯。", "嗯嗯", "好啊，明天见。", "他嗯了一声。", "金额不对。", "哪个？那个，左边的。", "这个，那个，都要。", "我要那个，谢谢。", "我告诉你你别说。", "然后呢？", "那个", "The umbrella is here, uh-huh.", "谢谢你，你真好。"];
  for (const said of stays) test(`stays: ${said}`, () => expect(unfilled(said)).toBe(said));
});

describe("segments", () => {
  test("a full stop at a pause is a comma; one behind a sentence stays", () => {
    expect(joined(["嗯。", "明天早晨九点。", "开个会。"])).toBe("嗯，明天早晨九点，开个会。");
    expect(joined(["把首页的标题改短一点，按钮也换成蓝色的。", "然后发给小王。"])).toBe("把首页的标题改短一点，按钮也换成蓝色的。然后发给小王。");
    expect(joined(["先改标题。", "再改颜色。", "最后把按钮放到右边去。", "发给小王。"])).toBe("先改标题，再改颜色，最后把按钮放到右边去。发给小王。");
    expect(joined(["好吗？", "明天见。"])).toBe("好吗？明天见。");
    expect(joined(["Hello.", "", "Next."])).toBe("Hello. Next.");
  });
  test("spaces go between Chinese characters only", () => expect(tidy("打开 AI 然后 关掉")).toBe("打开 AI 然后关掉"));
});

/** Word by word as Qwen3-ASR sent it (its partials of one recording, a second apart). */
test("drawn while it is said", () => {
  const first = ["嗯，明", "嗯，明天早上八", "嗯，明天早上八点开", "嗯，明天早上八点开个会", "嗯，明天早上八点开个会。"].map((s) => [s]);
  const then = ["不对，是", "不对，是九", "不对，是九点", "不对，是九点，然后呢？", "不对，是九点。然后呢？呃，那个", "不对，是九点。然后呢？呃，那个叫上", "不对，是九点。然后呢？呃，那个叫上小王。"].map((s) => [first.at(-1)![0]!, s]);
  const drawn = [...first, ...then].map((s) => pieces(correct({ text: unfilled(joined(s)), marks: [] }, 0, [], true)).map((p) => (p.struck ? `[${p.text}]` : p.text)).join(""));
  expect(drawn).toEqual([
    "明",
    "明天早上八",
    "明天早上八点开",
    "明天早上八点开个会",
    "明天早上八点开个会。",
    "明天早上八点开个会，不对，是",
    "明天早上[八]九点开个会",
    "明天早上[八点]九点开个会",
    "明天早上[八点]九点开个会，然后呢？",
    "明天早上[八点]九点开个会。然后那个",
    "明天早上[八点]九点开个会。然后那个叫上",
    "明天早上[八点]九点开个会。然后那个叫上小王。",
  ]);
});
