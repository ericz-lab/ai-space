import { expect, test } from "bun:test";
import { SpokenText } from "./spoken-text.ts";

/** A box spoken and written into: a string is a result; `|` in a written text is the caret, at the end without one. */
function box(before = "") {
  const s = new SpokenText(before);
  const it = {
    hear: (now: string) => (s.hear(now), it),
    write: (next: string) => {
      const at = next.indexOf("|");
      s.edit(next.replace("|", ""), at < 0 ? next.length : at);
      return it;
    },
    is: (text: string) => (expect(s.text).toBe(text), it),
  };
  return it;
}

test("untouched, every result replaces the one before, after what was typed", () => {
  box("typed").hear("hel").is("typed hel").hear("Hello, there").is("typed Hello, there").hear("").is("typed");
  box("").hear("“你好").is("“你好");
  box("a line\n").hear("next").is("a line\nnext");
});

test("typed behind what was said: it stays, earlier words are not revised, and only new ones follow", () => {
  box("看盘的那个").hear("主页是修改、提交，然后").write("看盘的那个 主页是修改、提交，然后（手打）")
    .hear("主页修改，提交，然后").is("看盘的那个 主页是修改、提交，然后（手打）")
    .hear("主页修改，提交，然后推送到GitHub。").is("看盘的那个 主页是修改、提交，然后（手打）推送到GitHub。");
  box().hear("open the").write("open the README").hear("Open the file").is("open the README file").hear("Open the file, please.").is("open the README file, please.");
});

test("typed before anything was heard, and again and again", () => {
  box().write("note:").hear("one").is("note: one").write("note: one ONE").hear("One two").is("note: one ONE two")
    .write("note: one ONE two TWO").hear("One, two, three.").is("note: one ONE two TWO, three.");
});

test("typed in the middle: what is behind it is still revised", () => {
  box().hear("主页是修改然后").write("主页（新）|是修改然后").hear("主页修改，然后推送").is("主页（新）修改，然后推送");
  box().hear("fix the wurld today").write("fix the wo|rld today").hear("fix the world today, then rest").is("fix the world today, then rest");
});

test("what was typed before the dictation is changed: all that was said is still revised", () => {
  box("tpyo").hear("hello wor").write("typo| hello wor").hear("Hello, world.").is("typo Hello, world.");
});

test("deleted words do not come back, and those still to come are added", () => {
  box("a").hear("嗯我们今天开会").write("a |我们今天开会").hear("嗯，我们今天开会吧").is("a 我们今天开会吧");
  box().hear("one two three").write("one two").hear("One, two, three, four").is("one two, four");
  box("draft").hear("not this").write("").hear("Not this. But that.").is("But that.");
});

test("a last word that changes after the edit is added, never left out", () => {
  box().hear("go to the sto").write("go to the sto X").hear("go to the store now").is("go to the sto X store now");
  box().hear("嗯").write("嗯A").hear("我们今天开会").is("嗯A我们今天开会");
  box().hear("version 3").write("version 3 X").hear("version 3.5").is("version 3 X 3.5");
});

test("the same letters typed again are the person's, by where the caret is", () => {
  box().hear("go go").write("go go go").hear("Go, go now").is("go go go now");
});

test("a result that takes words back leaves what the person wrote into", () => {
  box("a").hear("noise").write("a noise b").hear("").is("a noise b").hear("real").is("a noise b real");
});

test("a long dictation is lined up in no time", () => {
  const said = Array.from({ length: 1500 }, (_, i) => `w${i % 97}`);
  const s = box().hear(said.join(" ")).write(`${said.join(" ")} X`);
  const t0 = performance.now();
  s.hear(`other ${said.join(" ")} more`).is(`${said.join(" ")} X more`);
  expect(performance.now() - t0).toBeLessThan(1000);
});
