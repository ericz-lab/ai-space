import { useEffect, useRef, useState, type RefObject } from "react";
import { type ChatImage, addChatImages, imageURL, leftWords } from "../chat-images.ts";
import { MAX_IMAGE_BYTES } from "../../space/orders/types.ts";
import { Glyph } from "../Glyph.tsx";
import { useGrow } from "../grow.ts";
import { tellBox } from "../narrow.ts";
import { type ModelChoice, answerJson, sendJson } from "../api.ts";
import { type Key, useLang } from "../i18n.ts";
import { reasonKey, savedModel } from "../model-choices.tsx";
import { Avatar, type MenuItem, PillMenu } from "../OrdersBits.tsx";
import { imeKey } from "../ime-keys.ts";
import { GoalForm, emptyDraft } from "./OrdersGoal.tsx";
import { type GoalDraft, draftBody } from "./orders-goal.ts";
import { EFFORT_KEY, PERM_KEY } from "../run-options.ts";
import { EFFORTS, type LeadView, type OrderView, type Permission, type SlashCommand, atMatches, atQuery, memberOff, nameIn, pickableAt, sendWhen, slashMatches, slashQuery, slashWithText } from "../orders-rules.ts";
import { steerRun } from "../run-follow.ts";
import { AnswerLost, SameAgain } from "../send-once.ts";

/**
 * The Orders window's message box (docs/orders.md#the-command-desk-page-as-built), one component for
 * New order and inside a topic, laid out as the vendors' agent apps lay theirs out: the picture on
 * top, the words (1 to about 8 lines), and a footer row inside the box with attach and quiet pills
 * on the left (To, Mode, Model, Effort, Permission) and Send on the right. `/` at the start of an
 * empty box lists commands, `@` lists the members to give the order to. While the lead's turn runs
 * Enter adds the words to it (steer) and Alt+Enter queues them for the next turn (`when: "queue"`);
 * a runtime that cannot take a message queues on Enter. An empty box while it runs turns Send into
 * Stop. Queued orders wait as chips above the box, with Send now and remove.
 */

/** Who an order may go to: the Director or a member; a member on another machine is shown greyed. */
export type ToOption = { role: string; title: string; i18n?: { zh?: { title?: string } }; agent: string; machine: string; director: boolean; enabled: boolean };
export type ToPick = { value: string; options: ToOption[]; onChange: (role: string) => void };
export type ModePick = { value: "plan" | null; can: boolean; onChange: (v: "plan" | null) => void };
export type EffortPick = { value: string | null; onChange: (v: string | null) => void };
export type PermPick = { value: Permission; name: string; onChange: (p: Permission) => void; error?: string; readOnly?: boolean };

/** What the box's model control shows and does. */
export type ModelPick = {
  /** The choice; null is Default. */
  value: string | null;
  onChange: (value: string | null) => void;
  options: ModelChoice[];
  /** What Default stands for here, named in the menu. */
  defaultName: string;
  /** One or two lines under the choices. */
  notes: string[];
  /** Drawn open (a static render: tests). */
  initialOpen?: boolean;
};

type T = ReturnType<typeof useLang>["t"];
export const optionLabel = (o: ModelChoice, t: T) => `${o.runtime} · ${t(`modelTier.${o.tier}`)} · ${o.model}`;

type PillName = "to" | "mode" | "model" | "effort" | "perm";

/** The model control: Default (naming what it stands for) and the models grouped by runtime, an unavailable one greyed. */
export function ModelMenu({ value, onChange, options, defaultName, notes, initialOpen, open, onOpen }: ModelPick & { open?: boolean; onOpen?: (o: boolean) => void }) {
  const { t } = useLang();
  const current = value ? options.find((o) => o.value === value) : undefined;
  const label = value ? (current?.model ?? savedModel(value, t).label) : t("orders.model.pill");
  const runtimes = [...new Set(options.map((o) => o.runtime))];
  const items: MenuItem[] = [
    { key: "", label: t("orders.model.default"), hint: defaultName, selected: !value },
    ...options.map((o) => ({ key: o.value, label: o.model, hint: `${t(`modelTier.${o.tier}`)}${o.unavailable ? ` · ${t(reasonKey(o.unavailable))}` : ""}`, disabled: !!o.unavailable, selected: o.value === value, group: runtimes.length > 1 ? o.runtime : undefined })),
    ...(value && !current ? [{ key: `missing:${value}`, ...savedModel(value, t), disabled: true, selected: true }] : []),
  ];
  return <PillMenu name={t("orders.team.model")} icon={<Glyph name="task" size={13} />} value={label} title={current ? optionLabel(current, t) : value ?? defaultName} items={items} onPick={(k) => k !== (value ?? "") && onChange(k || null)} foot={notes} initialOpen={initialOpen} open={open} onOpen={onOpen} className="orders-pill-model" />;
}

/** A draft per place (a topic, or the new order), kept while the page stays loaded. */
const drafts = new Map<string, string>();

const SLASH_KEY: Record<SlashCommand, Key> = {
  new: "orders.cmd.new", plan: "orders.cmd.plan", model: "orders.cmd.model", effort: "orders.cmd.effort", to: "orders.cmd.to", stop: "orders.cmd.stop", queue: "orders.cmd.queue",
  schedule: "orders.cmd.schedule", rename: "orders.cmd.rename", archive: "orders.cmd.archive", done: "orders.cmd.done", board: "orders.cmd.board", settings: "orders.cmd.settings", help: "orders.cmd.help",
};
const PERM_HINT: Record<Permission, Key> = { ask: "orders.permAsk", edit: "orders.permEdit", full: "orders.perm.fullHint" };

export type ComposerProps = {
  /** New order, or a follow-up in a topic (`topic`). */
  topic?: number;
  /** The draft's place: `new`, or the topic's id. */
  draftKey: string;
  label: string;
  placeholder: string;
  /** New order: the menu of who gets it. Inside a topic: the lead, fixed. */
  to?: ToPick;
  lead?: LeadView;
  mode?: ModePick;
  model?: ModelPick;
  /** Absent when the lead's runtime takes no effort. */
  effort?: EffortPick | null;
  permission?: PermPick | null;
  /** The lead's turn runs: Enter adds to it unless it cannot take a message. */
  running?: { canSteer: boolean; onStop: () => void; stopping: boolean } | null;
  /** The topic can be marked done (`canFinish`): `/done` is offered. */
  canFinish?: boolean;
  /** The topic's queued orders, drawn as chips above the box. */
  queued?: OrderView[];
  /** A command the window carries out (`/new`, `/rename`, `/board`, …), with the words after it. */
  onCommand?: (c: SlashCommand, rest?: string) => void;
  onSent: (topic: number | null) => void;
  /** Something the window put in the box (a suggestion), once per `at`. */
  seed?: { text: string; at: number } | null;
  /** The window focuses the box with `/`. */
  inputRef?: RefObject<HTMLTextAreaElement | null>;
  /** The hero's box: centred and taller. */
  hero?: boolean;
  /**
   * The Goal pill (docs/orders.md#goals). New order (`true`): the goal's fields open in the box and go
   * with the order, for the topic it lands in. In a topic: the pill opens the goal strip's form.
   */
  goal?: true | { on: boolean; onOpen: () => void };
  /** Static renders (tests): the goal's form open with this draft. */
  initialGoal?: GoalDraft;
  error?: string;
  /** Static renders (tests): the box's words and an open menu. */
  initialText?: string;
  initialPill?: PillName;
};

export function Composer(p: ComposerProps) {
  const { lang, t } = useLang();
  const [text, setTextState] = useState(() => p.initialText ?? drafts.get(p.draftKey) ?? "");
  const setText = (v: string) => {
    setTextState(v);
    if (v) drafts.set(p.draftKey, v);
    else drafts.delete(p.draftKey);
  };
  useEffect(() => setTextState(drafts.get(p.draftKey) ?? p.initialText ?? ""), [p.draftKey]);
  useEffect(() => {
    if (!p.seed) return;
    setText(p.seed.text);
    own.current?.focus();
  }, [p.seed?.at]);
  const [image, setImage] = useState<ChatImage | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [drag, setDrag] = useState(false);
  const [pill, setPill] = useState<PillName | null>(p.initialPill ?? null);
  const [queueNext, setQueueNext] = useState(false);
  // The goal that goes with a new order: null when none.
  const [goal, setGoal] = useState<GoalDraft | null>(p.initialGoal ?? null);
  // The command or member list under `/` or `@`: which line is active, and the text it was closed at.
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const pick = useRef<HTMLInputElement>(null);
  const posts = useRef(new SameAgain());
  const own = useRef<HTMLTextAreaElement>(null);

  const inTopic = p.topic !== undefined;
  const running = !!p.running;
  const canSteer = p.running?.canSteer ?? true;
  const slash = dismissed === text ? null : slashQuery(text);
  const at = dismissed === text || inTopic || !p.to ? null : atQuery(text);
  const commands = slash !== null ? slashMatches(slash, { inTopic, running, effort: !!p.effort, canFinish: p.canFinish }) : [];
  const people = at !== null && p.to ? atMatches(p.to.options, at) : [];
  const listOpen = (slash !== null && commands.length > 0) || (at !== null && people.length > 0);
  const off = slash !== null ? commands.map(() => false) : people.map(memberOff);
  const on = pickableAt(off, active);
  useEffect(() => setActive(0), [slash, at]);

  const take = async (files: File[]) => {
    const images = files.filter((f) => f.type.startsWith("image/"));
    if (!images.length) return;
    const { added, left } = await addChatImages(images.slice(0, 1), [], { max: MAX_IMAGE_BYTES });
    if (added[0]) setImage(added[0]);
    setErr(leftWords(left, t));
  };

  const runCommand = (c: SlashCommand, rest?: string) => {
    setText("");
    setDismissed(null);
    if (c === "plan" && p.mode) return p.mode.can && p.mode.onChange(p.mode.value === "plan" ? null : "plan");
    if (c === "model") return setPill("model");
    if (c === "effort") return setPill("effort");
    if (c === "to") return setPill("to");
    if (c === "stop") return p.running?.onStop();
    if (c === "queue") {
      if (rest) return void send("queue", rest);
      return setQueueNext(true);
    }
    p.onCommand?.(c, rest);
  };
  const pickMember = (role: string) => {
    p.to?.onChange(role);
    setText("");
  };

  const send = async (when: "now" | "queue", words = text) => {
    const message = words.trim();
    if (!message || busy) return;
    const whole = slashWithText(message);
    if (whole && (whole.command === "schedule" || whole.command === "queue") && words === text) return runCommand(whole.command, whole.rest);
    setBusy(true);
    try {
      const body: Record<string, unknown> = { text: message, ...(image ? { image: { mediaType: image.mediaType, data: image.data } } : {}) };
      if (inTopic) body.topic = p.topic;
      else {
        if (p.to && p.to.value && p.to.value !== "director") body.to = p.to.value;
        if (p.model?.value) body.model = p.model.value;
        if (p.mode?.value) body.mode = p.mode.value;
        if (p.effort?.value) body.effort = p.effort.value;
        // A goal with both fields empty was opened and left: nothing goes. Anything else is the server's to check.
        if (goal && (goal.text.trim() || goal.doneWhen.trim())) body.goal = draftBody(goal);
      }
      if (when === "queue") body.when = "queue";
      const d = await answerJson<{ order: OrderView }>(await posts.current.send("/api/orders", body));
      // Asking until an answer comes can take a while: only what was sent leaves the box.
      if (drafts.get(p.draftKey) === text) drafts.delete(p.draftKey);
      setTextState((now) => (now === text ? "" : now));
      setImage((now) => (now === image ? null : now));
      setGoal((now) => (now === goal ? null : now));
      setErr("");
      setQueueNext(false);
      p.onSent(d.order.topic);
    } catch (e) {
      // `/queue` and its words left the box at the press.
      if (words !== text) setTextState((now) => now || text);
      setErr(e instanceof AnswerLost ? t("orders.answerLost") : String((e as Error).message || e));
    } finally {
      setBusy(false);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (imeKey(e)) return;
    if (listOpen) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const by = e.key === "ArrowDown" ? 1 : -1;
        setActive(pickableAt(off, on + by, by));
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        if (slash !== null) runCommand(commands[on]!);
        else if (people[on]) pickMember(people[on].role);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setDismissed(text);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void send(queueNext ? "queue" : sendWhen(running, canSteer, e.altKey));
    }
  };

  // The pills, left to right: To, Mode, Model, Effort, Permission.
  const pillProps = (name: PillName) => ({ open: pill === name, onOpen: (o: boolean) => setPill(o ? name : pill === name ? null : pill) });
  const toPill = p.lead ? (
    <PillMenu fixed name={t("orders.to")} icon={<Avatar name={nameIn(lang, p.lead) || p.lead.agent} size="sm" />} value={nameIn(lang, p.lead) || p.lead.agent} items={[]} onPick={() => {}} title={`${t("orders.to")}: ${nameIn(lang, p.lead) || p.lead.agent}`} className="orders-pill-to" />
  ) : p.to ? (
    (() => {
      const cur = p.to.options.find((o) => o.role === p.to!.value) ?? p.to.options.find((o) => o.director);
      const curName = cur ? nameIn(lang, cur) : t("orders.director");
      return (
        <PillMenu
          {...pillProps("to")}
          name={t("orders.to")}
          icon={<Avatar name={curName} size="sm" />}
          value={curName}
          className="orders-pill-to"
          items={p.to.options.map((o) => ({
            key: o.role,
            label: nameIn(lang, o),
            lead: <Avatar name={nameIn(lang, o)} size="sm" />,
            hint: o.director ? t("orders.to.directorHint") : o.machine ? t("orders.to.remote", { machine: o.machine }) : !o.enabled ? t("orders.to.disabled") : t("orders.to.memberHint"),
            disabled: !o.director && (!!o.machine || !o.enabled),
            selected: o.role === (cur?.role ?? ""),
          }))}
          onPick={(k) => p.to!.onChange(k)}
          foot={[t("orders.to.foot")]}
        />
      );
    })()
  ) : null;
  const modePill = p.mode ? (
    <PillMenu
      {...pillProps("mode")}
      name={t("orders.mode")}
      icon={<Glyph name="plan" size={13} />}
      value={p.mode.value === "plan" ? t("orders.mode.pillPlan") : t("orders.mode.pill")}
      className={`orders-pill-mode${p.mode.value === "plan" ? " lit" : ""}`}
      title={p.mode.can ? undefined : t("orders.mode.cannot")}
      items={[
        { key: "default", label: t("orders.mode.pill"), hint: t("orders.mode.defaultHint"), selected: p.mode.value !== "plan" },
        { key: "plan", label: t("orders.mode.pillPlan"), hint: p.mode.can ? t("orders.mode.planHint") : t("orders.mode.cannot"), disabled: !p.mode.can, selected: p.mode.value === "plan" },
      ]}
      onPick={(k) => p.mode!.onChange(k === "plan" ? "plan" : null)}
      foot={[inTopic ? t("orders.model.nextTurn") : t("orders.mode.newNote")]}
    />
  ) : null;
  const modelPill = p.model ? <ModelMenu {...p.model} {...pillProps("model")} /> : null;
  const effortPill = p.effort ? (
    <PillMenu
      {...pillProps("effort")}
      name={t("orders.effort")}
      icon={<Glyph name="monitor" size={13} />}
      value={p.effort.value ? t("orders.effort.pillOf", { effort: t(EFFORT_KEY[p.effort.value] ?? "orders.effort.default") }) : t("orders.effort.pill")}
      className="orders-pill-effort"
      items={[{ key: "", label: t("orders.effort.default"), hint: t("orders.effort.defaultHint"), selected: !p.effort.value }, ...EFFORTS.map((e) => ({ key: e, label: t(EFFORT_KEY[e]!), selected: p.effort!.value === e }))]}
      onPick={(k) => p.effort!.onChange(k || null)}
      foot={[inTopic ? t("orders.model.nextTurn") : t("orders.mode.newNote")]}
    />
  ) : null;
  const permPill = p.permission ? (
    <PillMenu
      {...pillProps("perm")}
      name={t("orders.permission")}
      icon={<Glyph name="shield" size={13} />}
      value={t(PERM_KEY[p.permission.value])}
      className="orders-pill-perm"
      disabled={p.permission.readOnly}
      items={(["ask", "edit", "full"] as Permission[]).map((v) => ({ key: v, label: t(PERM_KEY[v]), hint: t(PERM_HINT[v]), selected: p.permission!.value === v }))}
      onPick={(k) => k !== p.permission!.value && p.permission!.onChange(k as Permission)}
      foot={[t("orders.perm.foot", { name: p.permission.name }), ...(p.permission.value === "full" ? [t("orders.team.fullWarning", { name: p.permission.name })] : [])]}
    />
  ) : null;

  const placeholder = running ? t(canSteer ? "orders.box.running" : "orders.box.runningQueue") : p.placeholder;
  useGrow(own, text || placeholder);
  const showStop = running && !text.trim() && !image;
  const alt = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? "⌥" : "Alt";
  const queuedChips = (p.queued ?? []).filter((o) => o.queued);

  return (
    <div className={`orders-compose${p.hero ? " hero" : ""}`}>
      {queuedChips.length > 0 && (
        <ul className="orders-queue" aria-label={t("orders.queue.title")}>
          {queuedChips.map((o) => (
            <QueuedChip key={o.id} order={o} onChanged={() => p.onSent(p.topic ?? null)} />
          ))}
        </ul>
      )}
      <div
        ref={tellBox}
        className={`composer orders-composer${drag ? " drag" : ""}${running ? " running" : ""}`}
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
        {image && (
          <div className="orders-chips">
            <span className="orders-chip-img">
              <img src={imageURL(image)} alt="" />
              <button type="button" className="orders-chip-x" title={t("orders.removeImage")} aria-label={t("orders.removeImage")} onClick={() => setImage(null)}>
                <Glyph name="close" size={10} weight={1.6} />
              </button>
            </span>
          </div>
        )}
        {goal && p.goal === true && !inTopic && <GoalForm compact draft={goal} onChange={setGoal} />}
        {listOpen && (
          <div className="orders-slash" role="listbox" aria-label={slash !== null ? t("orders.cmd.title") : t("orders.to")}>
            {slash !== null
              ? commands.map((c, i) => (
                  <button key={c} type="button" role="option" aria-selected={i === on} className={`orders-slash-opt${i === on ? " on" : ""}`} onMouseDown={(e) => e.preventDefault()} onClick={() => runCommand(c)}>
                    <code>/{c}</code>
                    <span>{t(SLASH_KEY[c])}</span>
                  </button>
                ))
              : people.map((m, i) => (
                  <button key={m.role} type="button" role="option" aria-selected={i === on} disabled={memberOff(m)} className={`orders-slash-opt${i === on ? " on" : ""}`} onMouseDown={(e) => e.preventDefault()} onClick={() => pickMember(m.role)}>
                    <Avatar name={nameIn(lang, m)} size="sm" />
                    <span>{nameIn(lang, m)}</span>
                    <small>{m.director ? t("orders.to.directorHint") : m.machine ? t("orders.to.remote", { machine: m.machine }) : `@${m.role}`}</small>
                  </button>
                ))}
          </div>
        )}
        <textarea
          dir="auto"
          ref={(el) => {
            (own as { current: HTMLTextAreaElement | null }).current = el;
            if (p.inputRef) (p.inputRef as { current: HTMLTextAreaElement | null }).current = el;
          }}
          rows={1}
          value={text}
          placeholder={placeholder}
          aria-label={p.label}
          aria-autocomplete="list"
          aria-expanded={listOpen}
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => {
            const files = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
            if (files.length) {
              e.preventDefault();
              void take(files);
            }
          }}
          onKeyDown={onKeyDown}
        />
        <div className="orders-composer-bar">
          <div className="orders-composer-tools">
            <button type="button" className="chat-attach" title={t("orders.attach")} aria-label={t("orders.attach")} onClick={() => pick.current?.click()}>
              <Glyph name="attach" size={16} />
            </button>
            {toPill}
            {modePill}
            {modelPill}
            {effortPill}
            {permPill}
            {p.goal === true && !inTopic && (
              <button type="button" className={`orders-pill orders-pill-goal${goal ? " lit" : ""}`} aria-pressed={!!goal} title={goal ? t("orders.goal.remove") : t("orders.goal.add")} onClick={() => setGoal(goal ? null : emptyDraft())}>
                <Glyph name="goal" size={13} />
                <span className="orders-pill-text">{t(goal ? "orders.goal.pillOn" : "orders.goal")}</span>
              </button>
            )}
            {p.goal && p.goal !== true && (
              <button type="button" className={`orders-pill orders-pill-goal${p.goal.on ? " lit" : ""}`} title={p.goal.on ? t("orders.goal.edit") : t("orders.goal.add")} onClick={(p.goal as { onOpen: () => void }).onOpen}>
                <Glyph name="goal" size={13} />
                <span className="orders-pill-text">{t(p.goal.on ? "orders.goal.pillOn" : "orders.goal")}</span>
              </button>
            )}
            {queueNext && (
              <button type="button" className="orders-pill lit" title={t("orders.queue.nextOff")} onClick={() => setQueueNext(false)}>
                <Glyph name="queue" size={13} />
                <span className="orders-pill-text">{t("orders.queue.next")}</span>
              </button>
            )}
          </div>
          <div className="orders-composer-send">
            {running && text.trim() && (
              <button type="button" className="btn2 sm ghost orders-queue-btn" title={t("orders.queue.hint", { alt })} disabled={busy} onClick={() => void send("queue")}>
                <Glyph name="queue" size={13} />
                <span>{t("orders.queue.button")}</span>
              </button>
            )}
            {showStop ? (
              <button type="button" className="chat-send orders-stop" title={t("orders.stop")} aria-label={t("orders.stop")} disabled={p.running!.stopping} onClick={p.running!.onStop}>
                <Glyph name="stop" size={14} />
              </button>
            ) : (
              <button type="button" className="chat-send" title={t("orders.send")} aria-label={t("orders.send")} disabled={!text.trim() || busy} onClick={() => void send(queueNext ? "queue" : sendWhen(running, canSteer, false))}>
                <Glyph name="send" size={16} weight={1.6} />
              </button>
            )}
          </div>
        </div>
        <input ref={pick} type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden onChange={(e) => { void take([...(e.target.files ?? [])]); e.target.value = ""; }} />
      </div>
      {running && <p className="orders-hint">{canSteer ? t("orders.box.hint", { alt }) : t("orders.box.hintNoSteer")}</p>}
      {(err || p.error || p.permission?.error) && (
        <p className="orders-err" role="alert">
          {err || p.error || p.permission?.error}
        </p>
      )}
    </div>
  );
}

/** A queued order above the box: its words on one line, Send now, remove. */
function QueuedChip({ order, onChanged }: { order: OrderView; onChanged: () => void }) {
  const { t } = useLang();
  const [err, setErr] = useState("");
  const act = (p: Promise<unknown>) => p.then(() => { setErr(""); onChanged(); }).catch((e) => setErr(String((e as Error).message || e)));
  return (
    <li className="orders-queued" title={err || order.text}>
      <Glyph name="queue" size={13} />
      <span className="orders-queued-text">{order.text}</span>
      <button type="button" className="orders-queued-now" onClick={() => act(sendJson("POST", `/api/orders/${order.id}/now`))}>
        {t("orders.queue.now")}
      </button>
      <button type="button" className="orders-chip-x" title={t("orders.queue.remove")} aria-label={t("orders.queue.remove")} onClick={() => act(sendJson("DELETE", `/api/orders/${order.id}`))}>
        <Glyph name="close" size={10} weight={1.6} />
      </button>
    </li>
  );
}

/**
 * One line for the delegate, added to its running turn through the run's own steer route, as the
 * owner does from the delegate's chat (here, or the peer's route for a delegate on another machine).
 * It shows in the run's steps as the person's message once the runtime reports it read. The same
 * box as the composer's, on one line.
 */
export function SayBox({ base, runId }: { base: string; runId: string }) {
  const { t } = useLang();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const send = async () => {
    const message = text.trim();
    if (!message || busy) return;
    setBusy(true);
    const error = await steerRun(base, runId, message).catch((e: unknown) => e);
    if (error instanceof AnswerLost) setErr(t("chat.mayHave"));
    else if (error === null) {
      setText("");
      setErr("");
    } else setErr(t("orders.sayFailed", { error: String(error) }));
    setBusy(false);
  };
  return (
    <div className="orders-compose">
      <div className="composer orders-composer orders-composer-line">
        <input
          value={text}
          placeholder={t("orders.say")}
          aria-label={t("orders.say")}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !imeKey(e)) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <button type="button" className="chat-send" title={t("orders.send")} aria-label={t("orders.send")} disabled={!text.trim() || busy} onClick={() => void send()}>
          <Glyph name="send" size={16} weight={1.6} />
        </button>
      </div>
      {err && <p className="orders-err" role="alert">{err}</p>}
    </div>
  );
}
