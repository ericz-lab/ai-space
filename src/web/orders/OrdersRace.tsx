import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { RaceView, RacerView } from "../../space/agents/race-view.ts";
import type { WorktreeView } from "../../space/worktrees/service.ts";
import { Glyph } from "../Glyph.tsx";
import { ConfirmButton } from "../Controls.tsx";
import { StatusGlyph, useDelegateName } from "../OrdersBits.tsx";
import { ChangesView } from "./OrdersChanges.tsx";
import { getJson, sendJson } from "../api.ts";
import { useLang } from "../i18n.ts";
import { pollWhileVisible } from "../poll.ts";
import { canPick, compareFiles, racerGlyph, racerStat } from "./race-rules.ts";

/**
 * A topic's races (docs/orders.md#race), one block each under the worktree chips: the race, then a
 * row per racer (its model, state, worktree and diff stat, Changes, Pick), and the files the racers
 * touched side by side. Changes opens the racer's worktree in the Changes sheet, with a switch to
 * the other racers'. Pick names the winner as `space delegate race pick` does, and the topic's lead
 * is told; nothing is removed. Read again when the topic changes and, while it works, every 20 s.
 */

const POLL_MS = 20_000;

export function RaceBlocks({ session, working, open, refreshKey }: { session: string | null; working: boolean; /** The window is open: a closed one stays mounted and stops asking. */ open: boolean; refreshKey: string }) {
  const [races, setRaces] = useState<RaceView[]>([]);
  const request = useRef(0);
  const load = () => {
    if (!session) return setRaces([]);
    const mine = ++request.current;
    getJson<{ races: RaceView[] }>(`/api/delegations/races?session=${encodeURIComponent(session)}`)
      .then((d) => mine === request.current && setRaces(d.races))
      // Unread this time: the last races stay, and with them an open Changes sheet and the comment being written in it.
      .catch(() => {});
  };
  useEffect(() => setRaces([]), [session]);
  useEffect(load, [session, refreshKey]);
  const live = working || races.some((r) => r.state === "running" || r.state === "starting");
  useEffect(() => {
    if (!live || !open) return;
    return pollWhileVisible(load, POLL_MS);
  }, [session, live, open]);
  if (!races.length) return null;
  return <>{races.map((r) => <RaceBlock key={r.id} race={r} onChanged={load} />)}</>;
}

export function RaceBlock({ race, onChanged, open: initiallyOpen }: { race: RaceView; onChanged: () => void; open?: boolean }) {
  const { t } = useLang();
  const name = useDelegateName();
  const who = name({ to: { ...race.to, machine: "", session: null, runId: null } });
  const [comparing, setComparing] = useState(false);
  const [err, setErr] = useState("");
  const [note, setNote] = useState("");
  // The Changes sheet: which racer's worktree is open, drawn over the whole Orders window.
  const [changes, setChanges] = useState<{ lane: number; worktree: WorktreeView } | null>(null);
  const block = useRef<HTMLElement>(null);
  const fail = (e: unknown) => setErr(String((e as Error).message || e));
  const openChanges = (x: RacerView) => {
    const w = x.worktrees.at(-1);
    if (!w) return;
    getJson<{ worktree: WorktreeView }>(`/api/worktrees/${w.id}`).then((d) => { setErr(""); setChanges({ lane: x.lane, worktree: d.worktree }); }).catch(fail);
  };
  const pick = (x: RacerView) =>
    sendJson("POST", `/api/delegations/races/${race.id}/pick`, { delegation: x.delegation.id })
      .then(() => { setErr(""); setNote(t("race.pickedNote", { label: x.delegation.label })); onChanged(); })
      .catch(fail);
  // Pick until a winner is named; naming another one afterwards is the command's (`space delegate race pick`).
  const pickable = canPick(race) && !race.picked;
  const rows = comparing || initiallyOpen ? compareFiles(race.racers) : [];
  const withTree = race.racers.filter((x) => x.worktrees.length);
  return (
    <section className={`orders-race st-${race.state}`} aria-label={t("race.title", { id: String(race.id) })} ref={block}>
      <header className="orders-race-head">
        <Glyph name="branch" size={13} weight={1.4} className="orders-race-glyph" />
        <b>{t("race.title", { id: String(race.id) })}</b>
        <span className="orders-race-sub">{t("race.sub", { who, n: String(race.racers.length) })}</span>
        <span className="orders-race-state">{t(`race.state.${race.state}`)}</span>
        {race.picked && <span className="orders-race-picked">{race.picked.by === "person" ? t("race.pickedByYou") : t("race.pickedBy", { who: t("orders.director") })}</span>}
      </header>
      <ul className="orders-race-racers" aria-label={t("race.racers")}>
        {race.racers.map((x) => {
          const stat = racerStat(x);
          const w = x.worktrees.at(-1);
          const won = race.picked?.delegation === x.delegation.id;
          return (
            <li key={x.delegation.id} className={`orders-racer${won ? " won" : ""}`}>
              <span className="orders-racer-lane">{x.lane}</span>
              <span className="orders-racer-model" title={x.delegation.label}>{x.model}</span>
              <span className="orders-racer-state">
                <StatusGlyph kind={racerGlyph(x.delegation.state)} label={t(`dlg.state.${x.delegation.state}`)} still />
                {t(`dlg.state.${x.delegation.state}`)}
              </span>
              {w ? (
                <span className="orders-racer-tree" title={w.path}>
                  <Glyph name="branch" size={11} weight={1.3} />
                  <span className="orders-wt-branch">{w.branch}</span>
                  {w.removed && <span className="orders-wt-flag">{t("race.removed")}</span>}
                </span>
              ) : (
                <span className="orders-racer-tree none">{t("race.noWorktree")}</span>
              )}
              {stat ? (
                <span className="orders-racer-stat">
                  {stat.files === 1 ? t("changes.oneFile") : t("changes.files", { n: String(stat.files) })} <span className="chg-plus">+{stat.additions}</span> <span className="chg-minus">−{stat.deletions}</span>
                </span>
              ) : w ? <span className="orders-racer-stat none">{t("race.diffNotRead")}</span> : null}
              <span className="orders-racer-tools">
                {w && <button type="button" className="orders-wt-changes" title={t("changes.openTitle", { branch: w.branch })} onClick={() => openChanges(x)}>{t("changes.open")}</button>}
                {won ? (
                  <span className="orders-racer-won"><Glyph name="check" size={11} weight={2} />{t("race.winner")}</span>
                ) : pickable ? (
                  <ConfirmButton className="orders-wt-remove orders-racer-pick" label={t("race.pick")} ask={t("race.pickAsk")} onConfirm={() => void pick(x)} />
                ) : null}
              </span>
            </li>
          );
        })}
      </ul>
      {withTree.length > 0 && (
        <button type="button" className="orders-race-compare-toggle" aria-expanded={comparing} onClick={() => setComparing(!comparing)}>
          <Glyph name="chevron" size={11} className="chg-files-chev" />
          {t("race.compare")}
        </button>
      )}
      {(comparing || initiallyOpen) && <CompareTable race={race} rows={rows} />}
      {!canPick(race) && !race.picked && <p className="orders-race-note">{t("race.waitPick")}</p>}
      {race.picked && race.racers.length > 1 && <p className="orders-race-note">{t("race.keepNote")}</p>}
      {(err || note) && <p className={`orders-race-note${err ? " err" : ""}`} role={err ? "alert" : "status"}>{err || note}</p>}
      {changes && createPortal(
        <ChangesView
          key={changes.worktree.id}
          worktree={changes.worktree}
          onClose={() => setChanges(null)}
          switcher={
            <div className="chg-racers" role="group" aria-label={t("race.racers")}>
              {withTree.map((x) => (
                <button key={x.lane} type="button" className={`chg-racer${x.lane === changes.lane ? " on" : ""}`} aria-pressed={x.lane === changes.lane} onClick={() => x.lane !== changes.lane && openChanges(x)}>
                  {t("race.racer", { n: String(x.lane) })} · {x.model}
                </button>
              ))}
            </div>
          }
        />,
        block.current?.closest(".tasks.orders") ?? document.body,
      )}
    </section>
  );
}

function CompareTable({ race, rows }: { race: RaceView; rows: ReturnType<typeof compareFiles> }) {
  const { t } = useLang();
  if (!rows.length) return <p className="orders-race-note">{t("race.compareNone")}</p>;
  return (
    <div className="orders-race-compare">
      <table>
        <thead>
          <tr>
            <th scope="col">{t("race.file")}</th>
            {race.racers.map((x) => <th key={x.lane} scope="col" title={x.model}>{t("race.racer", { n: String(x.lane) })}<span className="orders-race-th-model">{x.model}</span></th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.path} className={r.all ? "all" : undefined}>
              <th scope="row" title={r.path}>{r.path}</th>
              {r.cells.map((c, i) => (
                <td key={i}>
                  {c === null ? <span className="orders-race-none" aria-label={t("race.untouched")}>—</span> : c.additions === null ? t("race.binary") : <><span className="chg-plus">+{c.additions}</span> <span className="chg-minus">−{c.deletions ?? 0}</span></>}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
