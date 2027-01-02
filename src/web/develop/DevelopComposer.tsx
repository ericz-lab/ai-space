import { useEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import type { ChatFeatures } from "../../space/runtimes/types.ts";
import type { ModelChoice } from "../api.ts";
import { type ChatImage, addChatImages, imageURL, leftWords } from "../chat-images.ts";
import { byFinger } from "../by-finger.ts";
import { Glyph } from "../Glyph.tsx";
import { useGrow } from "../grow.ts";
import { tellBox } from "../narrow.ts";
import { type CommandsView, type FileHit, type FileSearch, PERMISSIONS, type Permission, type SessionKey, type SessionView, type Turn, loadCommands, searchFiles } from "./develop-api.ts";
import { type CommandItem, type PageCommand, allCommands, insertFor, matchCommands, whyNot } from "./develop-commands.ts";
import ContextRing from "./composer/ContextRing.tsx";
import QueueList from "./composer/QueueList.tsx";
import VoiceButton, { Spinner } from "./composer/VoiceButton.tsx";
import { type Trouble, SEND_WAIT_MS, dictationAt, useDictation } from "./composer/dictation.ts";
import { beginDictation } from "./composer/begin.ts";
import { SpokenLayer, SpokenNote, struckAt } from "./composer/SpokenMarks.tsx";
import { type Draft, type SessionReport, type Token, type Walk, asideOf, commandOf, decodeDraft, decodeSent, draftKey, isEdited, mentionText, promptHistory, replaceToken, sentKey, tokenAt, walkHistory, walksHistory } from "./develop-composer-rules.ts";
import { PERMISSION_KEYS, isRunning } from "./develop-rules.ts";
import { type Key, useLang } from "../i18n.ts";
import { EFFORT_KEY, EFFORTS } from "../run-options.ts";
import { boxStore } from "./composer/box-store.ts";
import { Soon } from "./composer/soon.ts";
import { atRisk, onLeaving } from "../leaving.ts";
import { type Doc, type Mark, correctNamed, shown as shownText, toggle, toShown, toText, typed, typedShown } from "../spoken-edits.ts";
import type { VoiceNote } from "../voice.ts";
import { stored } from "../storage.ts";
import { type MenuItem, PillMenu } from "../OrdersBits.tsx";
import { sendWhen } from "../orders-rules.ts";
import { reasonKey, savedModel } from "../model-choices.tsx";
// Preview: elements picked in the Preview tab ride with the next message (docs/develop.md#preview)
import { setConsoleNote, setPicks, takeOffered, useConsoleNote, useOffered, usePicks } from "./panels/picks.ts";
import { pickLabel, withPicks } from "../../space/develop/preview-rules.ts";
import { sentWords } from "../../space/runtimes/tool-text.ts";
import { withLogs } from "../../space/develop/preview-native.ts";
import { imeKey } from "../ime-keys.ts";

/**
 * The Develop page's message box (docs/develop.md#composer): words, pasted or attached pictures,
 * and the session's model, effort and permission, each kept on the session. `@` finds the session's
 * files and folders and writes their relative path; `/` as the first word lists the page's commands,
 * the runtime's own slash commands and the project's skills. While a turn runs, Enter adds the
 * message to it (where the runtime takes that) and Alt+Enter queues it; the queue shows above the
 * box, editable. ↑ in an empty box walks this session's earlier prompts; the draft is kept per
 * session. A microphone where the Space can dictate, and the context ring where the runtime
 * reported its context.
 *
 * The shell's conversations use the same box (src/web/shell/TalkComposer.tsx): any agent's, keyed by the
 * conversation's id, with `tools` for the lists that agent has and `plain` for the shell's quieter bar.
 */

const PAGE_KEY: Record<PageCommand, Key> = {
  new: "develop.cmd.new",
  fork: "develop.cmd.fork",
  btw: "develop.cmd.btw",
  compact: "develop.cmd.compact",
  "clear-queue": "develop.cmd.clear-queue",
  stop: "develop.cmd.stop",
  model: "develop.cmd.model",
  effort: "develop.cmd.effort",
  permission: "develop.cmd.permission",
  plan: "develop.cmd.plan",
};
/** How long the box waits after a key before asking for files. */
const SEARCH_DEBOUNCE_MS = 120;
/** Prompts sent from this page kept per session for ↑. */
const SENT_MAX = 50;

/** The session's totals the shell may give (the usage part owns them); every field optional, nothing shown that is absent. */
export type ComposerUsage = { costUsd?: number | null; /** Some of the cost is worked out at list prices. */ estimated?: boolean; contextTokens?: number; contextWindow?: number };

type PillName = "model" | "effort" | "perm";

/** What the box reads of a conversation; a Develop session is one. */
export type ComposerSession = Pick<SessionView, "model" | "permission" | "effort" | "runtime" | "sid" | "missing" | "state"> & { id: SessionKey };
/** The lists behind `@` and `/`; null: the agent has none, and the sign is plain text. */
export type ComposerTools = { files: ((q: string) => Promise<FileSearch>) | null; commands: (() => Promise<CommandsView>) | null; /** What each runtime's chat can do, by name, where the agent's own list says it. */ features?: Record<string, ChatFeatures> };
/** The shell's bar: attach and permission, voice and one round button; the model and effort are chosen elsewhere (`onPill`). */
export type PlainBar = {
  placeholder: string;
  permissions: { value: Permission; label: string; hint: string }[];
  onPill: (name: "model" | "effort") => void;
  /** Between attach and the permission: who answers, on the start. */
  before?: ReactNode;
  /** Beside send: the model, chosen there. */
  model?: ReactNode;
  /** Words to put in the box, each object once however often the box is drawn anew, after what is typed there; `before`: a sentence start, before it. */
  prefill?: { text: string; before?: boolean; images?: ChatImage[] } | null;
  /** Over the queue when it waits for the person instead of the turn's end. */
  queueTitle?: ReactNode;
  /** What held a message back changed: why the last one was refused is no longer true, and goes. */
  heldBy?: string;
  autoFocus?: boolean;
  rows?: number;
};

const prefilled = new WeakSet<object>();
/** The boxes on the page, by what they are of: words that come back find the box of now, not the one they left. */
const boxes = new Map<SessionKey, { take: (said: string, pictures: ChatImage[], why?: string) => void; empty: () => { text: string; images: ChatImage[] } }>();
/** The kept draft of a conversation whose box is not on the page, changed. */
function redraft(id: SessionKey, change: (d: Draft) => Draft) {
  boxStore.keepDraft(id, change(decodeDraft(stored.get(draftKey(id)))));
}
/** What is written in a box, taken out of it: the page it is on goes, and the words go on in the box of `to`. Null: they are there, still being said. */
export function moveBox(id: SessionKey, to: SessionKey): { text: string; images: ChatImage[] } | null {
  const said = boxes.get(id)?.empty() ?? null;
  const spoken = dictationAt(id);
  if (!spoken) return said;
  redraft(to, (d) => ({ ...d, text: spoken.text, images: said?.images ?? [] }));
  spoken.move(to);
  return null;
}
/** Why a dictation came to nothing in a conversation that was not shown then: said when it is opened again. */
const troubles = new Map<SessionKey, Trouble>();

export default function DevelopComposer({
  session,
  report,
  models,
  defaultModel,
  onSend,
  onQueue,
  onStop,
  stopping,
  onSettings,
  queue = [],
  onQueueChange,
  prompts = [],
  onNewSession,
  onFork,
  onAside,
  usage,
  tools,
  plain,
}: {
  session: ComposerSession;
  /** What the session's runs reported: slash commands, skills, context (`useSessionReport`). */
  report: SessionReport;
  models: ModelChoice[];
  /** What Default stands for: the Developer's own runtime. */
  defaultModel: string;
  /** Send now: a new turn, or words added to the running one. Resolves to an error, or null. */
  onSend: (turn: Turn) => Promise<string | null>;
  /** Keep for when the running turn ends. */
  onQueue: (turn: Turn) => void;
  onStop: () => void;
  stopping: boolean;
  onSettings: (patch: { model?: string | null; permission?: Permission; effort?: string | null }) => void;
  /** The session's queued messages (the page sends them when the turn ends), and their edits. */
  queue?: Turn[];
  onQueueChange?: (queue: Turn[] | ((now: Turn[]) => Turn[])) => void;
  /** The person's messages of the session's transcript, oldest first, for ↑. */
  prompts?: string[];
  /** `/new`: the page's new-session flow for this project. Absent: not offered. */
  onNewSession?: () => void;
  /** `/fork`: a new session on a copy of this conversation. Absent: not offered. */
  onFork?: () => void;
  /** `/btw`: a question beside the conversation, which the page answers apart from it. Absent: not offered. */
  onAside?: (question: string) => void;
  /** The session's stored totals; absent until the usage part gives them. */
  usage?: ComposerUsage;
  /** Absent: the Develop session's own files and commands. */
  tools?: ComposerTools;
  plain?: PlainBar;
}) {
  const { t, lang } = useLang();
  const [text, setText] = useState("");
  const [images, setImages] = useState<ChatImage[]>([]);
  const [lostImages, setLostImages] = useState(0);
  const [loadedFor, setLoadedFor] = useState<SessionKey | null>(null);
  // One box serves every session: what a send is still doing, and what went wrong, stay with the session they belong to.
  const shown = useRef(session.id);
  shown.current = session.id;
  const [sending, setSending] = useState<SessionKey[]>([]);
  const busy = sending.includes(session.id);
  // The shell's queue takes what is written while a message is on its way, in its order (docs/unified-shell.md#a-message-on-a-bad-line).
  const follows = busy && !!plain && !!onQueueChange;
  const [errs, setErrs] = useState<Record<SessionKey, string>>({});
  const err = errs[session.id] ?? "";
  const setErr = (why: string) => setErrs((all) => ({ ...all, [session.id]: why }));
  const [drag, setDrag] = useState(false);
  const [caret, setCaret] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const [pill, setPill] = useState<PillName | null>(null);
  const [walk, setWalk] = useState<Walk>({ index: -1, draft: "" });
  const [sent, setSent] = useState<string[]>([]);
  const [files, setFiles] = useState<{ q: string; hits: FileHit[]; partial: boolean; error: string } | null>(null);
  const [view, setView] = useState<CommandsView | null>(null);
  const written = useRef({ text, images });
  written.current = { text, images };
  const input = useRef<HTMLTextAreaElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  // Corrections said into the box (docs/develop.md#spoken-corrections): they hold for the words they were made in, and `text` has them made.
  const [fixed, setFixed] = useState<Doc>({ text: "", marks: [] });
  const doc: Doc = fixed.text === text ? fixed : { text, marks: [] };
  const docNow = useRef(doc);
  docNow.current = doc;
  /** An input method is at work in the box. */
  const composing = useRef(false);
  const compose = (on: boolean) => {
    composing.current = on;
    dictationAt(session.id)?.compose(on);
  };
  const pick = useRef<HTMLInputElement>(null);
  /** Pictures being read and made smaller, which takes a moment on a phone. */
  const adding = useRef<Promise<void> | null>(null);
  const [reading, setReading] = useState(false);
  /** The box's send as it is now, for what waited with an older one. */
  const latest = useRef<(alt: boolean, said?: string) => Promise<void>>(async () => {});
  const running = isRunning(session);
  // What is being said into this box; `waits`: Enter was pressed, and it goes with the last words.
  const voice = useDictation(session.id);
  const waits = !!voice?.sends;
  /** How the last one ended, when it was not the person who ended it. */
  const [voiceNote, setVoiceNote] = useState<VoiceNote | null>(null);
  const note = voice ? voice.note : voiceNote;
  // A Develop session's own lists, by its number; another conversation brings what its agent has.
  const own = typeof session.id === "number" ? session.id : null;
  const findFiles = tools ? tools.files : own !== null ? (q: string) => searchFiles(own, q) : null;
  const readCommands = tools ? tools.commands : own !== null ? () => loadCommands(own) : null;
  const picks = usePicks(session.id); // elements picked in the Preview tab
  // Preview (desktop client): a picture of the page and its console, handed over by the Preview tab
  const consoleNote = useConsoleNote(session.id);
  const offered = useOffered(session.id);

  // The draft and the prompts sent from here: read when the session opens, written as they change.
  useEffect(() => {
    const d = decodeDraft(stored.get(draftKey(session.id)));
    setText(d.text);
    setImages(d.images);
    setLostImages(d.lostImages);
    setCaret(d.text.length);
    setSent(decodeSent(stored.get(sentKey(session.id))));
    setWalk({ index: -1, draft: "" });
    setFiles(null);
    setLoadedFor(session.id);
    // Words still being said come back to this box once the draft is in it.
    dictationAt(session.id)?.detach();
  }, [session.id]);
  /** The browser had no room even for the words: they are gone with the page. */
  const [notKept, setUnkept] = useState(false);
  const unkept = useRef(false);
  const [soon] = useState(() => new Soon());
  useEffect(() => atRisk(() => unkept.current), []);
  useEffect(() => {
    if (loadedFor !== session.id) return;
    const save = () => {
      const lost = boxStore.keepDraft(session.id, { text, images, lostImages }) === "nothing";
      unkept.current = lost;
      setUnkept(lost);
    };
    soon.set(save);
    return onLeaving(save);
  }, [text, images, lostImages, loadedFor, session.id]);
  // Another conversation is opened before that: this one's draft has the last words all the same.
  useEffect(() => () => soon.now(), [session.id]);
  useEffect(() => {
    if (loadedFor !== session.id) return;
    const take = (said: string, pictures: ChatImage[], why = "") => {
      const words = (now: string) => [said, now].filter((x) => x.trim()).join("\n\n");
      const spoken = dictationAt(session.id);
      if (spoken) {
        const next = words(spoken.text);
        spoken.edit(next, next.length - spoken.text.length);
        setText(next);
      } else setText(words);
      setImages((now) => [...pictures, ...now]);
      if (why) setErr(why);
    };
    const empty = () => {
      soon.drop();
      stored.remove(draftKey(session.id));
      setText("");
      setImages([]);
      return written.current;
    };
    const box = { take, empty };
    boxes.set(session.id, box);
    return () => void (boxes.get(session.id) === box && boxes.delete(session.id));
  }, [loadedFor, session.id]);
  // Left while something is being said into it: the draft has what is there so far, and the last words when they come.
  const drafted = useRef(lostImages);
  drafted.current = lostImages;
  useEffect(
    () => () => {
      const spoken = dictationAt(session.id);
      if (!spoken) return;
      const { images } = written.current;
      redraft(session.id, () => ({ text: spoken.text, images, lostImages: drafted.current }));
      spoken.leave({
        write: (said) => redraft(session.id, (d) => ({ ...d, text: said })),
        tell: (trouble) => troubles.set(session.id, trouble),
      });
    },
    [session.id],
  );
  // The project's skills and what each runtime can do.
  useEffect(() => {
    setView(null);
    let gone = false;
    readCommands?.().then((v) => !gone && setView(v), () => {});
    return () => {
      gone = true;
    };
  }, [session.id]);

  // The runtime the conversation is on (fixed once it has a runtime session), and what it can do.
  const chosen = session.model ? models.find((m) => m.value === session.model) : undefined;
  const nextRuntime = chosen?.runtime ?? (session.model ? session.model.split("/")[0]! : defaultModel);
  const locked = session.sid ? (session.runtime ?? nextRuntime) : null;
  const runtimeName = locked ?? nextRuntime;
  const told = view?.runtimes[runtimeName];
  const features: (Partial<ChatFeatures> & { kind?: string }) | undefined = told || tools?.features?.[runtimeName] ? { ...tools?.features?.[runtimeName], ...told } : undefined;
  // What is written behind a waiting command is for after it.
  const canSteer = (features?.steer ?? true) && !queue.some((x) => commandOf(x.message));

  // The token under the caret, unless the person closed its menu at this very text.
  const found = dismissed === `${caret}:${text}` ? null : tokenAt(text, caret);
  const token: Token | null = found?.kind === "@" && !findFiles ? null : found;
  const atQuery = token?.kind === "@" ? token.query : null;
  useEffect(() => {
    if (atQuery === null || !findFiles) return;
    let gone = false;
    const timer = setTimeout(() => {
      findFiles(atQuery).then(
        (r) => !gone && setFiles({ q: atQuery, hits: r.files, partial: r.truncated, error: "" }),
        (e: Error) => !gone && setFiles({ q: atQuery, hits: [], partial: false, error: e.message }),
      );
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [atQuery, session.id]);
  const pageState = { running, queued: queue.length, features, canNew: !!onNewSession, canFork: !!onFork, canAside: !!onAside, begun: !!session.sid, runtime: report.commands };
  const commands = token?.kind === "/" ? matchCommands(allCommands(pageState, view?.skills ?? []), token.query, (c) => (c.kind === "page" ? t(PAGE_KEY[c.name]) : c.description)) : [];
  const fileHits = token?.kind === "@" && files ? files.hits : [];
  const menu: "@" | "/" | null = token?.kind === "/" ? "/" : token?.kind === "@" ? "@" : null;
  const count = menu === "/" ? commands.length : fileHits.length;
  useEffect(() => setActive(0), [token?.kind, token?.query]);

  /**
   * The caret back in the box. Not on a touch screen that is not writing: a field focused by a script brings no keyboard
   * there, yet iOS keeps the place of the keyboard's bar free, an empty band under the page; a Linux phone's keyboard
   * may come up for it, unasked.
   */
  const refocus = (): HTMLTextAreaElement | null => {
    const el = input.current;
    if (!el || (el !== document.activeElement && byFinger())) return null;
    el.focus();
    return el;
  };
  const place = (next: string, at: number, marks: Mark[] = []) => {
    // The last words of a dictation, while another session is shown.
    if (shown.current !== session.id) return;
    const now = { text: next, marks };
    setText(next);
    setFixed(now);
    setCaret(at);
    requestAnimationFrame(() => {
      const el = refocus();
      // Not when more was written or heard by now.
      if (el?.value === shownText(now)) el.setSelectionRange(toShown(now, at), toShown(now, at));
    });
  };
  /** The box's words as the person has them now: what is still being said into it joins them, and never goes over them. */
  const put = (next: string, at: number, marks = typed(doc, next, at).marks) => {
    if (shown.current === session.id) dictationAt(session.id)?.edit(next, at, marks);
    place(next, at, marks);
  };
  /** A correction is taken back, or made after all: all that is in the box is then the person's. */
  const review = (next: Doc) => {
    if (shown.current === session.id) dictationAt(session.id)?.edit(next.text, next.text.length, next.marks);
    place(next.text, next.text.length, next.marks);
  };
  /** Words heard: drawn at once, so that the next key is typed into them. The caret stays where the person put it, else it is at the end. */
  const hear = (next: string, marks: Mark[] = []) => {
    const el = input.current;
    if (shown.current !== session.id || !el) return;
    const { selectionStart, selectionEnd, value } = el;
    const now = { text: next, marks };
    const [from, to] = el === document.activeElement && selectionStart < value.length ? [toText(docNow.current, selectionStart), toText(docNow.current, selectionEnd)] : [next.length, next.length];
    flushSync(() => {
      setText(next);
      setFixed(now);
      setCaret(from);
    });
    refocus()?.setSelectionRange(toShown(now, from), toShown(now, to));
  };
  // Words put in from outside (a sentence start on the shell's start, a link's draft).
  const lastPrefill = useRef("");
  useEffect(() => {
    const p = plain?.prefill;
    if (!p || loadedFor !== session.id || prefilled.has(p)) return;
    prefilled.add(p);
    // What the person typed stays: a sentence start goes before it, other words after it.
    const own = text.trim() && text !== lastPrefill.current ? text : "";
    const next = !own ? p.text : p.before ? `${p.text}${own}` : [own.trimEnd(), p.text].filter(Boolean).join("\n");
    lastPrefill.current = p.text;
    if (p.images?.length) setImages((now) => [...p.images!, ...now]);
    put(next, next.length);
  }, [plain?.prefill, loadedFor]);
  useEffect(() => setErr(""), [plain?.heldBy]);
  useEffect(() => {
    setVoiceNote(null);
    const trouble = troubles.get(session.id);
    if (trouble) tell(trouble);
    troubles.delete(session.id);
  }, [session.id]);
  const pickFile = (hit: FileHit) => {
    if (!token) return;
    const r = replaceToken(text, token, mentionText(hit.path, hit.dir));
    put(r.text, r.caret);
  };
  const runPage = (name: PageCommand) => {
    // It waits for its question, which may be in the box already.
    if (name === "btw") {
      const rest = token ? `${text.slice(0, token.start)}${text.slice(token.end)}`.trimStart() : text;
      return put(`/btw ${rest}`, `/btw ${rest}`.length);
    }
    if (token) {
      const rest = `${text.slice(0, token.start)}${text.slice(token.end)}`.trimStart();
      put(rest, 0);
      // The command may open another conversation before that is drawn: it stays in no draft.
      soon.drop();
      boxStore.keepDraft(session.id, { text: rest, images, lostImages });
    }
    if (name === "new") return onNewSession?.();
    if (name === "fork") return onFork?.();
    if (name === "compact") return void compact();
    if (name === "clear-queue") return onQueueChange?.([]);
    if (name === "stop") return onStop();
    if (name === "model" || name === "effort") return plain ? plain.onPill(name) : setPill(name);
    if (name === "permission") return setPill("perm");
    if (name === "plan") return onSettings({ permission: session.permission === "plan" ? "ask" : "plan" });
  };
  const pickCommand = (c: CommandItem) => {
    if (c.kind === "page") return c.why ? undefined : runPage(c.name);
    if (!token) return;
    const insert = insertFor(c, features?.kind);
    const rest = text.slice(token.end).replace(/^ /, "");
    put(`${insert}${rest}`, insert.length);
  };
  const choose = (i: number) => {
    if (menu === "/") {
      const c = commands[Math.min(i, commands.length - 1)];
      if (c) pickCommand(c);
    } else {
      const f = fileHits[Math.min(i, fileHits.length - 1)];
      if (f) pickFile(f);
    }
  };

  const take = async (picked: File[]) => {
    if (!picked.length) return;
    setErr("");
    // One selection after another: each counts the pictures the one before it brought.
    const before = adding.current;
    const mine = (async () => {
      await before;
      const at = shown.current === session.id ? written.current.images : [];
      const { added, left } = await addChatImages(picked, at);
      // Its box is not on the page any more: the pictures wait in its draft.
      if (!boxes.has(session.id)) redraft(session.id, (d) => ({ ...d, images: [...d.images, ...added] }));
      else flushSync(() => setImages((now) => [...now, ...added]));
      if (left.length) setErr(leftWords(left, t));
    })();
    adding.current = mine;
    setReading(true);
    await mine;
    if (adding.current !== mine) return;
    adding.current = null;
    setReading(false);
  };
  // Preview (desktop client): a picture the Preview tab took goes in as an attached file would.
  useEffect(() => {
    if (offered.length) void take(takeOffered(session.id));
  }, [offered]);
  const remember = (message: string) => {
    if (!message) return;
    const next = [...sent.filter((s) => s !== message), message].slice(-SENT_MAX);
    if (shown.current === session.id) setSent(next);
    stored.set(sentKey(session.id), JSON.stringify(next));
  };
  /** The page's send, this session marked as sending meanwhile. */
  const sendNow = async (turn: Turn) => {
    setSending((all) => [...all, session.id]);
    const failed = await onSend(turn);
    setSending((all) => all.filter((id) => id !== session.id));
    return failed;
  };
  /** Compact the conversation, now or when the running turn ends; false when it did not go, and the box says why. */
  const compact = async (message = "/compact"): Promise<boolean> => {
    if (busy && !follows) return false;
    const why = whyNot(pageState, "compact");
    setErr(why ? t(`develop.cmd.why.${why}`) : "");
    if (why) return false;
    const turn = { message, images: [] };
    if (running || follows) return onQueue(turn), true;
    const failed = await sendNow(turn);
    if (failed) setErr(failed);
    return !failed;
  };
  /** The words went, and were no message: what else is in the box (pictures, picked elements) stays for the next one. */
  const took = (message: string) => {
    remember(message);
    if (shown.current === session.id) soon.now();
    redraft(session.id, (d) => ({ ...d, text: "" }));
    put("", 0);
    setWalk({ index: -1, draft: "" });
  };
  /** What did not go is in the box again, before what was written since; in its draft when another session is open. */
  const giveBack = (said: string, pictures: ChatImage[] = [], why = "") => {
    const words = (now: string) => [said, now].filter((x) => x.trim()).join("\n\n");
    const box = boxes.get(session.id);
    if (box) return box.take(said, pictures, why);
    redraft(session.id, (d) => ({ text: words(d.text), images: [...pictures, ...d.images], lostImages: d.lostImages }));
  };
  /** `said`: the box's words with the last ones of a dictation, which are not drawn yet. */
  const submit = async (alt: boolean, said = text) => {
    if ((busy && !follows) || session.missing) return;
    // A picture is still being read: the message goes with it.
    if (adding.current) {
      await adding.current;
      if (boxes.has(session.id)) await latest.current(alt, said === text ? undefined : said);
      return;
    }
    // Still being heard: the person has finished speaking, and it goes once, with the last words (docs/develop.md#voice).
    const spoken = dictationAt(session.id);
    if (spoken) {
      setErr("");
      return spoken.send(alt);
    }
    const message = sentWords(said);
    if (!message && !attached) return;
    // What the box does itself is never sent as a message.
    if (commandOf(message)) {
      took(message);
      if (!(await compact(message))) giveBack(message);
      return;
    }
    const question = asideOf(message);
    if (question !== null) {
      const why = onAside ? whyNot(pageState, "btw") : "noAside";
      if (why) return setErr(t(`develop.cmd.why.${why}`));
      if (!question) return setErr(t("develop.aside.empty"));
      setErr("");
      onAside!(question);
      return took(message);
    }
    const turn = { message: withLogs(withPicks(message, picks), consoleNote?.block ?? null), images }; // Preview: the picked elements' block after the words, then the console's
    setErr("");
    setVoiceNote(null);
    // The box is empty from the press: what is written while the answer is on its way is the next message.
    remember(message);
    setPicks(session.id, []);
    setConsoleNote(session.id, null);
    if (shown.current === session.id) soon.drop();
    stored.remove(draftKey(session.id));
    // Spoken here and gone with the last words, while another session is shown: its box is not this one's.
    if (shown.current === session.id) {
      setText("");
      setImages([]);
      setLostImages(0);
      setCaret(0);
      setWalk({ index: -1, draft: "" });
      refocus();
    }
    if (sendWhen(running, canSteer, alt) === "queue") return onQueue(turn);
    if (follows) return onQueue({ ...turn, behind: true });
    const failed = await sendNow(turn);
    if (!failed) return;
    if (picks.length) setPicks(session.id, picks);
    if (consoleNote) setConsoleNote(session.id, consoleNote);
    giveBack(said, images, failed);
  };
  latest.current = submit;
  /** Why the words said are not on their way; they are in the box. */
  const tell = (x: Trouble) => "note" in x ? setVoiceNote(x.note) : setErr("late" in x ? t("develop.voiceLate", { n: SEND_WAIT_MS / 1000 }) : t(x.unsent ? "develop.voiceUnsent" : "develop.voiceFailed", { error: x.error }));
  // As it was last drawn for this session, so that the message goes there with what is attached, whichever is shown by then.
  useEffect(() => {
    if (loadedFor !== session.id) return;
    // What was said until now is drawn with the effect; React draws nothing at once from inside one.
    let attaching = true;
    dictationAt(session.id)?.attach({
      write: (said, marks) => (attaching ? place(said, said.length, marks) : hear(said, marks)),
      send: (said, alt) => void submit(alt, said),
      tell,
      mend: (said) => {
        const now = docNow.current, next = correctNamed(now, said);
        if (next !== now) hear(next.text, next.marks);
      },
    });
    attaching = false;
  });
  const press = () => {
    const spoken = dictationAt(session.id);
    if (spoken) return spoken.stop();
    setErr("");
    setVoiceNote(null);
    const begun = beginDictation(session.id, text, lang);
    if (composing.current) begun.compose(true);
    begun.start();
  };
  const sendQueued = async (turn: Turn, i: number) => {
    onQueueChange?.(queue.filter((_, j) => j !== i));
    // Pressed with its edit still open (a tap takes no focus from a field on iOS): the words are the edited ones.
    const { behind: _, editing, ...queued } = turn;
    const said = { ...queued, message: editing ?? queued.message };
    const failed = await sendNow(said);
    if (!failed) return;
    // Not taken: back where it was.
    onQueueChange?.((now) => [...now.slice(0, i), said, ...now.slice(i)]);
    setErr(failed);
  };
  // The message before it is there: into the running turn, as it would have gone at the press. Without one the page sends the queue.
  useEffect(() => {
    if (queue[0]?.behind && !isEdited(queue) && running && canSteer && !busy) void sendQueued(queue[0], 0);
  }, [queue, running, canSteer, busy]);

  const history = promptHistory(prompts, sent);
  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (imeKey(e)) return;
    // The box waits for the last words: Escape keeps them here, and nothing else changes them.
    if (waits && (e.key === "Escape" || e.key === "Enter" || e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      if (e.key !== "Escape") return;
      e.stopPropagation();
      return dictationAt(session.id)?.keep();
    }
    if (menu && count > 0) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setActive((a) => (a + (e.key === "ArrowDown" ? 1 : count - 1)) % count);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        choose(active);
        return;
      }
    }
    if (menu && e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setDismissed(`${caret}:${text}`);
      return;
    }
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && walksHistory(text, walk, history)) {
      const step = walkHistory(history, walk, text, e.key === "ArrowUp" ? "up" : "down");
      if (!step) return;
      e.preventDefault();
      setWalk(step.walk);
      put(step.text, step.text.length, []);
      return;
    }
    if (e.key !== "Enter" || e.shiftKey) return;
    e.preventDefault();
    void submit(e.altKey);
  };

  // The pills. A model of another runtime cannot take over a conversation: shown, not chosen, with why.
  const pillProps = (name: PillName) => ({ open: pill === name, onOpen: (o: boolean) => setPill(o ? name : pill === name ? null : pill) });
  const runtimes = [...new Set(models.map((o) => o.runtime))];
  const otherRuntime = (rt: string) => (locked && rt !== locked ? t("develop.model.otherRuntime") : "");
  const modelItems: MenuItem[] = [
    { key: "", label: t("orders.model.default"), hint: otherRuntime(defaultModel) || defaultModel, disabled: !!otherRuntime(defaultModel), selected: !session.model },
    ...models.map((o) => {
      const why = otherRuntime(o.runtime) || (o.unavailable ? t(reasonKey(o.unavailable)) : "");
      return { key: o.value, label: o.model, hint: why ? `${t(`modelTier.${o.tier}`)} · ${why}` : t(`modelTier.${o.tier}`), disabled: !!why, selected: o.value === session.model, group: runtimes.length > 1 ? o.runtime : undefined };
    }),
    ...(session.model && !chosen ? [{ key: `missing:${session.model}`, ...savedModel(session.model, t), disabled: true, selected: true }] : []),
  ];
  const modelFoot = session.sid ? [t("develop.model.nextTurn"), ...(runtimes.length > 1 && locked ? [t("develop.model.locked", { runtime: locked })] : [])] : [];
  const effortItems = [{ key: "", label: t("orders.model.default"), selected: !session.effort }, ...EFFORTS.map((e) => ({ key: e, label: t(EFFORT_KEY[e]!), selected: session.effort === e }))];
  const permWords = plain?.permissions ?? PERMISSIONS.map((p) => ({ value: p, label: t(PERMISSION_KEYS[p].label), hint: t(PERMISSION_KEYS[p].hint) }));
  const permItems = permWords.map(({ value: p, label, hint }) => ({ key: p, label, hint: p === "plan" && features && !features.plan ? t("develop.cmd.why.noPlan") : hint, disabled: p === "plan" && !!features && !features.plan, selected: session.permission === p }));

  const placeholder = plain?.placeholder ?? t(running ? "develop.sayRunning" : "develop.placeholder");
  useGrow(input, shownText(doc) || placeholder);
  const canCompact = whyNot(pageState, "compact") === undefined;
  const attached = images.length > 0 || picks.length > 0 || !!consoleNote;
  // While something is being said, there will be words.
  const empty = !text.trim() && !attached && !voice;
  const sayLabel = t(waits ? "develop.voiceSends" : running ? (canSteer ? "develop.add" : "develop.queued") : "develop.send");
  const listOpen = !waits && menu !== null && (menu === "/" ? true : files !== null || atQuery !== null);
  const permission = <PillMenu {...pillProps("perm")} name={t("develop.permission")} icon={<Glyph name="shield" size={13} />} value={permWords.find((p) => p.value === session.permission)?.label ?? session.permission} items={permItems} onPick={(k) => onSettings({ permission: k as Permission })} className="orders-pill-perm" />;
  return (
    <div className="develop-compose">
      {onQueueChange && <QueueList key={session.id} title={plain?.queueTitle} queue={queue} running={running} onChange={onQueueChange} {...(busy ? {} : { onSendNow: (turn: Turn, i: number) => (running && !canSteer ? undefined : void sendQueued(turn, i)) })} />}
      <div
        ref={tellBox}
        className={`composer orders-composer develop-composer${drag ? " drag" : ""}${running ? " running" : ""}${waits ? " waits" : ""}`}
        onDragOver={(e) => {
          if ([...e.dataTransfer.items].some((i) => i.kind === "file")) {
            e.preventDefault();
            setDrag(true);
          }
        }}
        onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setDrag(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDrag(false);
          void take([...e.dataTransfer.files]);
        }}
      >
        {listOpen && (
          <div className="orders-slash develop-picker" role="listbox" id={`develop-picker-${session.id}`} aria-label={t(menu === "/" ? "develop.cmd.title" : "develop.mention.title")}>
            {menu === "/" ? <CommandList items={commands} active={active} onPick={pickCommand} t={t} idOf={(i) => `develop-opt-${session.id}-${i}`} /> : <FileList hits={fileHits} active={active} onPick={pickFile} loading={!files || files.q !== atQuery} error={files?.error ?? ""} partial={!!files?.partial} t={t} idOf={(i) => `develop-opt-${session.id}-${i}`} />}
          </div>
        )}
        {/* Preview: a chip per picked element, removable */}
        {picks.length > 0 && (
          <div className="orders-chips develop-pick-chips">
            {picks.map((p, i) => {
              const l = pickLabel(p);
              const label = t("develop.preview.chip", { name: l.name, path: l.path });
              return (
                <span key={`${p.url}#${p.selector}`} className="develop-pick-chip" title={`${p.selector}\n${p.url}`}>
                  <span>{label}</span>
                  <button type="button" className="orders-chip-x" title={t("develop.preview.remove", { name: l.name })} aria-label={t("develop.preview.remove", { name: l.name })} onClick={() => setPicks(session.id, picks.filter((_, j) => j !== i))}>
                    <Glyph name="close" size={10} weight={1.6} />
                  </button>
                </span>
              );
            })}
          </div>
        )}
        {/* Preview (desktop client): the page's console, sent after the words */}
        {consoleNote && (
          <div className="orders-chips develop-pick-chips">
            <span className="develop-pick-chip" title={consoleNote.block.slice(0, 600)}>
              <span>{consoleNote.label}</span>
              <button type="button" className="orders-chip-x" title={t("develop.preview.removeConsole")} aria-label={t("develop.preview.removeConsole")} onClick={() => setConsoleNote(session.id, null)}>
                <Glyph name="close" size={10} weight={1.6} />
              </button>
            </span>
          </div>
        )}
        {images.length > 0 && (
          <div className="orders-chips">
            {images.map((im, i) => (
              <span key={i} className="orders-chip-img">
                <img src={imageURL(im)} alt="" />
                <button type="button" className="orders-chip-x" title={t("orders.removeImage")} aria-label={t("orders.removeImage")} onClick={() => setImages(images.filter((_, j) => j !== i))}>
                  <Glyph name="close" size={10} weight={1.6} />
                </button>
              </span>
            ))}
          </div>
        )}
        <textarea
          dir="auto"
          ref={input}
          rows={plain?.rows ?? 1}
          autoFocus={plain?.autoFocus}
          value={shownText(doc)}
          disabled={session.missing}
          readOnly={waits}
          aria-busy={waits}
          placeholder={placeholder}
          aria-label={plain?.placeholder ?? t("develop.say")}
          aria-autocomplete="list"
          aria-expanded={listOpen}
          aria-controls={listOpen ? `develop-picker-${session.id}` : undefined}
          // The highlighted option of the `/` or `@` list is announced as ↑/↓ move it
          aria-activedescendant={listOpen && count > 0 ? `develop-opt-${session.id}-${active}` : undefined}
          onChange={(e) => {
            const el = e.target;
            const { doc: next, caret: at } = typedShown(doc, el.value, el.selectionStart ?? el.value.length);
            dictationAt(session.id)?.edit(next.text, at, next.marks);
            const write = () => {
              setText(next.text);
              setFixed(next);
              setCaret(at);
            };
            // Struck words that were written into are gone: the browser leaves the caret at the end of a field it is given other words for.
            if (shownText(next) !== el.value) {
              flushSync(write);
              el.setSelectionRange(toShown(next, at), toShown(next, at));
            } else write();
            if (walk.index >= 0) setWalk({ index: -1, draft: "" });
          }}
          onCompositionStart={() => compose(true)}
          onCompositionEnd={() => compose(false)}
          onSelect={(e) => setCaret(toText(doc, e.currentTarget.selectionStart ?? 0))}
          onClick={(e) => {
            const struck = struckAt(layer.current, e.clientX, e.clientY);
            if (struck !== null && !waits && e.currentTarget.selectionStart === e.currentTarget.selectionEnd) review(toggle(doc, struck));
          }}
          onBlur={() => setDismissed(`${caret}:${text}`)}
          onFocus={() => setDismissed(null)}
          onPaste={(e) => {
            const pasted = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
            if (pasted.length) {
              e.preventDefault();
              void take(pasted);
            }
          }}
          onKeyDown={onKeyDown}
        />
        <SpokenLayer box={input} layer={layer} doc={doc} />
        <input ref={pick} type="file" accept="image/*" multiple hidden onChange={(e) => (void take([...(e.target.files ?? [])]), (e.target.value = ""))} />
        <div className="orders-composer-bar">
          <div className="orders-composer-tools">
            {waits && (
              <span className="develop-voice-wait" role="status">
                <span>{t("develop.voiceSends")}</span>
                <button type="button" title={t("develop.voiceKeepHint")} onClick={() => dictationAt(session.id)?.keep()}>{t("develop.voiceKeep")}</button>
              </span>
            )}
            <button type="button" className="chat-attach" title={t("orders.attach")} aria-label={t("orders.attach")} onClick={() => pick.current?.click()}>
              <Glyph name={plain ? "plus" : "attach"} size={16} />
            </button>
            {plain?.before}
            {!plain?.before && permission}
          </div>
          <div className="orders-composer-send">
            {plain?.before && permission}
            {plain?.model}
            {/* The model on the right, beside send (as Orca has it); the permission stays with attach on the left */}
            {!plain && <PillMenu {...pillProps("model")} name={t("orders.team.model")} icon={<Glyph name="task" size={13} />} value={session.model ? (chosen?.model ?? savedModel(session.model, t).label) : t("orders.model.pill")} title={chosen ? `${chosen.runtime} · ${chosen.model}` : (session.model ?? defaultModel)} items={modelItems} onPick={(k) => k !== (session.model ?? "") && onSettings({ model: k || null })} foot={modelFoot} className="orders-pill-model" />}
            {!plain && features?.effort !== false && <PillMenu {...pillProps("effort")} name={t("develop.effort")} icon={<Glyph name="gear" size={13} />} value={session.effort ? t(EFFORT_KEY[session.effort] ?? "orders.model.default") : t("develop.effort")} items={effortItems} onPick={(k) => onSettings({ effort: k || null })} className="orders-pill-effort" />}
            <VoiceButton state={voice?.state ?? "idle"} onPress={press} disabled={session.missing} />
            <ContextRing tokens={report.contextTokens ?? usage?.contextTokens} window={report.contextWindow ?? usage?.contextWindow} costUsd={usage?.costUsd} estimated={usage?.estimated} onCompact={canCompact ? () => void compact() : undefined} compactNote={running ? t("develop.ring.busy") : undefined} {...(plain ? { from: 0.7 } : {})} />
            {running && (!plain || empty) && (
              <button type="button" className="chat-send orders-stop" title={t("develop.stop")} aria-label={t("develop.stop")} disabled={stopping} onClick={onStop}>
                <Glyph name="stop" size={14} weight={1.6} />
              </button>
            )}
            {(!running || !plain || !empty) && (
              <button type="button" className="chat-send" title={sayLabel} aria-label={sayLabel} aria-disabled={waits || undefined} disabled={empty || (busy && !follows) || session.missing} onClick={() => void submit(false)}>
                {waits || reading ? <Spinner /> : <Glyph name="send" size={16} weight={1.6} />}
              </button>
            )}
          </div>
        </div>
      </div>
      {!waits && <SpokenNote doc={doc} onDoc={review} />}
      {lostImages > 0 && (
        <p className="develop-hint develop-draft-lost">
          {t("develop.draft.lost", { n: lostImages })}{" "}
          <button type="button" className="linkish" onClick={() => setLostImages(0)}>
            <Glyph name="close" size={9} weight={1.6} />
          </button>
        </p>
      )}
      {notKept && <p className="develop-hint develop-draft-lost" role="status">{t("develop.draft.unkept")}</p>}
      {note && <p className="develop-hint" role="status">{t(`mic.note.${note.kind}`, note)}</p>}
      {err && <p className="develop-err" role="alert">{err}</p>}
    </div>
  );
}

type T = ReturnType<typeof useLang>["t"];

/** The `/` list: the page's commands, the runtime's, the project's skills, each group headed. */
function CommandList({ items, active, onPick, t, idOf }: { items: CommandItem[]; active: number; onPick: (c: CommandItem) => void; t: T; idOf: (i: number) => string }) {
  if (!items.length) return <p className="develop-picker-empty">{t("develop.cmd.none")}</p>;
  const head: Record<CommandItem["kind"], Key> = { page: "develop.cmd.page", runtime: "develop.cmd.runtime", skill: "develop.cmd.skills" };
  return (
    <>
      {items.map((c, i) => (
        <div key={`${c.kind}:${c.name}`} role="presentation">
          {(i === 0 || items[i - 1]!.kind !== c.kind) && <div className="orders-menu-head develop-picker-head">{t(head[c.kind])}</div>}
          <button
            type="button"
            role="option"
            id={idOf(i)}
            tabIndex={-1}
            aria-selected={i === active}
            aria-disabled={c.kind === "page" && !!c.why}
            className={`orders-slash-opt develop-cmd${i === active ? " on" : ""}${c.kind === "page" && c.why ? " off" : ""}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onPick(c)}
          >
            <code>/{c.name}</code>
            <span>{c.kind === "page" ? t(PAGE_KEY[c.name]) : c.description}</span>
            {c.kind === "page" && c.why && <small>{t(`develop.cmd.why.${c.why}`)}</small>}
            {c.kind === "runtime" && c.argumentHint && <small>{c.argumentHint}</small>}
          </button>
        </div>
      ))}
    </>
  );
}

/** The `@` list: each match's name, with its folder beside it. */
function FileList({ hits, active, onPick, loading, error, partial, t, idOf }: { hits: FileHit[]; active: number; onPick: (h: FileHit) => void; loading: boolean; error: string; partial: boolean; t: T; idOf: (i: number) => string }) {
  if (error) return <p className="develop-picker-empty">{error}</p>;
  if (!hits.length) return <p className="develop-picker-empty">{t(loading ? "develop.mention.loading" : "develop.mention.none")}</p>;
  return (
    <>
      <div className="orders-menu-head develop-picker-head">{t("develop.mention.title")}</div>
      {hits.map((h, i) => {
        const cut = h.path.lastIndexOf("/");
        const name = h.path.slice(cut + 1);
        const dir = cut > 0 ? h.path.slice(0, cut) : "";
        return (
          <button key={h.path} type="button" role="option" id={idOf(i)} tabIndex={-1} aria-selected={i === active} className={`orders-slash-opt develop-file${i === active ? " on" : ""}`} title={h.path} onMouseDown={(e) => e.preventDefault()} onClick={() => onPick(h)}>
            {h.dir ? (
              <svg className="develop-file-icon" width="14" height="14" viewBox="0 0 16 16" aria-label={t("develop.mention.folder")}>
                <path d="M2 4.2C2 3.5 2.5 3 3.2 3H6.3L7.8 4.6H12.8C13.5 4.6 14 5.1 14 5.8V11.8C14 12.5 13.5 13 12.8 13H3.2C2.5 13 2 12.5 2 11.8Z" fill="none" stroke="currentColor" strokeWidth="1.3" />
              </svg>
            ) : (
              <Glyph name="read" size={14} />
            )}
            <span className="develop-file-name">
              {name}
              {h.dir ? "/" : ""}
            </span>
            {dir && <small className="develop-file-dir">{dir}</small>}
          </button>
        );
      })}
      {partial && <p className="develop-picker-empty">{t("develop.mention.partial")}</p>}
    </>
  );
}
