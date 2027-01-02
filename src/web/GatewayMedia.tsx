import { useCallback, useEffect, useState, type ReactNode } from "react";
import { getJson, sendJson, type GatewayInfo, type GatewayMediaProvider, type GatewaySpeechInfo, type SpeechChainItem, type SpeechChains, type SpeechCustomProvider, type SpeechOrder } from "./api.ts";
import Fold from "./Fold.tsx";
import { Loading } from "./States.tsx";
import type { T } from "./MachineClis.tsx";
import { VendorMark } from "./VendorMark.tsx";
import { imeKey } from "./ime-keys.ts";

/**
 * Settings → Model gateway's speech and picture lines (docs/model-gateway.md#speech-group, #image-group).
 *
 * Speech: a line for speech to text as the person speaks, one for whole recordings and one for text to
 * speech, each saying what answers it now. Which of the first two a provider can do follows from its vendor
 * and model, so nobody picks a protocol; without a live one, dictation takes the line for recordings. Opened, the order: the first answers, the rest are tried after it. The space's own providers from
 * providers.yaml (custom) and the gateway's stand in it alike. Nothing here names a provider the space
 * does not have: the names come from the server's view, which lists the built-in default's provider
 * only when it is really there.
 * Pictures: which providers can draw and why others cannot, and a test picture. There is no picture tier.
 * Every test runs on click only and costs a little at the vendor.
 */

type Role = "live" | "asr" | "tts";
const ROLES: Role[] = ["live", "asr", "tts"];
const TITLES = { live: "speechg.liveTitle", asr: "speechg.asrTitle", tts: "speechg.ttsTitle" } as const;

const keyOf = (i: SpeechChainItem) => ("gateway" in i ? `g:${i.gateway}` : `p:${i.provider}`);
const canGw = (p: GatewayMediaProvider, role: Role | "image") => p.serves[role] === true && !p.off;
const modelsOf = (p: GatewayMediaProvider, role: Role) => ({ live: p.liveModels, asr: p.asrModels, tts: p.ttsModels })[role];

/** A gateway provider as an order item: its first model of the kind, and for TTS its first documented voice. */
function gatewayItem(p: GatewayMediaProvider, role: Role): SpeechChainItem {
  const model = modelsOf(p, role)[0] ?? "";
  const voice = role === "tts" ? p.voices[model]?.[0] : undefined;
  return { gateway: p.name, model, ...(voice ? { voice } : {}) };
}

/** Where a custom provider is, in the page's words. */
function whereOf(c: SpeechCustomProvider, t: T): string | undefined {
  if (c.located === false) return t("speechg.notFound");
  if (c.machine === undefined) return undefined;
  return c.machine ? t("speechg.onMachine", { machine: c.machine }) : t("speechg.here");
}

export function SpeechLines({ g, editable, onAddProvider, initial, start, t }: { g: GatewayInfo; editable: boolean; onAddProvider?: () => void; initial?: GatewaySpeechInfo; /** The lines open at first. */ start?: boolean; t: T }) {
  const [info, setInfo] = useState<GatewaySpeechInfo | null>(initial ?? null);
  const [draft, setDraft] = useState<SpeechOrder | null>(initial?.order ?? null);
  const [after, setAfter] = useState<SpeechChains | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [clip, setClip] = useState<{ audio: string; type: string; ms: number; by: string } | null>(null);
  const [heard, setHeard] = useState("");
  const [testError, setTestError] = useState("");
  const [testing, setTesting] = useState("");
  // Read again when the gateway's providers change (a provider added, a base set).
  const stamp = JSON.stringify(g.providers.map((p) => [p.name, p.openai, p.disabled, p.off, p.models, p.kinds]));
  const load = useCallback(() => {
    getJson<GatewaySpeechInfo>("/api/model/gateway/speech")
      .then((i) => {
        setInfo(i);
        setDraft(i.order);
        setAfter(null);
      })
      .catch((e) => setError((e as Error).message));
  }, []);
  useEffect(() => {
    if (!initial) load();
  }, [load, stamp]);
  const changed = Boolean(info && draft && JSON.stringify(draft) !== JSON.stringify(info.order));
  const complete = Boolean(draft && ROLES.every((r) => draft[r].every((i) => !("gateway" in i) || i.model)));
  // What saving would give, asked of the server (the same planner that writes the file).
  useEffect(() => {
    if (!changed || !complete || !draft) {
      setAfter(null);
      return;
    }
    let stale = false;
    const id = setTimeout(() => {
      sendJson<{ after: SpeechChains }>("PUT", "/api/model/gateway/speech", { ...draft, dryRun: true })
        .then((r) => !stale && setAfter(r.after))
        .catch((e) => !stale && setError((e as Error).message));
    }, 250);
    return () => {
      stale = true;
      clearTimeout(id);
    };
  }, [changed, complete, JSON.stringify(draft)]);
  if (!info || !draft) return error ? <p className="setnote err" role="alert">{t("common.loadFailed", { error })}</p> : <Loading small />;
  const lock = !editable || Boolean(info.readOnly) || busy;
  const gwOf = (name: string) => info.providers.find((p) => p.name === name);
  const presetOf = (i: SpeechChainItem) => ("gateway" in i ? g.providers.find((p) => p.name === i.gateway)?.preset : undefined);
  const customOf = (name: string) => info.custom.find((c) => c.name === name);
  const nameOf = (i: SpeechChainItem) => ("gateway" in i ? i.gateway : i.provider);
  const setRole = (role: Role, list: SpeechChainItem[]) => {
    setStatus("");
    setError("");
    setDraft((d) => (d ? { ...d, [role]: list } : d));
  };
  const move = (role: Role, i: number, by: number) => {
    const list = [...draft[role]];
    const [x] = list.splice(i, 1);
    list.splice(i + by, 0, x!);
    setRole(role, list);
  };
  const patch = (role: Role, i: number, p: Partial<{ model: string; voice: string }>) => setRole(role, draft[role].map((x, j) => (j === i && "gateway" in x ? { ...x, ...p } : x)));
  // What can join an order: custom providers that can take the role, gateway providers that can.
  const addable = (role: Role) => {
    const taken = new Set(draft[role].map(keyOf));
    return [
      ...info.custom.filter((c) => c.serves[role] && !taken.has(`p:${c.name}`)).map((c) => ({ key: `p:${c.name}`, label: c.name, item: { provider: c.name } as SpeechChainItem })),
      ...info.providers.filter((p) => canGw(p, role) && !taken.has(`g:${p.name}`)).map((p) => ({ key: `g:${p.name}`, label: p.label === p.name ? p.name : `${p.name} · ${p.label}`, item: gatewayItem(p, role) })),
    ];
  };
  const save = async () => {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const r = await sendJson<{ applied: boolean; restart?: boolean }>("PUT", "/api/model/gateway/speech", draft);
      setStatus(t(r.applied ? "speechg.saved" : "speechg.savedRestart"));
      load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const bodyOf = (role: Role, item: SpeechChainItem) => {
    if ("provider" in item) return { role, speech: item.provider };
    const p = gwOf(item.gateway);
    const model = item.model || (p && modelsOf(p, role)[0]);
    const voice = role === "tts" ? item.voice || p?.voices[model ?? ""]?.[0] : undefined;
    return { role, provider: item.gateway, model, ...(voice ? { voice } : {}) };
  };
  const speak = async (item: SpeechChainItem) => {
    const r = await sendJson<{ failed?: boolean; error?: string; audio?: string; contentType?: string; ms: number }>("POST", "/api/model/gateway/speech/test", bodyOf("tts", item));
    if (r.failed || !r.audio) throw new Error(r.error ?? "failed");
    const made = { audio: r.audio, type: r.contentType ?? "audio/wav", ms: r.ms, by: nameOf(item) };
    setClip(made);
    return made;
  };
  /** One provider's test: text to speech says a sentence; speech to text hears the last one said, or has the first that speaks say it. */
  const test = async (role: Role, item: SpeechChainItem) => {
    setTesting(`${role}:${keyOf(item)}`);
    setTestError("");
    setHeard("");
    try {
      if (role === "tts") await speak(item);
      else {
        const said = clip ?? (await speak(draft.tts[0]!));
        const r = await sendJson<{ failed?: boolean; error?: string; text?: string; ms: number }>("POST", "/api/model/gateway/speech/test", { ...bodyOf("asr", item), audio: said.audio });
        if (r.failed) throw new Error(r.error ?? "failed");
        setHeard(t("speechg.heard", { text: r.text ?? "", ms: r.ms }));
      }
    } catch (e) {
      setTestError((e as Error).message);
    } finally {
      setTesting("");
    }
  };
  const canTest = (role: Role, item: SpeechChainItem) => {
    // A live session is tried by speaking.
    if (role === "live") return false;
    if ("gateway" in item) {
      const p = gwOf(item.gateway);
      return Boolean(p && canGw(p, role));
    }
    const c = customOf(item.provider);
    return Boolean(c?.testable && c.serves[role]);
  };
  const line = (list: SpeechChainItem[]) => list.map(nameOf).join(" → ") || t("gateway.none");
  /** What keeps the first in an order from answering, seen without opening the line. */
  const firstOff = (list: SpeechChainItem[]) => {
    const first = list[0];
    if (!first) return false;
    if ("gateway" in first) return !gwOf(first.gateway) || Boolean(gwOf(first.gateway)?.off);
    const c = customOf(first.provider);
    return Boolean(c && (c.off || c.located === false));
  };
  return (
    <>
      {info.readOnly && <p className="setnote err">{t("speechg.readOnly", { why: info.readOnly })}</p>}
      {info.problem && !info.readOnly?.includes(info.problem) && <p className="setnote err">{info.problem}</p>}
      {ROLES.map((role) => {
        const list = draft[role];
        const more = addable(role);
        return (
          <Fold key={role} title={t(TITLES[role])} value={role === "live" && !list.length && draft.asr.length ? t("speechg.liveWhole") : line(list)} warn={firstOff(list)} start={start}>
            {role === "live" && <p className="setnote">{t("speechg.liveNote")}</p>}
            {role === "live" && !list.length && !more.length ? (
              <p className="setnote">{t("speechg.liveCan")} {onAddProvider && <button className="linkbtn" onClick={onAddProvider}>{t("gateway.addCan")}</button>}</p>
            ) : list.length === 0 && more.length === 0 ? (
              <p className="setnote">
                {t("speechg.nothing")} {onAddProvider && <button className="linkbtn" onClick={onAddProvider}>{t("gateway.addCan")}</button>}
              </p>
            ) : (
              list.length > 0 && (list.length > 1 || more.length > 0) && <p className="setnote">{t("speechg.orderHelp")}</p>
            )}
            {list.length > 0 && (
              <ol className="gw-order-list">
                {list.map((item, i) => {
                  const p = "gateway" in item ? gwOf(item.gateway) : undefined;
                  const c = "gateway" in item ? undefined : customOf(item.provider);
                  const models = p ? modelsOf(p, role) : [];
                  const voices = p && "gateway" in item && role === "tts" ? p.voices[item.model] ?? [] : [];
                  const said = c ? [whereOf(c, t), c.off].filter(Boolean).join(" · ") : p ? [p.label === p.name ? "" : p.label, p.off].filter(Boolean).join(" · ") : "";
                  return (
                    <li key={keyOf(item)}>
                      <div className="gw-order-head">
                        <span>
                          <VendorMark preset={presetOf(item)} /><b>{nameOf(item)}</b> {said && <small className={c?.located === false || c?.off || p?.off ? "gw-warn" : "cli-dim"}>{said}</small>}
                        </span>
                        <span className="gw-order">
                          {canTest(role, item) && <button className="btn2" disabled={Boolean(testing) || (role === "asr" && !clip && !draft.tts.length)} title={t("speechg.testCost")} onClick={() => void test(role, item)}>{testing === `${role}:${keyOf(item)}` ? t("gateway.testing") : t("gateway.test")}</button>}
                          {!lock && list.length > 1 && (
                            <>
                              <button className="btn2" aria-label={t("gateway.up1")} disabled={i === 0} onClick={() => move(role, i, -1)}>↑</button>
                              <button className="btn2" aria-label={t("gateway.down1")} disabled={i === list.length - 1} onClick={() => move(role, i, 1)}>↓</button>
                            </>
                          )}
                          {!lock && <button className="btn2" aria-label={t("speechg.takeOut", { name: nameOf(item) })} onClick={() => setRole(role, list.filter((_, j) => j !== i))}>✕</button>}
                        </span>
                      </div>
                      {"gateway" in item && !p && <small className="gw-warn">{t("speechg.gone")}</small>}
                      {"gateway" in item && p && (
                        // Inside this provider's own place: its model and voice, not the role's.
                        <div className="gw-order-fields">
                          <label className="gw-field">
                            <span>{t("speechg.model")}</span>
                            {models.length ? (
                              <select className="setselect" value={item.model} disabled={lock} onChange={(e) => patch(role, i, { model: e.target.value, ...(role === "tts" ? { voice: p.voices[e.target.value]?.[0] ?? "" } : {}) })}>
                                {!models.includes(item.model) && <option value={item.model}>{item.model}</option>}
                                {models.map((m) => <option key={m} value={m}>{m}</option>)}
                              </select>
                            ) : (
                              <input className="field sm" value={item.model} spellCheck={false} autoCapitalize="off" placeholder={t("speechg.modelTyped")} disabled={lock} onChange={(e) => patch(role, i, { model: e.target.value.trim() })} />
                            )}
                          </label>
                          {role === "tts" && (
                            <label className="gw-field">
                              <span>{t("speechg.voice")}</span>
                              {voices.length && p.voicesOpen ? (
                                // The vendor's documented voices to pick from, and any other voice id it has (a cloned one) typed.
                                <>
                                  <input className="field sm" list={`gw-voices-${p.name}`} value={item.voice ?? ""} spellCheck={false} autoCapitalize="off" placeholder={t("speechg.voiceTyped")} disabled={lock} onChange={(e) => patch(role, i, { voice: e.target.value })} />
                                  <datalist id={`gw-voices-${p.name}`}>{voices.map((v) => <option key={v} value={v} />)}</datalist>
                                </>
                              ) : voices.length ? (
                                <select className="setselect" value={item.voice ?? ""} disabled={lock} onChange={(e) => patch(role, i, { voice: e.target.value })}>
                                  {voices.map((v) => <option key={v} value={v}>{v}</option>)}
                                </select>
                              ) : (
                                <input className="field sm" value={item.voice ?? ""} spellCheck={false} autoCapitalize="off" placeholder={t("speechg.voiceTyped")} disabled={lock} onChange={(e) => patch(role, i, { voice: e.target.value.trim() })} />
                              )}
                            </label>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ol>
            )}
            {!lock && more.length > 0 && (
              <select className="setselect" value="" aria-label={t(list.length ? "speechg.add" : "speechg.pick")} onChange={(e) => { const m = more.find((x) => x.key === e.target.value); if (m) setRole(role, [...list, m.item]); }}>
                <option value="">{t(list.length ? "speechg.add" : "speechg.pick")}</option>
                {more.map((m) => <option key={m.key} value={m.key}>{m.label}</option>)}
              </select>
            )}
            {info.exists && <small className="cli-dim gw-block">{t("speechg.file", { file: info.file })}</small>}
          </Fold>
        );
      })}
      {changed && !info.readOnly && editable && (
        <div className="gw-changed">
          {after && (
            <small className="cli-dim">{t("speechg.after")}: {ROLES.map((r) => `${t(TITLES[r])} ${after[r].join(" → ") || t("gateway.none")}`).join(" · ")}</small>
          )}
          <div className="setbtns">
            <span className="setbtns-gap" />
            <button className="btn2" disabled={busy} onClick={() => { setDraft(info.order); setStatus(""); setError(""); }}>{t("common.cancel")}</button>
            <button className="btn2 primary" disabled={busy || !complete} onClick={() => void save()}>{t("gateway.save")}</button>
          </div>
        </div>
      )}
      {status && <p className="setnote" role="status">{status}</p>}
      {error && <p className="setnote err" role="alert">{error}</p>}
      {clip && (
        <div className="gw-clip">
          <audio controls src={`data:${clip.type};base64,${clip.audio}`} />
          <small className="cli-dim">{t("speechg.spoke", { ms: clip.ms, name: clip.by })}</small>
        </div>
      )}
      {heard && <p className="setnote" role="status">{heard}</p>}
      {testError && <p className="setnote err" role="alert">{testError}</p>}
    </>
  );
}

/**
 * A picture model for a provider that can draw: the ids its vendor documents, one click each, or an
 * id typed by hand (Ark's pay-as-you-go ids are dated and differ by account).
 */
function AddImageModel({ offered, taken, busy, onAdd, t }: { offered: string[]; taken: string[]; busy: boolean; onAdd: (model: string) => void; t: T }) {
  const [id, setId] = useState("");
  const typed = id.trim();
  return (
    <div className="gw-addmodel">
      {offered.map((m) => (
        <button key={m} type="button" className="btn2 sm" disabled={busy} onClick={() => onAdd(m)}>{t("imageg.addOffered", { model: m })}</button>
      ))}
      <input className="field sm" value={id} placeholder={t("imageg.addPlaceholder")} aria-label={t("imageg.addPlaceholder")} disabled={busy} onChange={(e) => setId(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !imeKey(e) && typed && !taken.includes(typed)) { onAdd(typed); setId(""); } }} />
      <button type="button" className="btn2 sm" disabled={busy || !typed || taken.includes(typed)} onClick={() => { onAdd(typed); setId(""); }}>{t("imageg.add")}</button>
    </div>
  );
}

/**
 * The pictures line: which providers can draw, their picture models (and adding one), and a test
 * picture from the model picked here. There is no picture tier: an app's picture call names its
 * model (docs/model.md#models), so the select only says which model the test draws with.
 */
export function ImageLine({ g, editable, busy, onAddProvider, onAddModel, start, t, children }: { g: GatewayInfo; start?: boolean; editable: boolean; busy: boolean; onAddProvider?: () => void; onAddModel?: (provider: GatewayInfo["providers"][number], model: string) => void; t: T; children?: ReactNode }) {
  const [model, setModel] = useState(g.imageModels[0] ?? "");
  const [testing, setTesting] = useState(false);
  const [picture, setPicture] = useState<{ src: string; ms: number; served?: string } | null>(null);
  const [testError, setTestError] = useState("");
  // A model added or removed: keep the pick when it is still there.
  useEffect(() => setModel((m) => (g.imageModels.includes(m) ? m : (g.imageModels[0] ?? ""))), [g.imageModels.join(",")]);
  const test = async () => {
    setTesting(true);
    setTestError("");
    setPicture(null);
    try {
      const r = await sendJson<{ failed?: boolean; error?: string; image?: string; type?: string; ms: number; served?: string }>("POST", "/api/model/gateway/image/test", { model });
      if (r.failed || !r.image) setTestError(r.error ?? "failed");
      else setPicture({ src: `data:${r.type};base64,${r.image}`, ms: r.ms, ...(r.served ? { served: r.served } : {}) });
    } catch (e) {
      setTestError((e as Error).message);
    } finally {
      setTesting(false);
    }
  };
  return (
    <Fold title={t("imageg.title")} value={g.imageModels.length ? t("gateway.modelCount", { n: g.imageModels.length }) : t("gateway.none")} start={start}>
        {g.providers.length > 0 && (
          <ul className="gw-who">
            {g.providers.map((p) => (
              <li key={p.name} className={p.serves?.image === true ? "ok" : ""}>
                <VendorMark preset={p.preset} /><b>{p.name}</b> {p.serves?.image === true ? t("imageg.can", { n: p.models.filter((m) => p.kinds?.[m] === "image").length }) : <span className="cli-dim">{String(p.serves?.image ?? "")}</span>}
                {editable && onAddModel && p.serves?.image === true && <AddImageModel offered={p.imageOffer ?? []} taken={p.models} busy={busy} onAdd={(m) => onAddModel(p, m)} t={t} />}
              </li>
            ))}
          </ul>
        )}
        {g.imageModels.length === 0 && (
          <small className="cli-dim gw-block">
            {t("imageg.none")} {onAddProvider && <button className="linkbtn" onClick={onAddProvider}>{t("gateway.addCan")}</button>}
          </small>
        )}
        {/* gateway.yaml from before: its picture tier loads and nothing reads it. */}
        {g.tiers.image && <small className="gw-warn gw-block">{t("imageg.tierIgnored", { model: g.tiers.image })}</small>}
        {children}
        {g.imageModels.length > 0 && (
          <div className="gw-tests-row">
            <label className="gw-field">
              <span>{t("imageg.testModel")}</span>
              <select className="setselect" value={model} disabled={testing} onChange={(e) => setModel(e.target.value)}>
                {g.imageModels.map((m) => <option key={m} value={m}>{g.groups[m] ? t("gateway.groupOption", { model: m }) : m}</option>)}
              </select>
            </label>
            <button className="btn2" disabled={testing || !model} title={t("imageg.testCost")} onClick={() => void test()}>{testing ? t("gateway.testing") : t("imageg.test")}</button>
          </div>
        )}
        {picture && (
          <div className="gw-clip">
            <img className="gw-picture" src={picture.src} alt={t("imageg.alt")} />
            <small className="cli-dim">{t("imageg.made", { ms: picture.ms, model: picture.served ?? model })}</small>
          </div>
        )}
        {testError && <p className="setnote err" role="alert">{testError}</p>}
    </Fold>
  );
}
