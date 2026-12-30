import { expect, test } from "bun:test";
import { mdHtml } from "../../web/chat-markdown.ts";
import { finalText } from "../feedback/prompt.ts";
import { endsWithQuestion, lastWords } from "../orders/status.ts";
import { splitChoices } from "./choices.ts";

const reply = "改好了。要我提交吗？\n\n[[choices: 提交并部署 | 只提交 | 只提交 |  ]]\n";

test("the last line's answers come out of the reply, each once", () => {
  expect(splitChoices(reply)).toEqual({ text: "改好了。要我提交吗？", choices: ["提交并部署", "只提交"] });
  expect(splitChoices("[[choices: Go on]]")).toEqual({ text: "", choices: ["Go on"] });
  expect(splitChoices("Pick.\n[[choices: a|b|c|d|e|f|g]]").choices).toHaveLength(6);
  expect(splitChoices("Pick.\n[[choices: /compact | Go on]]").choices).toEqual(["Go on"]);
});

test("only a line of its own at the end counts", () => {
  for (const text of ["Done.", "```\n[[choices: a | b]]\n```", "[[choices: a | b]]\nand more", "it reads [[choices: a | b]]"]) expect(splitChoices(text)).toEqual({ text, choices: [] });
});

test("while it is written its beginning is not shown, and other brackets are", () => {
  const whole = "Commit?\n[[choices: Yes, commit | No]]";
  for (let n = "Commit?\n[".length; n < whole.length; n++) expect(splitChoices(whole.slice(0, n), true).text).toBe("Commit?");
  expect(splitChoices("See\n[docs", true).text).toBe("See\n[docs");
  expect(splitChoices("Commit?\n[[choices: Yes").text).toBe("Commit?\n[[choices: Yes");
});

test("readers without buttons get the reply without the line", () => {
  expect(mdHtml(reply)).not.toContain("choices");
  const text = finalText([JSON.stringify({ type: "result", result: reply })]);
  expect(text).toBe("改好了。要我提交吗？");
  expect(endsWithQuestion(text)).toBe(true);
  expect(lastWords("Ready. Deploy?\n[[choices: Deploy now]]\n〔Status: needs-you〕")).toBe("Ready. Deploy?");
});

test("a line in a code block whose end is missing is no offer, one after a block is", () => {
  for (const text of ["```\n[[choices: a | b]]", "1. ~~~md\n```\n[[choices: a | b]]", "````\n```\n[[choices: a | b]]"]) {
    expect(splitChoices(text)).toEqual({ text, choices: [] });
    expect(splitChoices(text.slice(0, -4), true).text).toBe(text.slice(0, -4));
  }
  expect(splitChoices("```\ncode\n```\n[[choices: a | b]]")).toEqual({ text: "```\ncode\n```", choices: ["a", "b"] });
});
