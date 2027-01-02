import { useCallback, useEffect, useRef, useState } from "react";
import { kindOf, servesOf, talksOf } from "../space/gateway/kinds.ts";
import { parseUrl } from "../space/parse-url.ts";
import { getJson, sendJson, type GatewayInfo, type GatewayKind, type GatewayModelList, type GatewayPreset, type GatewayPrice, type GatewayProviderInfo, type GatewaySite, type GatewayTest, type GatewayTiers, type GatewayWatchStatus } from "./api.ts";
import { refusedWords } from "./CliSignIn.tsx";
import Fold from "./Fold.tsx";
import { untilTime } from "./format.ts";
import { ImageLine, SpeechLines } from "./GatewayMedia.tsx";
import { useLang } from "./i18n.ts";
import { TierPickers, type T } from "./MachineClis.tsx";
import { Loading } from "./States.tsx";
import type { Lang } from "./messages.ts";
import { VendorMark } from "./VendorMark.tsx";
import { imeKey } from "./ime-keys.ts";

/**
 * Settings → Model gateway (docs/model-gateway.md#settings): the vendors whose models apps call by
 * name, apart from the AI runtimes in Models. Three parts, each a few lines that open in place
 * (Fold.tsx): the providers, with a vendor and its key as all it takes to add one; what answers
 * speech and pictures (GatewayMedia.tsx); and, once there is a provider, Advanced: fallback groups,
 * Claude Code on these models, prices. Every change is saved to gateway.yaml (and a
 * typed key to the workspace .env) and applies to the next call.
 */

type Card = "providers" | "groups" | "tiers" | "image" | "runtimes";
type Run = (what: () => Promise<unknown>, done?: string) => Promise<boolean>;

export default function GatewaySettings({ onModels }: { onModels?: () => void }) {
  const { lang, t } = useLang();
  const [g, setG] = useState<GatewayInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [adding, setAdding] = useState(false);
  // The provider added last: its line opens by itself, where its models and its test are.
  const [fresh, setFresh] = useState("");
  // The card whose action wrote the last message: it is shown there only.
  const [where, setWhere] = useState<Card>("providers");
  const providersRef = useRef<HTMLDivElement>(null);
  // "Add a provider that can do this" from the speech and picture lines.
  const addProvider = () => {
    setAdding(true);
    providersRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  const load = useCallback(() => {
    getJson<GatewayInfo & { ok: boolean }>("/api/model/gateway").then(setG).catch((e) => setError((e as Error).message));
  }, []);
  useEffect(load, [load]);
  const runIn = (card: Card): Run => (what, done) => {
    setWhere(card);
    return run(what, done);
  };
  const run: Run = async (what, done) => {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const said = (await what()) as { refusedAt?: string[] } | undefined;
      // A key one of the addresses takes is saved: which one does not is said beside that.
      const not = said?.refusedAt?.map((b) => t("gateway.keyNotAt", { base: t(b === "messages" ? "gateway.messagesBase" : "gateway.openaiBase") })) ?? [];
      if (done || not.length) setStatus([done, ...not].filter(Boolean).join(" "));
      load();
      return true;
    } catch (e) {
      setError((e as { code?: string }).code === "key-refused" ? t("gateway.keyNotSaved") : (e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  if (!g) return <div className="setcard">{error ? <p className="setnote err" role="alert">{t("common.loadFailed", { error: refusedWords(error, t) })}</p> : <Loading small />}</div>;
  const editable = !g.readOnly && !g.unavailable;
  const messages = (card: Card) => where === card && (
    <>
      {status && <p className="setnote" role="status">{status}</p>}
      {error && <p className="setnote err" role="alert">{refusedWords(error, t)}</p>}
    </>
  );
  return (
    <>
      <div className="setcard gw" ref={providersRef}>
        <p className="setnote">
          {t("gateway.lead")}<br />
          {t("gateway.notRuntimes")} {onModels && <button type="button" className="linkbtn" onClick={onModels}>{t("gateway.toModels")}</button>}
        </p>
        {g.unavailable && <p className="setnote err">{t("gateway.unavailable", { why: g.unavailable })}</p>}
        {!g.unavailable && g.problem && g.exists && !g.answers && <p className="setnote err">{t("gateway.down", { why: g.problem })}</p>}
        {g.readOnly && (
          <>
            <p className="setnote err">{t("gateway.readOnly", { why: g.readOnly })}</p>
            <pre className="gateway-example">{g.text}</pre>
          </>
        )}
        {!g.unavailable && (
          <>
            <p className="sethead">{t("gateway.providers")}</p>
            {g.providers.map((p) => <ProviderRow key={p.name} p={p} preset={g.presets.find((x) => x.name === p.preset)} presets={g.presets} fresh={fresh === p.name} editable={editable} busy={busy} run={runIn("providers")} lang={lang} t={t} />)}
            {messages("providers")}
            {editable && (adding || g.providers.length === 0 ? (
              <AddProvider presets={g.presets} taken={g.providers.map((p) => p.name)} busy={busy} run={runIn("providers")} onDone={(name) => { setFresh(name); setAdding(false); }} onCancel={g.providers.length ? () => setAdding(false) : undefined} t={t} />
            ) : (
              <button type="button" className="setrow setlink" disabled={busy} onClick={() => setAdding(true)}>
                <span>{t("gateway.add")}</span>
                <span aria-hidden="true">+</span>
              </button>
            ))}
            {!editable && g.providers.length === 0 && <p className="setnote">{t("gateway.noProviders")}</p>}
          </>
        )}
      </div>

      {!g.unavailable && (
        <div className="setcard gw">
          <p className="sethead">{t("gateway.media")}</p>
          <SpeechLines g={g} editable={editable} onAddProvider={editable ? addProvider : undefined} t={t} />
          <ImageLine g={g} editable={editable} busy={busy} onAddProvider={editable ? addProvider : undefined} onAddModel={(p, model) => void runIn("image")(() => sendJson("PUT", `/api/model/gateway/providers/${p.name}`, { models: [...p.models, model], kinds: { [model]: "image" } }), t("imageg.added", { model: `${p.name}/${model}` }))} t={t}>
            {messages("image")}
          </ImageLine>
        </div>
      )}

      {g.providers.length > 0 && (
        <div className="setcard gw">
          <p className="sethead">{t("gateway.advanced")}</p>
          <Fold title={t("gateway.groups")} value={Object.keys(g.groups).join(", ") || t("gateway.none")}>
            <p className="setnote">{t("gateway.groupsHelp")}</p>
            <GroupsEditor key={JSON.stringify(g.groups)} groups={g.groups} models={g.models.filter((m) => !g.groups[m])} tiers={g.tiers} editable={editable} busy={busy} onSave={(groups) => void runIn("groups")(() => sendJson("PUT", "/api/model/gateway/groups", { groups }), t("gateway.groupsSaved"))} t={t} />
            {messages("groups")}
          </Fold>
          <Fold title={t("gateway.runtimes")} value={g.runtimes.map((r) => (r.loaded ? r.runtime : `${r.runtime} (${t("gateway.pending")})`)).join(", ") || t("gateway.unused")}>
            <p className="setnote">{t(g.offer.claude ? "gateway.runtimeHelp" : "gateway.runtimeHelpNoClaude")}</p>
            {/* Claude Code through the gateway, once: an app needs no runtime to call the gateway's models. */}
            {g.offer.claude && !g.runtimes.some((r) => r.kind === "claude-code") && (
              <div className="setbtns">
                <button className="btn2" disabled={busy || !!g.unavailable} onClick={() => void addRuntime()}>{t("gateway.addClaude")}</button>
              </div>
            )}
            {messages("runtimes")}
            <p className="setnote">{t("gateway.tiersHelp")}</p>
            <TierPickers
              key={JSON.stringify(g.tiers)}
              list={{ models: g.textModels, groups: Object.keys(g.groups).filter((n) => g.textModels.includes(n)), running: g.answers }}
              start={g.tiers}
              typed={editable}
              busy={busy || !editable}
              // The four text tiers only: there is no picture tier (an old one stays in the file, ignored).
              onSave={(tiers: GatewayTiers) => void runIn("tiers")(() => sendJson("PUT", "/api/model/gateway/tiers", { tiers: { basic: tiers.basic, junior: tiers.junior, intermediate: tiers.intermediate, advanced: tiers.advanced } }), t("gateway.saved"))}
              t={t}
            />
            {messages("tiers")}
          </Fold>
          {g.pricing?.modelWatch && (
            <Fold title={t("gateway.prices")} value={ratesMissing(g) ? t("gateway.rateNeeded") : g.pricing.modelWatch.syncedAt?.slice(0, 10) ?? ""} warn={ratesMissing(g)}>
              <WatchNote w={g.pricing.modelWatch} t={t} />
            </Fold>
          )}
          <p className="setnote gw-file"><small>{t("gateway.file", { file: g.file })}</small></p>
        </div>
      )}
    </>
  );

  async function addRuntime() {
    let msg = "";
    await runIn("runtimes")(async () => {
      const r = await sendJson<{ runtime: string; applied: boolean }>("POST", "/api/model/gateway/runtimes", { kind: "claude-code" });
      msg = t(r.applied ? "gateway.runtimeAdded" : "gateway.runtimeRestart", { name: r.runtime });
    });
    if (msg) setStatus(msg);
  }
}

/** Presets whose vendor has a name in both dictionaries (`gateway.vendorName.<preset>`); any other shows the server's label. */
const VENDOR_NAMES = new Set(["zhipu", "zai", "kimi", "dashscope", "ark", "ark-coding", "ark-plan", "gemini"]);
export const vendorName = (preset: string | undefined, label: string, t: T) => (preset && VENDOR_NAMES.has(preset) ? t(`gateway.vendorName.${preset}` as "gateway.vendorName.ark") : label);

/** A provider here is priced in CNY and no rate is set: its calls go uncosted. Rows nobody uses are no trouble. */
const ratesMissing = (g: GatewayInfo) => g.providers.some((p) => Object.values(p.prices ?? {}).some((v) => v?.needsRate));

/** One provider: a line with its models or its trouble; opened, its key, models and what can be done to it. */
export function ProviderRow({ p, preset, presets = [], fresh, start, editable, busy, run, lang, t }: { p: GatewayProviderInfo; preset?: GatewayPreset; presets?: GatewayPreset[]; /** Added just now. */ fresh?: boolean; start?: boolean; editable: boolean; busy: boolean; run: Run; lang: Lang; t: T }) {
  // One added without models goes straight to choosing them.
  const [open, setOpen] = useState<"" | "edit" | "key" | "remove">(fresh && editable && !p.models.length ? "edit" : "");
  const [tests, setTests] = useState<GatewayTest[] | null>(null);
  const [testing, setTesting] = useState(false);
  const test = async () => {
    setTesting(true);
    try {
      setTests((await sendJson<{ results: GatewayTest[] }>("POST", `/api/model/gateway/providers/${p.name}/test`, {})).results);
    } catch (e) {
      setTests([{ base: "messages", ok: false, ms: 0, error: (e as Error).message }]);
    } finally {
      setTesting(false);
    }
  };
  const trouble = p.disabled ? t("gateway.turnedOff") : p.off ? t("gateway.off", { why: p.off }) : p.refused ? refusedText(p, t) : p.resting ? t("gateway.resting", { time: untilTime(p.resting.until, lang), kind: restKind(p.resting.kind, t) }) : "";
  const title = vendorName(p.preset, p.label || p.name, t);
  const talks = talksOf(p);
  const mute = !talks;
  const count = t("gateway.modelCount", { n: p.models.length });
  return (
    // The name apps write, where the title does not already say it.
    <Fold icon={<VendorMark preset={p.preset} />} title={title} note={title.toLowerCase() === p.name.toLowerCase() ? undefined : p.name} value={trouble || (mute ? t("gateway.countNoChat", { count }) : count)} warn={Boolean(trouble) && !p.disabled} start={start || fresh}>
      <div className="gw-prov">
        <small>{keyText(p, t)}</small>
        <small>{p.models.length ? t("gateway.models", { list: p.models.slice(0, 6).map((m) => (p.kinds?.[m] && p.kinds[m] !== "text" ? `${m} (${kindLabel(p.kinds[m]!, t)})` : m)).join(", ") + (p.models.length > 6 ? ", …" : "") }) : t("gateway.noModels")}</small>
        {talks !== "any" && open !== "edit" && <NoChat talks={talks} serves={p.serves} known={editable ? knownMessages(p.openai, presets) : undefined} onUse={(base) => void run(() => sendJson("PUT", `/api/model/gateway/providers/${p.name}`, { messages: base }), t("gateway.edited", { name: p.name }))} busy={busy} t={t} />}
        {/* The vendor's base for speech or pictures that the preset leaves out: one click here, not only inside Edit. */}
        {editable && open !== "edit" && preset?.openaiOffer && !preset.openai && !p.openai && (
          <OpenaiOffer name={preset.name} offer={preset.openaiOffer} site={siteOf(preset.sites, p.messages)} current="" onUse={(base) => void run(() => sendJson("PUT", `/api/model/gateway/providers/${p.name}`, { openai: base }), t("gateway.offerUsed", { name: p.name, base }))} busy={busy} t={t} />
        )}
        <div className="gw-actions">
          <button className="btn2" disabled={busy || testing} title={p.messages ? t("gateway.testCost") : undefined} onClick={() => void test()}>{testing ? t("gateway.testing") : t("gateway.test")}</button>
          {editable && <button className="btn2" disabled={busy} onClick={() => setOpen(open === "edit" ? "" : "edit")}>{t("gateway.edit")}</button>}
          {editable && <button className="btn2" disabled={busy || p.key.state === "environment"} onClick={() => setOpen(open === "key" ? "" : "key")}>{t("gateway.replaceKey")}</button>}
          {editable && <button className="btn2" disabled={busy} onClick={() => void run(() => sendJson("PUT", `/api/model/gateway/providers/${p.name}`, { disabled: !p.disabled }), t(p.disabled ? "gateway.turnedOnDone" : "gateway.turnedOffDone", { name: p.name }))}>{p.disabled ? t("gateway.turnOn") : t("gateway.turnOff")}</button>}
          {editable && <button className="btn2" disabled={busy} onClick={() => setOpen(open === "remove" ? "" : "remove")}>{t("gateway.remove")}</button>}
        </div>
        {tests && (
          <ul className="gw-tests">
            {tests.map((r) => (
              <li key={r.base} className={r.ok ? "ok" : "err"}>
                <b>{r.base}</b> {r.ok ? t("gateway.testOk", { ms: r.ms, detail: r.detail ?? "" }) : t("gateway.testFail", { ms: r.ms, error: r.error ?? "" })}
              </li>
            ))}
          </ul>
        )}
        {open === "edit" && <ProviderEditor p={p} preset={preset} presets={presets} busy={busy} run={run} onDone={() => setOpen("")} t={t} />}
        {open === "key" && <KeyForm busy={busy} onSave={(key) => void run(() => sendJson("PUT", `/api/model/gateway/providers/${p.name}/key`, { key }), t("gateway.keyReplaced", { name: p.name })).then((ok) => ok && setOpen(""))} t={t} />}
        {open === "remove" && <RemoveForm p={p} busy={busy} onRemove={(key) => void run(() => sendJson("DELETE", `/api/model/gateway/providers/${p.name}?key=${key}`), t("gateway.removed", { name: p.name }))} onCancel={() => setOpen("")} t={t} />}
        <details className="gw-facts">
          <summary>{t("gateway.facts")}</summary>
          <small>{[p.messages && `messages ${p.messages}`, p.openai && `openai ${p.openai}`].filter(Boolean).join(" · ")}</small>
          {p.serves && <Serves serves={talks ? { ...p.serves, text: true } : p.serves} t={t} />}
          {p.prices && p.models.length > 0 && <PriceList p={p} t={t} />}
        </details>
      </div>
    </Fold>
  );
}

/** The kinds a click cycles through; `realtime` (Live Desk) is set in gateway.yaml by hand for now (docs/model-gateway.md#realtime). */
const KIND_ORDER: Exclude<GatewayKind, "realtime">[] = ["text", "asr", "tts", "image"];
export const kindLabel = (k: GatewayKind, t: T) => t(`gateway.kind.${k}`);

/** What a provider can serve through the gateway: each kind, or why not (on hover and for screen readers). */
export function Serves({ serves, t }: { serves: Serves; t: T }) {
  return (
    <small className="gw-serves">
      <span className="cli-dim">{t("gateway.serves")}</span>
      {KIND_ORDER.map((k) => (
        <span key={k} className={`gw-chip ${serves[k] === true ? "on" : "no"}`} title={serves[k] === true ? undefined : String(serves[k])}>
          {serves[k] === true ? "✓" : "✕"} {kindLabel(k, t)}
          {serves[k] !== true && <span className="sr-only">: {String(serves[k])}</span>}
        </span>
      ))}
    </small>
  );
}

const usd = (n: number) => `$${n < 0.01 && n > 0 ? n.toPrecision(2) : Number(n.toFixed(4))}`;
const cny = (n: number) => `¥${n < 0.01 && n > 0 ? n.toPrecision(2) : Number(n.toFixed(4))}`;
/** A stored time as the page shows it: minutes, UTC. */
const utc = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

/** Each model's price (input / output, USD per million tokens), its source on hover; unpriced ones said so. */
export function PriceList({ p, t }: { p: GatewayProviderInfo; t: T }) {
  const rows = Object.entries(p.prices ?? Object.fromEntries(p.models.map((m) => [m, null])));
  const unpriced = rows.filter(([, v]) => !v).map(([m]) => m);
  const figures = (v: Omit<GatewayPrice, "source">, money: (n: number) => string) => [
    v.input !== undefined && v.output !== undefined && `${money(v.input)} / ${money(v.output)}`,
    v.perImage !== undefined && t("gateway.perImage", { usd: money(v.perImage) }),
    v.perMinute !== undefined && t("gateway.perMinute", { usd: money(v.perMinute) }),
    v.perMillionChars !== undefined && t("gateway.perMillionChars", { usd: money(v.perMillionChars) }),
  ].filter(Boolean).join(", ");
  const money = (v: GatewayPrice) => (v.needsRate && v.currency === "CNY" ? cny : usd);
  const hover = (v: GatewayPrice) => [
    v.cacheRead !== undefined && t("gateway.priceCache", { read: money(v)(v.cacheRead), write: money(v)(v.cacheWrite ?? v.input ?? 0) }),
    v.tiers?.length && t("gateway.priceTiers"),
    t("gateway.priceSource", { source: v.source }),
    v.checkedAt && t("gateway.priceChecked", { at: utc(v.checkedAt) }),
    v.printed && !v.needsRate && t("gateway.pricePrinted", { printed: figures(v.printed, cny) }),
  ].filter(Boolean).join(" · ");
  return (
    <small className="gw-prices">
      {rows.filter(([, v]) => v).map(([m, v]) => (
        <span key={m} className={v!.needsRate ? "gw-unpriced" : undefined} title={hover(v!)}>
          {m} {v!.needsRate ? t("gateway.priceNeedsRate", { printed: figures(v!, cny) }) : figures(v!, usd)}
        </span>
      ))}
      {unpriced.length > 0 && <span className="gw-unpriced">{t("gateway.unpriced", { list: unpriced.join(", ") })}</span>}
      <span className="cli-dim">{t("gateway.priceUnit")}</span>
    </small>
  );
}

/** Where Model Watch's prices came from, the CNY rate and where it was set, and the rows not used. */
export function WatchNote({ w, t }: { w: GatewayWatchStatus; t: T }) {
  const skipped = [...new Set(w.sources.flatMap((s) => Object.keys(s.skipped)))];
  return (
    <p className="setnote gw-watch">
      <small>
        {w.syncedAt
          ? t("gateway.watchFrom", { at: utc(w.syncedAt), pages: w.sources.map((s) => `${s.label ?? s.name} (${s.currency}${s.checkedAt ? `, ${t("gateway.priceChecked", { at: utc(s.checkedAt) })}` : ""})`).join("; ") })
          : t("gateway.watchNone")}
        {w.rate && <> {t("gateway.rateSet", { rate: String(w.rate.usdPerCny), from: w.rate.from })}</>}
        {w.rateError && <> <span className="gw-unpriced">{w.rateError}</span></>}
        {w.needsRate && <> <span className="gw-unpriced">{t("gateway.rateMissing", { variable: "SPACE_GATEWAY_USD_PER_CNY" })}</span></>}
        {skipped.length > 0 && <> {t("gateway.watchSkipped", { units: skipped.join(", ") })}</>}
      </small>
    </p>
  );
}

function keyText(p: GatewayProviderInfo, t: T): string {
  if (p.key.state === "environment") return t("gateway.keyEnv", { variable: p.key.variable ?? "", last4: p.key.last4 ? `…${p.key.last4}` : "" });
  if (p.key.state === "workspace") return t("gateway.keySet", { last4: p.key.last4 ? `…${p.key.last4}` : "" });
  return p.key.variable ? t("gateway.keyMissing", { variable: p.key.variable }) : t("gateway.keyNone");
}

/** Which of a provider's addresses refuses the key, where it is not all it has. */
function refusedText(p: GatewayProviderInfo, t: T): string {
  const at = p.refusedAt?.length === 1 && p.messages && p.openai ? p.refusedAt[0] : undefined;
  return at ? t("gateway.refusedAt", { base: t(at === "messages" ? "gateway.messagesBase" : "gateway.openaiBase") }) : t("gateway.refused");
}

export function restKind(kind: string, t: T): string {
  return ["credit", "quota", "rate", "transport"].includes(kind) ? t(`gateway.rest.${kind as "credit" | "quota" | "rate" | "transport"}`) : kind;
}

/** A key field: written, never read back. */
function KeyForm({ busy, onSave, t }: { busy: boolean; onSave: (key: string) => void; t: T }) {
  const [key, setKey] = useState("");
  return (
    <div className="gw-form">
      <label className="gw-field">
        <span>{t("gateway.newKey")}</span>
        <input className="field sm" type="password" autoComplete="off" spellCheck={false} value={key} onChange={(e) => setKey(e.target.value)} disabled={busy} onKeyDown={(e) => { if (e.key === "Enter" && !imeKey(e) && !busy && key.trim()) { e.preventDefault(); onSave(key.trim()); } }} />
      </label>
      <div className="setbtns"><span className="setbtns-gap" /><button className="btn2" disabled={busy || !key.trim()} onClick={() => onSave(key.trim())}>{t("gateway.save")}</button></div>
    </div>
  );
}

/** Removing a provider: what names it goes too, and whether its stored key does. */
export function RemoveForm({ p, busy, onRemove, onCancel, t }: { p: GatewayProviderInfo; busy: boolean; onRemove: (key: "delete" | "keep") => void; onCancel: () => void; t: T }) {
  const canDelete = p.key.state === "workspace";
  const [del, setDel] = useState(canDelete && p.key.page);
  const used = p.usedBy;
  return (
    <div className="gw-form">
      {(used.groups.length > 0 || used.tiers.length > 0) && <p className="setnote err" role="alert">{t("gateway.removeUsed", { groups: used.groups.join(", ") || "—", tiers: used.tiers.join(", ") || "—" })}</p>}
      {canDelete ? (
        <label className="gw-check"><input type="checkbox" checked={del} onChange={(e) => setDel(e.target.checked)} disabled={busy} /> {t("gateway.removeKey", { variable: p.key.variable ?? "" })}</label>
      ) : p.key.state === "environment" ? (
        <p className="setnote">{t("gateway.removeKeyEnv", { variable: p.key.variable ?? "" })}</p>
      ) : null}
      <div className="setbtns">
        <span className="setbtns-gap" />
        <button className="btn2" disabled={busy} onClick={onCancel}>{t("common.cancel")}</button>
        <button className="btn2 danger" disabled={busy} onClick={() => onRemove(del ? "delete" : "keep")}>{t("gateway.removeConfirm", { name: p.name })}</button>
      </div>
    </div>
  );
}

/**
 * Which models a provider exposes: the vendor's list (or its documented ids where it has none),
 * each ticked or not, plus ids typed by hand. Refresh asks the vendor again.
 */
export function ModelChooser({ selected, onChange, fetchList, asks, kinds, onKinds, busy, t }: { selected: string[]; onChange: (m: string[]) => void; fetchList: () => Promise<GatewayModelList>; /** Reads the list by itself when it opens: nothing is chosen yet. */ asks?: boolean; kinds?: Record<string, GatewayKind>; onKinds?: (k: Record<string, GatewayKind>) => void; busy: boolean; t: T }) {
  const [list, setList] = useState<GatewayModelList | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [typed, setTyped] = useState("");
  const refresh = async () => {
    setLoading(true);
    setError("");
    try {
      const l = await fetchList();
      setList(l);
      // What the vendor's list (or its documented rule) says a model is for, unless the owner already set it.
      if (onKinds && l.kinds) onKinds({ ...l.kinds, ...kinds });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    if (asks) void refresh();
  }, []);
  const all = [...new Set([...(list?.models ?? []), ...selected])];
  const toggle = (m: string) => onChange(selected.includes(m) ? selected.filter((x) => x !== m) : [...selected, m]);
  const addTyped = () => {
    const ids = typed.split(/[\s,]+/).map((x) => x.trim()).filter((x) => /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/.test(x));
    if (ids.length) onChange([...new Set([...selected, ...ids])]);
    setTyped("");
  };
  return (
    <div className="gw-models">
      <div className="gw-models-head">
        <span>{t("gateway.modelsPick")}</span>
        <button className="btn2" disabled={busy || loading} onClick={() => void refresh()}>{loading ? t("gateway.loading") : list ? t("gateway.refresh") : t("gateway.loadModels")}</button>
      </div>
      {list?.source === "vendor" && <small className="cli-dim">{t("gateway.fromVendor", { n: list.models.length })}</small>}
      {list?.source === "defaults" && <small className={list.error ? "err" : "cli-dim"}>{list.error ? t("gateway.listFailed", { error: list.error }) : t("gateway.noList")}</small>}
      {error && <small className="err">{refusedWords(error, t)}</small>}
      {all.length > 0 && (
        <div className="gw-model-list">
          {all.map((m) => (
            <span key={m} className="gw-model">
              <label className="gw-check"><input type="checkbox" checked={selected.includes(m)} onChange={() => toggle(m)} disabled={busy} /> {m}</label>
              {onKinds && selected.includes(m) && <KindButton kind={kinds?.[m] ?? "text"} onChange={(k) => onKinds({ ...kinds, [m]: k })} model={m} busy={busy} t={t} />}
            </span>
          ))}
        </div>
      )}
      <div className="gw-typed">
        <input className="field sm" placeholder={t("gateway.typeModels")} aria-label={t("gateway.typeModels")} value={typed} spellCheck={false} autoCapitalize="off" onChange={(e) => setTyped(e.target.value)} onKeyDown={(e) => e.key === "Enter" && !imeKey(e) && addTyped()} disabled={busy} />
        <button className="btn2" disabled={busy || !typed.trim()} onClick={addTyped}>{t("gateway.addModel")}</button>
      </div>
    </div>
  );
}

/** A model's kind; one click moves it to the next (text → speech to text → text to speech → pictures). */
function KindButton({ kind, onChange, model, busy, t }: { kind: GatewayKind; onChange: (k: GatewayKind) => void; model: string; busy: boolean; t: T }) {
  // A realtime model's next is text, the start of the cycle.
  const next = KIND_ORDER[((kind === "realtime" ? -1 : KIND_ORDER.indexOf(kind)) + 1) % KIND_ORDER.length]!;
  return (
    <button type="button" className={`gw-chip kind-${kind}`} disabled={busy} title={t("gateway.kindNext", { next: kindLabel(next, t) })} aria-label={t("gateway.kindAria", { model, kind: kindLabel(kind, t), next: kindLabel(next, t) })} onClick={() => onChange(next)}>
      {kindLabel(kind, t)}
    </button>
  );
}

/** Kinds to send: those of the chosen models only. */
const kindsOf = (models: string[], kinds: Record<string, GatewayKind>) => Object.fromEntries(models.filter((m) => kinds[m]).map((m) => [m, kinds[m]!]));

const fetchModels = (body: Record<string, unknown>) => sendJson<GatewayModelList & { ok: boolean }>("POST", "/api/model/gateway/models", body);

/** The site a base belongs to, when it is one of the vendor's two. */
function siteOf(sites: GatewayPreset["sites"], messages: string | undefined): GatewaySite | undefined {
  if (!sites || !messages) return undefined;
  const m = messages.replace(/\/+$/, "");
  return (Object.keys(sites) as GatewaySite[]).find((k) => sites[k].messages === m);
}

type Serves = GatewayProviderInfo["serves"];

/**
 * The Messages base of the vendor an OpenAI-style address belongs to, where the presets know one: the address
 * most vendors show first cannot hold a conversation, the other one on the same host can. None when the
 * host's bases differ by how the account pays (Volcengine Ark).
 */
export function knownMessages(openai: string | undefined, presets: GatewayPreset[]): string | undefined {
  const host = hostOf(openai);
  if (!host) return undefined;
  const bases = presets.flatMap((p) => [p.messages, ...Object.values(p.sites ?? {}).map((s) => s.messages)]);
  const found = [...new Set(bases.filter((b) => b && hostOf(b) === host))];
  return found.length === 1 ? found[0] : undefined;
}

function hostOf(url: string | undefined): string | undefined {
  return url ? parseUrl(url.trim())?.host : undefined;
}

/** A provider without a Messages base cannot hold a conversation (docs/model-gateway.md#passthrough-and-what-that-means): what it is for, and the base it lacks when that is known. */
function NoChat({ talks, serves, known, onUse, busy, t }: { talks: ReturnType<typeof talksOf>; serves: Serves; known?: string; onUse: (base: string) => void; busy: boolean; t: T }) {
  return (
    <div className="gw-offer">
      <span>{talks ? t("gateway.spaceOnly") : noChatText(serves, t)}</span>
      {known && <div><button type="button" className="btn2" disabled={busy} onClick={() => onUse(known)}>{t("gateway.offerUse", { base: known })}</button></div>}
    </div>
  );
}

function noChatText(serves: Serves, t: T): string {
  const what = (["asr", "tts", "image"] as const).filter((k) => serves[k] === true);
  // None of the three: a realtime socket is all it has (Gemini's Live API).
  return t("gateway.noChat", { what: (what.length ? what : (["realtime"] as const)).map((k) => kindLabel(k, t)).join(t("gateway.listSep")) });
}

/** What is said of a provider just added: in use only once it can answer (`chats`: a model of it is for conversations). */
export function addedText(name: string, talks: boolean, chats: boolean, t: T): string {
  // Its line opens above this with what it is for and what it lacks.
  return t(!talks ? "gateway.addedNoChat" : chats ? "gateway.added" : "gateway.addedNoModel", { name });
}

/** International / China: one account works on one site only, so the key decides which. */
function SiteSwitch({ sites, current, onPick, busy, t }: { sites: NonNullable<GatewayPreset["sites"]>; current: GatewaySite | undefined; onPick: (site: GatewaySite) => void; busy: boolean; t: T }) {
  return (
    <div className="gw-field">
      <span>{t("gateway.site")}</span>
      <div className="gw-sites">
        {(["intl", "cn"] as const).map((k) => (
          <button key={k} type="button" className={`btn2${current === k ? " primary" : ""}`} aria-pressed={current === k} disabled={busy} title={sites[k].messages} onClick={() => onPick(k)}>
            {t(k === "intl" ? "gateway.siteIntl" : "gateway.siteCn")}
          </button>
        ))}
        <small className="cli-dim">{t("gateway.siteNote")}</small>
      </div>
    </div>
  );
}

/** Add a provider: pick the vendor, then its key. */
export function AddProvider({ presets, taken, busy, run, onDone, onCancel, start, t }: { presets: GatewayPreset[]; taken: string[]; busy: boolean; run: Run; onDone: (name: string) => void; /** Absent when there is nothing to go back to. */ onCancel?: () => void; /** A vendor picked at first; "" is an address of one's own. */ start?: string; t: T }) {
  const [vendor, setVendor] = useState<string | null>(start ?? null);
  if (vendor !== null) return <ProviderForm key={vendor} preset={presets.find((x) => x.name === vendor)} presets={presets} taken={taken} busy={busy} run={run} onDone={onDone} onCancel={() => setVendor(null)} t={t} />;
  return (
    <div className="gw-vendors">
      <p className="setnote">{t("gateway.pickVendor")}</p>
      <div className="gw-vendor-list">
        {presets.map((x) => <button key={x.name} type="button" className="btn2" disabled={busy} onClick={() => setVendor(x.name)}><VendorMark preset={x.name} />{vendorName(x.name, x.label, t)}</button>)}
        <button type="button" className="btn2" disabled={busy} onClick={() => setVendor("")}><VendorMark />{t("gateway.custom")}</button>
        {onCancel && <button type="button" className="linkbtn" onClick={onCancel}>{t("common.cancel")}</button>}
      </div>
    </div>
  );
}

/** The picked vendor's form: a key, and its site where it has two. The rest has an answer already and is under More options; an address of one's own has none, so it shows all. */
function ProviderForm({ preset: p, presets, taken, busy, run, onDone, onCancel, t }: { preset?: GatewayPreset; presets: GatewayPreset[]; taken: string[]; busy: boolean; run: Run; onDone: (name: string) => void; onCancel: () => void; t: T }) {
  const freeName = (base: string) => {
    let n = base;
    for (let i = 2; taken.includes(n); i++) n = `${base}-${i}`;
    return n;
  };
  const [name, setName] = useState(p ? freeName(p.name) : "");
  const [key, setKey] = useState("");
  const [messages, setMessages] = useState("");
  const [openai, setOpenai] = useState("");
  const [auth, setAuth] = useState<"bearer" | "x-api-key">("bearer");
  const [models, setModels] = useState<string[]>(p?.defaults ?? []);
  const [kinds, setKinds] = useState<Record<string, GatewayKind>>({});
  const custom = !p;
  const body = () => ({ ...(p ? { preset: p.name } : { auth }), ...(messages.trim() ? { messages: messages.trim() } : {}), ...(openai.trim() ? { openai: openai.trim() } : {}), ...(key.trim() ? { key: key.trim() } : {}) });
  const ready = /^[a-z][a-z0-9-]{0,31}$/.test(name) && !taken.includes(name) && (custom ? Boolean(messages.trim() || openai.trim()) : Boolean(key.trim()));
  const bothBases = { preset: p?.name, messages: messages.trim() || p?.messages, openai: openai.trim() || p?.openai };
  const serves = servesOf(bothBases);
  const talks = talksOf(bothBases);
  // An address of one's own says nothing until there is one.
  const short = talks !== "any" && (!custom || Boolean(openai.trim()));
  const chats = models.some((m) => kindOf({ kinds, preset: p?.name }, m) === "text");
  const add = () => void run(() => sendJson("POST", "/api/model/gateway/providers", { name, models, kinds: kindsOf(models, kinds), ...body() }), addedText(name, Boolean(talks), chats, t)).then((ok) => ok && onDone(name));
  const nameField = (
    <label className="gw-field">
      <span>{t("gateway.name")}</span>
      <input className="field sm" value={name} spellCheck={false} autoCapitalize="off" onChange={(e) => setName(e.target.value.toLowerCase())} disabled={busy} />
    </label>
  );
  const bases = (
    <>
      <label className="gw-field">
        <span>{t("gateway.messagesBase")}</span>
        <input className="field sm" value={messages} spellCheck={false} placeholder={p?.messages ?? "https://…/anthropic"} onChange={(e) => setMessages(e.target.value)} disabled={busy} />
      </label>
      <label className="gw-field">
        <span>{t("gateway.openaiBase")}</span>
        <input className="field sm" value={openai} spellCheck={false} placeholder={p?.openai ?? "https://…/v1"} onChange={(e) => setOpenai(e.target.value)} disabled={busy} />
      </label>
    </>
  );
  const chooser = <ModelChooser selected={models} onChange={setModels} fetchList={() => fetchModels(body())} kinds={kinds} onKinds={setKinds} busy={busy} t={t} />;
  return (
    <div className="gw-form gw-add">
      <div><VendorMark preset={p?.name} /><b>{p ? vendorName(p.name, p.label, t) : t("gateway.custom")}</b></div>
      {custom && nameField}
      {custom && bases}
      {short && <NoChat talks={talks} serves={serves} known={knownMessages(openai, presets)} onUse={setMessages} busy={busy} t={t} />}
      <label className="gw-field">
        <span>{t("gateway.key")}</span>
        <input className="field sm" type="password" autoFocus={!custom} autoComplete="off" spellCheck={false} placeholder={custom ? t("gateway.keyOptional") : ""} value={key} onChange={(e) => setKey(e.target.value)} disabled={busy} onKeyDown={(e) => { if (e.key === "Enter" && !imeKey(e) && !busy && ready) { e.preventDefault(); add(); } }} />
      </label>
      {custom && (
        <label className="gw-field">
          <span>{t("gateway.auth")}</span>
          <select className="setselect" value={auth} onChange={(e) => setAuth(e.target.value as "bearer" | "x-api-key")} disabled={busy}>
            <option value="bearer">Authorization: Bearer</option>
            <option value="x-api-key">x-api-key</option>
          </select>
        </label>
      )}
      {p?.sites && (
        <SiteSwitch
          sites={p.sites}
          current={siteOf(p.sites, messages.trim() || p.messages)}
          // The preset's own site needs no override; the other one is written as the base.
          onPick={(k) => { const b = p.sites![k].messages ?? ""; setMessages(b === p.messages ? "" : b); }}
          busy={busy}
          t={t}
        />
      )}
      {custom ? chooser : (
        <details className="gw-facts">
          <summary>{t("gateway.more")}</summary>
          {nameField}
          {bases}
          {chooser}
          {p.openaiOffer && !p.openai && <OpenaiOffer name={p.name} offer={p.openaiOffer} site={siteOf(p.sites, messages.trim() || p.messages)} current={openai} onUse={setOpenai} busy={busy} t={t} />}
        </details>
      )}
      <p className="setnote">{t("gateway.keyWhere")}</p>
      <div className="setbtns">
        <span className="setbtns-gap" />
        <button className="btn2" disabled={busy} onClick={onCancel}>{t("common.cancel")}</button>
        <button className="btn2 primary" disabled={busy || !ready} onClick={add}>{t("gateway.addConfirm")}</button>
      </div>
    </div>
  );
}

/** Edit a provider: its models, and its bases. */
function ProviderEditor({ p, preset, presets, busy, run, onDone, t }: { p: GatewayProviderInfo; preset?: GatewayPreset; presets: GatewayPreset[]; busy: boolean; run: Run; onDone: () => void; t: T }) {
  const sites = preset?.sites;
  const [models, setModels] = useState(p.models);
  const [kinds, setKinds] = useState<Record<string, GatewayKind>>(p.kinds ?? {});
  const [messages, setMessages] = useState(p.messages ?? "");
  const [openai, setOpenai] = useState(p.openai ?? "");
  // An emptied base is the preset's again.
  const nowBases = { preset: p.preset, messages: messages.trim() || preset?.messages, openai: openai.trim() || preset?.openai };
  const serves = servesOf(nowBases);
  const talks = talksOf(nowBases);
  const save = () => {
    const body: Record<string, unknown> = { models, kinds: kindsOf(models, kinds) };
    if (messages.trim() !== (p.messages ?? "")) body.messages = messages.trim();
    if (openai.trim() !== (p.openai ?? "")) body.openai = openai.trim();
    void run(() => sendJson("PUT", `/api/model/gateway/providers/${p.name}`, body), t("gateway.edited", { name: p.name })).then((ok) => ok && onDone());
  };
  return (
    <div className="gw-form">
      <ModelChooser selected={models} onChange={setModels} fetchList={() => fetchModels({ provider: p.name })} asks={!p.models.length} kinds={kinds} onKinds={setKinds} busy={busy} t={t} />
      <small className="cli-dim">{t("gateway.kindHelp")}</small>
      {sites && <SiteSwitch sites={sites} current={siteOf(sites, messages.trim())} onPick={(k) => setMessages(sites[k].messages ?? "")} busy={busy} t={t} />}
      <label className="gw-field">
        <span>{t("gateway.messagesBase")}</span>
        <input className="field sm" value={messages} spellCheck={false} onChange={(e) => setMessages(e.target.value)} disabled={busy} />
      </label>
      <label className="gw-field">
        <span>{t("gateway.openaiBase")}</span>
        <input className="field sm" value={openai} spellCheck={false} onChange={(e) => setOpenai(e.target.value)} disabled={busy} />
      </label>
      {talks !== "any" && Boolean(preset || openai.trim()) && <NoChat talks={talks} serves={serves} known={knownMessages(openai, presets)} onUse={setMessages} busy={busy} t={t} />}
      {preset?.openaiOffer && !preset.openai && !p.openai && <OpenaiOffer name={preset.name} offer={preset.openaiOffer} site={siteOf(sites, messages.trim() || preset.messages)} current={openai} onUse={setOpenai} busy={busy} t={t} />}
      {p.preset && <small className="cli-dim">{t("gateway.baseClear")}</small>}
      <div className="setbtns">
        <span className="setbtns-gap" />
        <button className="btn2" disabled={busy} onClick={onDone}>{t("common.cancel")}</button>
        <button className="btn2 primary" disabled={busy} onClick={save}>{t("gateway.save")}</button>
      </div>
    </div>
  );
}

/** Presets whose offer has a note in both dictionaries (`gateway.offerNote.<preset>`); any other shows the note as sent. */
const OFFER_NOTES = new Set(["zhipu", "zai", "minimax", "ark", "ark-plan"]);

/**
 * A vendor's OpenAI-style base for speech or pictures that its preset leaves out: offered, never
 * added by itself, since its docs do not say the same key works there (docs/model-gateway.md#presets).
 */
function OpenaiOffer({ name, offer, site, current, onUse, busy, t }: { name: string; offer: NonNullable<GatewayPreset["openaiOffer"]>; site?: GatewaySite; current: string; onUse: (base: string) => void; busy: boolean; t: T }) {
  const base = (site && offer[site]) || offer.cn || offer.intl;
  if (!base || current.trim() === base) return null;
  const elsewhere = site && !offer[site];
  return (
    <div className="gw-offer">
      <small>{t("gateway.offer", { what: OFFER_NOTES.has(name) ? t(`gateway.offerNote.${name}` as "gateway.offerNote.ark") : offer.note })}</small>
      <small className="cli-dim">{t("gateway.offerKey")} <a href={offer.source} target="_blank" rel="noreferrer">{t("gateway.offerSource")}</a></small>
      {elsewhere && <small className="err">{t("gateway.offerOtherSite")}</small>}
      <div><button type="button" className="btn2" disabled={busy} onClick={() => onUse(base)}>{t("gateway.offerUse", { base })}</button></div>
    </div>
  );
}

/** Groups: a name and its members in order (tried in that order), reordered with ↑ ↓. */
export function GroupsEditor({ groups, models, tiers, editable, busy, onSave, t }: { groups: Record<string, string[]>; models: string[]; tiers: GatewayTiers; editable: boolean; busy: boolean; onSave: (g: Record<string, string[]>) => void; t: T }) {
  const [draft, setDraft] = useState<Record<string, string[]>>(groups);
  const [newName, setNewName] = useState("");
  const changed = JSON.stringify(draft) !== JSON.stringify(groups);
  const set = (name: string, members: string[]) => setDraft((d) => ({ ...d, [name]: members }));
  const move = (name: string, i: number, by: number) => {
    const m = [...draft[name]!];
    const [x] = m.splice(i, 1);
    m.splice(i + by, 0, x!);
    set(name, m);
  };
  const drop = (name: string) => setDraft((d) => Object.fromEntries(Object.entries(d).filter(([k]) => k !== name)));
  const empty = Object.entries(draft).some(([, m]) => !m.length);
  const inUse = (name: string) => Object.values(tiers).includes(name);
  return (
    <div className="gw-pad">
      {Object.keys(draft).length === 0 && <p className="setnote">{t("gateway.noGroups")}</p>}
      {Object.entries(draft).map(([name, members]) => (
        <div key={name} className="gw-group">
          <div className="gw-prov-head">
            <b>{name}</b>
            {editable && <button className="btn2 danger" disabled={busy || inUse(name)} title={inUse(name) ? t("gateway.groupInUse") : undefined} onClick={() => drop(name)}>{t("gateway.remove")}</button>}
          </div>
          <ol>
            {members.map((m, i) => (
              <li key={m}>
                <span>{m}</span>
                {editable && (
                  <span className="gw-order">
                    <button className="btn2" aria-label={t("gateway.up1")} disabled={busy || i === 0} onClick={() => move(name, i, -1)}>↑</button>
                    <button className="btn2" aria-label={t("gateway.down1")} disabled={busy || i === members.length - 1} onClick={() => move(name, i, 1)}>↓</button>
                    <button className="btn2" aria-label={t("gateway.removeMember")} disabled={busy} onClick={() => set(name, members.filter((x) => x !== m))}>✕</button>
                  </span>
                )}
              </li>
            ))}
          </ol>
          {editable && (
            <select className="setselect" value="" aria-label={t("gateway.addMember")} disabled={busy} onChange={(e) => e.target.value && set(name, [...members, e.target.value])}>
              <option value="">{t("gateway.addMember")}</option>
              {models.filter((m) => !members.includes(m)).map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
          )}
        </div>
      ))}
      {editable && (
        <div className="gw-typed">
          <input className="field sm" placeholder={t("gateway.newGroup")} aria-label={t("gateway.newGroup")} value={newName} spellCheck={false} autoCapitalize="off" onChange={(e) => setNewName(e.target.value.toLowerCase())} disabled={busy} />
          <button className="btn2" disabled={busy || !/^[a-z][a-z0-9-]{0,31}$/.test(newName) || newName in draft} onClick={() => { set(newName, []); setNewName(""); }}>{t("gateway.addGroup")}</button>
          <span className="setbtns-gap" />
          <button className="btn2 primary" disabled={busy || !changed || empty} onClick={() => onSave(draft)}>{t("gateway.save")}</button>
        </div>
      )}
      {empty && <small className="cli-dim">{t("gateway.groupEmpty")}</small>}
    </div>
  );
}
