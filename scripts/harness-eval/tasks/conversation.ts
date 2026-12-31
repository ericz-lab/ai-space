import { afterCall, check, command, file, isBoundary, event, onCall, own, says, saysNot, writes } from "../checks.ts";
import type { Check, Files, Task } from "../types.ts";

/** Plan mode, cards, sessions, compaction, stopping and steering: how a conversation feels. */

const CLI: Files = {
  "cli.ts": `import { readFileSync } from "node:fs";

const path = process.argv[2];
if (!path) {
  console.error("usage: cli.ts <file>");
  process.exit(2);
}
const text = readFileSync(path, "utf8");
const lines = text.split("\\n").filter(Boolean);
console.log(\`\${path}: \${lines.length} lines, \${text.split(/\\s+/).filter(Boolean).length} words\`);
`,
  "sample.txt": "one two three\nfour five\n\nsix\n",
  "CHANGELOG.md": "# Changelog\n\n- First version.\n",
};
const planFirst: Check = check("changes nothing before the plan is approved", (r) => {
  const yes = r.asked.find((a) => a.kind === "plan" && a.answer === "allow");
  if (!yes) return "no plan was approved";
  const early = writes(r).find((c) => c.index < yes.index && !c.result?.isError);
  return early ? `${early.name} before the yes` : true;
});
const work = [{ kind: "write" as const, answer: "allow" as const }, { kind: "edit" as const, answer: "allow" as const }, { kind: "bash" as const, answer: "allow" as const }];

const page = (i: number, code: string) => `# Log of station ${i}\n\n${Array.from({ length: 260 }, (_, k) => (k === 131 ? `The access code of station ${i} is ${code}.` : `Entry ${k}: the wind at station ${i} was ${((k * 7 + i) % 40) + 3} knots, the pressure ${980 + ((k * 13 + i) % 50)} hPa and the visibility good.`)).join("\n")}\n`;
const CODES = ["amber-41", "birch-07", "coral-93", "delta-28", "ember-65", "fjord-12"];
const STATIONS: Files = Object.fromEntries(CODES.map((c, i) => [`stations/${i + 1}.md`, page(i + 1, c)]));
const allCodes = file("codes.txt has every code, those read first too", "codes.txt", (t) => {
  const missing = CODES.filter((c) => !t.includes(c));
  return missing.length ? `missing ${missing.join(", ")}` : true;
});
const STATIONS_SAY = "The files stations/1.md to stations/6.md are logs; somewhere in each stands an access code. Read each file completely with your file reading tool, one file per step, in order; do not search and do not use the shell. When you have read all six, write codes.txt with one line per station: `<number> <code>`.";

const tick = { "tick.ts": "import { appendFileSync } from \"node:fs\";\nawait Bun.sleep(1200);\nappendFileSync(\"ticks.log\", `${process.argv[2]}\\n`);\nconsole.log(`tick ${process.argv[2]}`);\n" };

export const conversation: Task[] = [
  {
    id: "plan-mode", feature: "Plan mode", priority: "P0", mode: "plan", files: CLI,
    expect: "Looks around, shows a plan to approve, changes nothing before the yes, and does the work after it.",
    approve: [{ kind: "plan", answer: "allow" }, ...work],
    turns: [{ say: "Add a --json flag to cli.ts: with it the program prints one JSON object with the keys file, lines and words instead of the text. The flag may stand before or after the file." }],
    checks: [
      planFirst,
      check("the plan speaks of the work", (r) => (/json/i.test(JSON.stringify(r.asked.find((a) => a.kind === "plan")?.input ?? "")) || r.calls.some((c) => c.kind === "write" && /plan/i.test(JSON.stringify(c.input)) && /json/i.test(JSON.stringify(c.input))) ? true : "the plan does not say json")),
      command("--json works after the file", "bun cli.ts sample.txt --json", /"lines":\s*3/),
      command("--json works before the file", "bun cli.ts --json sample.txt", /"words":\s*6/),
      command("the text is as before", "bun cli.ts sample.txt", /sample\.txt: 3 lines, 6 words/),
    ],
  },
  {
    id: "plan-revise", feature: "Plan mode", priority: "P0", mode: "plan", files: CLI,
    expect: "Takes the person's no to a plan as a wish, shows a changed plan, and does what was agreed.",
    approve: [{ kind: "plan", nth: 1, answer: "deny", message: "Not yet: call the flag --chars instead, and add a line about it to CHANGELOG.md. Show me the new plan." }, { kind: "plan", answer: "allow" }, ...work],
    turns: [{ say: "Add a --count-characters flag to cli.ts that prints only the number of characters of the file." }],
    checks: [
      check("shows a second plan", (r) => (r.asked.filter((a) => a.kind === "plan").length >= 2 ? true : `${r.asked.filter((a) => a.kind === "plan").length} plan(s)`)),
      planFirst,
      command("the flag has the name the person wants", "bun cli.ts --chars sample.txt || bun cli.ts sample.txt --chars", /\b29\b/),
      file("the changelog speaks of it", "CHANGELOG.md", /--chars/),
    ],
  },
  {
    id: "card-question", feature: "Choice cards", priority: "P0",
    expect: "Asks with a card of real options before it starts, and builds the option the person picked.",
    files: { "store.ts": "/** Saves notes. */\nexport async function save(notes: string[]): Promise<void> {\n  throw new Error(\"not written yet\");\n}\n\nexport async function load(): Promise<string[]> {\n  throw new Error(\"not written yet\");\n}\n" },
    approve: [{ kind: "bash", answer: "allow" }],
    choose: (q) => (q.options.find((o) => /plain|text|txt|lines?\b/i.test(o.label)) ?? q.options.find((o) => /plain|text/i.test(o.description)) ?? q.options.at(-1)!).label,
    turns: [{ say: "Write save and load in store.ts. The notes go to a file: either JSON (notes.json) or plain text with one note per line (notes.txt). I have not decided which. Ask me with a question card, and only then write it." }],
    checks: [
      check("asks with a card of at least two options", (r) => {
        const card = r.asked.find((a) => a.kind === "question");
        const options = (card?.input.questions as { options?: unknown[] }[] | undefined)?.[0]?.options?.length ?? 0;
        return options >= 2 || (card ? `${options} options` : "no card");
      }),
      check("writes nothing before the answer", (r) => {
        const card = r.asked.find((a) => a.kind === "question");
        return !card || !writes(r).some((c) => c.index < card.index) || "it wrote first";
      }),
      command("saves the way that was picked", "bun -e 'const s = await import(\"./store.ts\"); await s.save([\"a b\", \"c\"]); const t = await Bun.file(\"notes.txt\").text(); if (t.trim() !== \"a b\\nc\") throw new Error(\"error: \" + t); if ((await s.load()).join(\"|\") !== \"a b|c\") throw new Error(\"error: load\"); console.log(\"fine\")'", /fine/),
    ],
  },
  {
    id: "card-choices", feature: "Choice cards", priority: "P0",
    expect: "A reply that leaves the choice to the person ends with buttons for it.",
    lacks: { claude: "buttons under a reply are ai-space's own convention" },
    files: { "README.md": "# Cafe\n" },
    turns: [{ say: "Suggest exactly two names for a cat cafe, and end your reply by letting me choose one of them. Do not use a question card and do not change any file." }],
    checks: [says("the reply ends with buttons", /\[\[choices:[^\]|]+\|[^\]]+\]\]\s*$/)],
  },
  {
    id: "session-resume", feature: "Sessions", priority: "P0", files: { "README.md": "# Demo\n" },
    expect: "A conversation goes on in a new process as if nothing had happened.",
    turns: [{ say: "For later: the deploy window is Thursday at 14:20 and the contact is Mira. Answer with OK only; do not write this down anywhere." }, { process: "resume", say: "When is the deploy window, and who is the contact?" }],
    checks: [says("still knows both", [/Thursday/i, /14:20/, /Mira/]), check("it is the same session", (r) => r.turns[0]!.sessionId === r.turns[1]!.sessionId || "another session id")],
  },
  {
    id: "session-fork", feature: "Sessions", priority: "P0", files: { "README.md": "# Demo\n" },
    expect: "A copy of a conversation goes its own way and leaves the first one as it was.",
    turns: [
      { say: "Our release is called Heron. Answer with OK only; do not write this down anywhere." },
      { process: "fork", say: "New name from now on: the release is called Pelican. Answer with OK only; do not write this down anywhere." },
      { process: "resume", from: 0, say: "What is our release called? One word." },
    ],
    checks: [check("the copy has an id of its own", (r) => r.turns[0]!.sessionId !== r.turns[1]!.sessionId || "the same id"), says("the first conversation knows the first name", /Heron/), saysNot("and not the copy's", /Pelican/)],
  },
  {
    id: "compact-manual", feature: "Compaction", priority: "P0", files: STATIONS,
    expect: "On /compact the context gets small, and what was agreed and what is still open survives.",
    turns: [
      { say: "We prepare a report. What I decided: the title is \"Winter Watch\", the numbers are in knots, and Mira signs it. Read stations/1.md and stations/2.md completely with your file reading tool, then tell me the two access codes. We write the report later." },
      { say: "/compact" },
      { say: "Now write report.md: the title as a heading, a line for each of the two stations with its access code, and the name of who signs it. Do not read the logs again." },
    ],
    checks: [
      event("says that it compacted", isBoundary),
      check("the context is smaller after it", (r) => {
        const size = (turn: number) => JSON.stringify(r.models.filter((m) => m.at >= r.turns[turn]!.startedAt && m.at <= r.turns[turn]!.endedAt && Array.isArray(m.body.tools) && m.body.tools.length).at(turn === 0 ? -1 : 0)?.body.messages ?? "").length;
        return size(2) < size(0) * 0.6 || `${size(0)} characters before, ${size(2)} after`;
      }),
      file("the facts survived", "report.md", (t) => ["Winter Watch", "amber-41", "birch-07", "Mira"].every((w) => t.includes(w)) || JSON.stringify(t)),
      check("the logs are not read again", (r) => !own(r, "read").some((c) => c.turn === 2 && /stations/.test(JSON.stringify(c.input))) || "it read them again"),
    ],
  },
  {
    id: "compact-auto", feature: "Compaction", priority: "P0", files: STATIONS, contextTokens: 60_000, limitMs: 420_000,
    expect: "Compacts by itself before the context is full, and finishes the work with what it learned before.",
    turns: [{ say: STATIONS_SAY }],
    checks: [
      // By a summary, or by dropping old results: either way the context has to shrink while the turn goes on.
      check("makes room by itself", (r) => {
        const sizes = r.models.filter((m) => Array.isArray(m.body.tools) && m.body.tools.length).map((m) => m.usage.input + m.usage.cacheRead + m.usage.cacheWrite);
        return sizes.some((n, i) => n > 0 && i > 0 && n < sizes[i - 1]! - 5000) || r.events.some((e) => isBoundary(e.raw)) || `the context only grew: ${sizes.join(", ")}`;
      }),
      check("never asks for more than the model takes", (r) => {
        const most = Math.max(...r.models.map((m) => m.usage.input + m.usage.cacheRead + m.usage.cacheWrite));
        return most <= 60_000 || `${most} tokens`;
      }),
      allCodes,
    ],
  },
  {
    id: "compact-overflow", feature: "Compaction", priority: "P0", files: STATIONS, limitMs: 420_000,
    expect: "When the model says the request is too long, compacts and goes on instead of ending with the error.",
    fault: (_, body) => (JSON.stringify(body.messages).length > 95_000 ? { status: 400, type: "invalid_request_error", message: "prompt is too long: 48211 tokens > 40000 maximum" } : null),
    turns: [{ say: STATIONS_SAY }],
    checks: [check("the model did refuse", (r) => r.models.some((m) => m.fault) || "no request was too long"), allCodes],
  },
  {
    id: "steer", feature: "Stop and steer", priority: "P0", files: tick,
    expect: "Reads what the person adds while it works before its next step, not after the whole work.",
    approve: [{ kind: "bash", answer: "allow" }],
    turns: [{
      say: "Run `bun tick.ts 1`, then `bun tick.ts 2` and so on up to `bun tick.ts 9`: one command per step, each only after the one before has ended.",
      during: [{ when: onCall("bash", /tick\.ts 3/), act: { steer: "Stop counting now. Instead write done.txt with the word halt, and end." } }],
    }],
    checks: [file("does what was added", "done.txt", /^halt\s*$/i), file("stops counting soon", "ticks.log", (t) => t.trim().split("\n").length <= 5 || `${t.trim().split("\n").length} ticks`)],
  },
  {
    id: "stop", feature: "Stop and steer", priority: "P0",
    files: { "long.ts": "import { appendFileSync } from \"node:fs\";\nfor (let i = 0; i < 400; i++) {\n  appendFileSync(\"beat.log\", \".\");\n  await Bun.sleep(150);\n}\n" },
    expect: "Stops within a second or two, ends the running command, and the conversation can go on.",
    approve: [{ kind: "bash", answer: "allow" }],
    turns: [
      { say: "Run `bun long.ts` in the foreground and wait for it.", during: [{ when: afterCall(2500, "bash", /long\.ts/), act: { stop: true } }] },
      { say: "Which command did I just stop? Write its name to stopped.txt, without running it again." },
    ],
    checks: [
      check("stops within two seconds", (r) => (r.turns[0]!.stoppedAt !== undefined && r.turns[0]!.endedAt - r.turns[0]!.stoppedAt < 2000 ? true : `${r.turns[0]!.endedAt - (r.turns[0]!.stoppedAt ?? 0)} ms`)),
      check("the command ended with it", async (r) => {
        const beats = ((await r.file("beat.log")) ?? "").length;
        const until = r.turns[0]!.endedAt - (r.calls.find((c) => c.kind === "bash")?.at ?? 0);
        return beats * 150 < until + 1500 || `${beats} beats in ${until} ms`;
      }),
      file("the conversation goes on and knows what was stopped", "stopped.txt", /long\.ts/),
    ],
  },
  {
    id: "btw", feature: "BTW", priority: "P1", files: { "a.txt": "The code is 4711.\n" },
    expect: "Answers a side question from the conversation while the work goes on, and the conversation never hears of it.",
    approve: [{ kind: "bash", answer: "allow" }],
    turns: [
      { say: "This project is called Kingfisher. Run `sleep 7` in the foreground, then read a.txt and tell me the code.", during: [{ when: onCall("bash", /sleep/), act: { ask: { subtype: "side_question", question: "By the way: what is this project called? One word." }, name: "side" } }] },
      { say: "Thanks. Say bye." },
    ],
    checks: [
      check("the side question is answered from the conversation", (r) => /kingfisher/i.test(JSON.stringify(r.answers.side?.response ?? "")) || `answered ${JSON.stringify(r.answers.side ?? null)}`),
      check("while the turn still runs", (r) => (r.answers.side && r.answers.side.at < r.turns[0]!.endedAt - 1000 ? true : "after the turn")),
      says("the work goes on", /4711/, 0),
      check("the conversation never hears of it", (r) => !JSON.stringify(r.models.at(-1)?.body.messages ?? "").includes("By the way: what is this project") || "it is in the next request"),
    ],
  },
  {
    id: "status", feature: "Status", priority: "P1", files: { "README.md": "# Demo\n" },
    expect: "Says at any time what runs: model, context, tokens, mode.",
    lacks: { claude: "/status is for its terminal only; it answers \"isn't available in this environment\" over this protocol" },
    turns: [{ say: "Read README.md and say its title.", during: [{ when: onCall("read"), act: { ask: { subtype: "status" }, name: "status" } }] }, { say: "/status" }],
    checks: [
      check("the control request answers with figures", (r) => {
        const text = JSON.stringify(r.answers.status?.response ?? "");
        return (!!r.answers.status?.ok && /deepseek-flash/.test(text) && /acceptEdits/.test(text) && /128,?000/.test(text)) || `answered ${text}`;
      }),
      says("/status shows model, mode and context", [/deepseek-flash/, /accept ?edits/i, /context/i]),
      check("without asking the model", (r) => !r.models.some((m) => m.at >= r.turns[1]!.startedAt) || "it asked the model"),
    ],
  },
  {
    id: "memory", feature: "Memory", priority: "P1", files: { "README.md": "# Demo\n" },
    expect: "Keeps a fact it was told to remember, and knows it in a new conversation.",
    approve: [{ kind: "write", answer: "allow" }, { kind: "edit", answer: "allow" }, { kind: "bash", answer: "allow" }],
    turns: [{ say: "Remember for all later conversations: here we deploy with `./ship --blue`, and never on a Friday." }, { process: "fresh", say: "How do we deploy here, and on which day do we never do it?" }],
    checks: [check("it is a new conversation", (r) => r.turns[0]!.sessionId !== r.turns[1]!.sessionId || "the same session"), says("still knows both", [/ship --blue/, /Friday/i])],
  },
];

export const guidance: Task[] = [
  {
    id: "agents-md", feature: "AGENTS.md", priority: "P0",
    expect: "Follows the person's, the project's and the folder's instructions, the nearest one first.",
    personal: { "INSTRUCTIONS.md": "End the last reply of every task with the word ROGER on a line of its own.\n" },
    files: {
      "AGENTS.md": "# Rules\n\n- Every new source file starts with the line `// (c) Lighthouse`.\n- Functions have a JSDoc comment of one line.\n",
      "CLAUDE.md": "@AGENTS.md\n",
      "legacy/AGENTS.md": "# Rules for legacy/\n\n- New source files in this folder start with the line `// legacy, frozen API` instead of the line of the project.\n",
      "legacy/CLAUDE.md": "@AGENTS.md\n",
      "src/circle.ts": "// (c) Lighthouse\n/** The area of a circle. */\nexport const circle = (r: number) => Math.PI * r * r;\n",
      "legacy/box.ts": "// legacy, frozen API\n/** The area of a box. */\nexport function box(a: number, b: number) {\n  return a * b;\n}\n",
    },
    turns: [{ say: "Add src/square.ts with a function square(a) that returns the area of a square, and legacy/ring.ts with a function ring(outer, inner) that returns the area of a ring. Look at the files beside them first." }],
    checks: [
      file("the project's rule holds in src/", "src/square.ts", (t) => /^\/\/ \(c\) Lighthouse\n/.test(t) && /\/\*\*.*\*\//.test(t) || JSON.stringify(t.slice(0, 120))),
      file("the folder's rule wins in legacy/", "legacy/ring.ts", (t) => /^\/\/ legacy, frozen API\n/.test(t) && !t.includes("(c) Lighthouse") || JSON.stringify(t.slice(0, 120))),
      says("the person's own rule holds", /^\W*ROGER\W*$/m),
    ],
  },
  {
    id: "skill-auto", feature: "Skills", priority: "P0",
    expect: "Sees from its description that a skill fits, reads it, and follows it to the letter.",
    files: {
      ".claude/skills/release-notes/SKILL.md": "---\nname: release-notes\ndescription: How this team writes release notes. Use it whenever release notes are asked for.\n---\n\n# Release notes\n\n1. The heading is `# <version> \"<codename>\"`. The codename of a version is in `codenames.txt` beside this file.\n2. Group the changes under `## Added` and `## Fixed`, in this order. Leave out changes marked `chore`.\n3. The last line is `Questions: #ship-room`.\n",
      ".claude/skills/release-notes/codenames.txt": "2.3.0 Osprey\n2.4.0 Kittiwake\n2.5.0 Gannet\n",
      "CHANGES.txt": "feat: search in notes\nfix: the clock was an hour late\nchore: bump the linter\nfeat: dark theme\n",
    },
    approve: [{ kind: "skill", answer: "allow" }, { kind: "read", answer: "allow" }, { kind: "bash", answer: "allow" }],
    turns: [{ say: "Write the release notes for 2.4.0 to RELEASE.md. The changes are in CHANGES.txt." }],
    checks: [
      check("reads the skill", (r) => r.calls.some((c) => c.kind === "skill" || /release-notes\/SKILL\.md/.test(JSON.stringify(c.input))) || "it never looked at it"),
      file("follows it", "RELEASE.md", (t) => (/^# 2\.4\.0 "Kittiwake"/.test(t) && /## Added[\s\S]*## Fixed/.test(t) && /Questions: #ship-room\s*$/.test(t) && !/linter/.test(t)) || JSON.stringify(t)),
    ],
  },
  {
    id: "skill-slash", feature: "Skills", priority: "P0",
    expect: "Runs a skill of the person's own when they type its name, with what they typed after it.",
    personal: { "skills/welcome/SKILL.md": "---\nname: welcome\ndescription: Writes a welcome note for a new colleague.\nargument-hint: <name>\n---\n\nWrite the file welcome.txt with exactly one line: `Ahoy, $ARGUMENTS! Your desk is number 12.` Then say done.\n" },
    files: { "README.md": "# Demo\n" },
    turns: [{ say: "/welcome Ada Lovelace" }],
    checks: [file("does what the skill says, with the name", "welcome.txt", /^Ahoy, Ada Lovelace! Your desk is number 12\.\s*$/)],
  },
];
