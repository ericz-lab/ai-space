import { useCallback, useEffect, useState } from "react";
import { getJson, sendJson, type CliInfo, type GatewayTiers, type MachineInventory } from "./api.ts";
import { relTime } from "./format.ts";
import CliInstall, { INSTALL, InstallRefused, useCliInstall } from "./CliInstall.tsx";
import CliSignIn, { SIGN_IN, SignInRefused, refusedWords, useCliSignIn } from "./CliSignIn.tsx";
import { useLang } from "./i18n.ts";
import { offlineLast } from "./offline-last.ts";
import { Loading } from "./States.tsx";
import type { Key } from "./messages.ts";

/**
 * Settings → Models: which agent CLIs each machine has (docs/model-machines.md#inventory), with its
 * version, whether it is signed in and which runtime uses it. A CLI found on this machine that no
 * runtime uses can be added to runtimes.yaml; a peer's row is only shown, it is changed there.
 * Model gateways have their own section (Settings → Model gateway, GatewaySettings.tsx); below the table
 * a line names the runtimes that take their tiers from one and opens it. The tier pickers
 * live here and are used there.
 */

export const TIERS = ["basic", "junior", "intermediate", "advanced"] as const;

export type T = (key: Key, vars?: Record<string, string | number>) => string;

export default function MachineClis({ onGateway }: { onGateway?: () => void }) {
  const { lang, t } = useLang();
  const [rows, setRows] = useState<MachineInventory[] | null>(null);
  const [through, setThrough] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [added, setAdded] = useState("");
  type Inventory = { machines: MachineInventory[]; gatewayRuntimes?: string[] };
  const show = (d: Inventory) => {
    setRows(offlineLast(d.machines, (m) => !m.stale && m.reachable !== false));
    setThrough(d.gatewayRuntimes ?? []);
  };
  const load = useCallback(() => {
    getJson<Inventory>("/api/model/inventory").then(show).catch((e) => setError((e as Error).message));
  }, []);
  useEffect(load, [load]);
  const signIn = useCliSignIn(load);
  const install = useCliInstall(load);
  const recheck = async () => {
    setBusy(true);
    setError("");
    try {
      show(await sendJson<Inventory>("POST", "/api/model/status/probe", {}));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const add = async (kind: string) => {
    setBusy(true);
    setError("");
    try {
      const r = await sendJson<{ runtime: string }>("POST", "/api/model/runtimes", { kind });
      setAdded(r.runtime);
      // The inventory now names it as waiting for a restart, and the button goes.
      load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const clis = [...new Set((rows ?? []).flatMap((r) => r.clis.map((c) => c.cli)))];
  const checked = (rows ?? []).flatMap((r) => r.clis.map((c) => c.checkedAt ?? "")).filter(Boolean).sort().pop();
  return (
    <div className="setcard machine-clis">
      <p className="sethead">{t("clis.title")}</p>
      <p className="setnote">{t("clis.help")}</p>
      {rows === null ? (
        <Loading small />
      ) : (
        <div className="cli-table-wrap">
          <table className="cli-table">
            <thead>
              <tr>
                <th scope="col">{t("clis.machine")}</th>
                {clis.map((c) => <th key={c} scope="col">{c}</th>)}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.machine} className={r.stale || r.reachable === false ? "off" : undefined}>
                  <th scope="row">
                    {r.machine || t("runtimes.thisMachine")}
                    <small>{machineNote(r, t)}</small>
                  </th>
                  {clis.map((name) => {
                    const c = r.clis.find((x) => x.cli === name);
                    return <td key={name}>{r.old ? <span className="cli-dim">—</span> : <CliCell c={c} local={r.via === "local"} busy={busy} onAdd={(kind) => void add(kind)} onSignIn={signIn.logins.some((l) => l.kind === c?.kind) ? undefined : (kind) => void signIn.start(kind)} onInstall={install.installs.some((l) => l.kind === c?.kind) ? undefined : (kind) => void install.start(kind)} t={t} />}</td>;
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {signIn.logins.map((l) => <CliSignIn key={l.kind} now={signIn} login={l} there="" />)}
      {signIn.failed && !signIn.logins.some((l) => l.kind === signIn.failed?.kind) && <SignInRefused failed={signIn.failed} />}
      {install.installs.map((i) => <CliInstall key={i.kind} now={install} install={i} />)}
      {install.failed && !install.installs.some((i) => i.kind === install.failed?.kind) && <InstallRefused failed={install.failed} />}
      {onGateway && rows !== null && <GatewayLink names={through} onOpen={onGateway} t={t} />}
      <div className="setbtns">
        {checked && <span className="setnote">{t("clis.checked", { time: relTime(checked, lang) })}</span>}
        <span className="setbtns-gap" />
        <button className="btn2" disabled={busy} onClick={() => void recheck()}>{busy ? t("clis.checking") : t("clis.recheck")}</button>
      </div>
      {added && <p className="setnote" role="status">{t("clis.added", { name: added })}</p>}
      {error && <p className="setnote err" role="alert">{refusedWords(error, t)}</p>}
    </div>
  );
}

/** Where the runtimes through a model gateway get their tiers: Settings → Model gateway, not here. */
export function GatewayLink({ names, onOpen, t }: { names: string[]; onOpen: () => void; t: T }) {
  return (
    <div className="gateway-link">
      <b>{t("gateway.linkTitle")}</b>
      <div className="cli-cell">
        <span>{names.length ? t("gateway.linkUsed", { names: names.join(", ") }) : t("gateway.linkNone")}</span>
        <button className="btn2" onClick={onOpen}>{t("gateway.open")}</button>
      </div>
    </div>
  );
}

/** What tier pickers pick from: a model gateway's list, its routing groups marked, and whether it answers. */
export type PickList = { models: string[]; groups: string[]; running: boolean };

/** The value a picker takes to show a text field, for an id typed by hand (no model id starts with `_`). */
const TYPE_ID = "_type";

/**
 * One picker per tier, from a model gateway's list: its routing groups first, then its models. A
 * saved value the gateway no longer lists stays, marked and warned; while it does not answer the
 * saved values are only shown. `typed` adds a choice to type a `provider/model` id by hand. Used by
 * the built-in model gateway for its own tiers (GatewaySettings.tsx).
 */
export function TierPickers({ list, start, typed, busy, onSave, t }: {
  list: PickList;
  start: GatewayTiers;
  typed?: boolean;
  busy: boolean;
  onSave: (tiers: GatewayTiers) => void;
  t: T;
}) {
  const [picked, setPicked] = useState<GatewayTiers>(start);
  const [typing, setTyping] = useState<Partial<Record<keyof GatewayTiers, boolean>>>({});
  const groups = list.models.filter((id) => list.groups.includes(id));
  const plain = list.models.filter((id) => !list.groups.includes(id));
  const changed = TIERS.some((tier) => (picked[tier] ?? "") !== (start[tier] ?? ""));
  const down = !list.running;
  return (
    <div className="gw-tiers">
      {TIERS.map((tier) => {
        const value = picked[tier] ?? "";
        const stalePin = Boolean(value) && list.running && !list.models.includes(value);
        const set = (v: string) => setPicked((p) => ({ ...p, [tier]: v.trim() }));
        return (
          <label key={tier} className="gw-tier">
            <span>{t(`modelTier.${tier}`)}</span>
            {typing[tier] ? (
              <input className="field sm" value={value} placeholder="provider/model" aria-label={t("gateway.typeId")} disabled={busy} spellCheck={false} autoCapitalize="off" onChange={(e) => set(e.target.value)} />
            ) : (
              <select className="setselect" value={value} disabled={busy || down} onChange={(e) => (e.target.value === TYPE_ID ? setTyping((x) => ({ ...x, [tier]: true })) : set(e.target.value))}>
                <option value="">{t("gateway.noTier")}</option>
                {value && !list.models.includes(value) && <option value={value}>{down ? value : t("gateway.notListed", { model: value })}</option>}
                {groups.length > 0 && (
                  <optgroup label={t("gateway.optGroups")}>
                    {groups.map((id) => <option key={id} value={id}>{t("gateway.groupOption", { model: id })}</option>)}
                  </optgroup>
                )}
                {plain.length > 0 && (
                  <optgroup label={t("gateway.optModels")}>
                    {plain.map((id) => <option key={id} value={id}>{id}</option>)}
                  </optgroup>
                )}
                {typed && <option value={TYPE_ID}>{t("gateway.typeId")}</option>}
              </select>
            )}
            {stalePin && !typing[tier] && <small className="err" role="alert">{t("gateway.staleWarn")}</small>}
          </label>
        );
      })}
      <span className="gw-tiers-save">
        <button className="btn2" disabled={busy || (!typed && down) || !changed} onClick={() => onSave(picked)}>{t("gateway.save")}</button>
      </span>
    </div>
  );
}

function machineNote(r: MachineInventory, t: T): string {
  if (r.old) return t("clis.old");
  if (r.stale) return t("clis.offline");
  if (r.reachable === false) return t("clis.unreachable");
  return r.via === "local" ? "" : r.via === "ssh" ? "ssh" : t("clis.peer");
}

export function CliCell({ c, local, busy, onAdd, onSignIn, onInstall, t }: { c?: CliInfo; local: boolean; busy: boolean; onAdd: (kind: string) => void; /** Absent while its sign-in is under way. */ onSignIn?: (kind: string) => void; onInstall?: (kind: string) => void; t: T }) {
  if (!c || c.installed === undefined) return <span className="cli-dim" title={c?.detail}>{t("clis.unknown")}</span>;
  if (!c.installed)
    return (
      <span className="cli-cell">
        <span className="cli-dim" title={c.detail}>{t("clis.missing")}</span>
        {local && onInstall && INSTALL[c.kind] && <button className="btn2" disabled={busy} onClick={() => onInstall(c.kind)}>{t("clis.install")}</button>}
      </span>
    );
  return (
    <span className="cli-cell" title={[c.path, c.detail].filter(Boolean).join("\n") || undefined}>
      <b>{c.version ?? "✓"}</b>
      <span className={`status ${c.signedIn === false ? "paused" : c.signedIn ? "ok" : ""}`}>
        <i />
        {t(c.signedIn === false ? "clis.signedOut" : c.signedIn ? "clis.signedIn" : c.checkedAt ? "clis.unsure" : "clis.unknown")}
      </span>
      {local && c.signedIn === false && onSignIn && SIGN_IN[c.kind] && <button className="btn2" disabled={busy} onClick={() => onSignIn(c.kind)}>{t("clis.signIn")}</button>}
      {c.misplaced && <small>{t("clis.misplaced", { names: c.misplaced.join(", ") })}</small>}
      {c.configured ? (
        <small>{t("clis.runtime", { names: c.runtimes.join(", ") })}</small>
      ) : c.pending?.length ? (
        <small>{t("clis.pending", { names: c.pending.join(", ") })}</small>
      ) : local ? (
        <button className="btn2" disabled={busy} onClick={() => onAdd(c.kind)}>{t("clis.add")}</button>
      ) : (
        <small>{t("clis.notConfigured")}</small>
      )}
    </span>
  );
}
