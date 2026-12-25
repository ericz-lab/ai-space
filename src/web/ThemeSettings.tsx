import { useRef, useState } from "react";
import { type Key, useLang } from "./i18n.ts";
import {
  type Issue,
  type Mode,
  type Overrides,
  type ThemePreferences,
  type WidgetStyle,
  MAX_IMPORT_BYTES,
  NUMBER_BOUNDS,
  PRESETS,
  alphaOf,
  defaultPreferences,
  exportPreferences,
  hasOverrides,
  importPreferences,
  isWidgetStyle,
  previewAppearance,
  samePreferences,
  saveAppearance,
  toHex,
  useAppearance,
  WIDGET_STYLES,
} from "./theme.ts";
import { spaceColours } from "./shell/interface-rules.ts";

/**
 * The appearance rows of the settings (docs/panel.md#appearance). The mode and the widget style are
 * saved at once, the mode like the dark switch it replaces; the theme and the adjustments are edited as a draft that the page
 * previews live, then saved or cancelled. Adjustments belong to the scheme on screen, so light and
 * dark keep their own. Unsaved edits are dropped when the settings close. While the Space has a theme or
 * colours of its own (docs/interface.md), the theme row is the Space's and there is nothing to adjust here.
 */

const MODES: { mode: Mode; key: Key }[] = [
  { mode: "system", key: "appearance.system" },
  { mode: "light", key: "appearance.light" },
  { mode: "dark", key: "appearance.dark" },
];
const presetKey = (id: string) => `preset.${id}` as Key;
const WIDGET_STYLE_KEY: Record<WidgetStyle, Key> = { color: "appearance.widgetColor", mono: "appearance.widgetMono" };

export default function ThemeSettings({ onSpace }: {
  /** Sets the whole Space's theme; null gives each browser its own again. */
  onSpace?: (theme: string | null) => void;
}) {
  const { t } = useLang();
  const a = useAppearance();
  const draft = a.draft ?? a.saved;
  const dirty = a.draft !== null && !samePreferences(a.draft, a.saved);
  const space = onSpace && spaceColours(a.look) ? a.look : null;
  const [open, setOpen] = useState(false);
  const [pendingPreset, setPendingPreset] = useState<string | null>(null);
  const [note, setNote] = useState<{ err: boolean; text: string } | null>(null);
  const file = useRef<HTMLInputElement>(null);

  // The draft outlives a look at another section; closing the settings drops it (Settings.tsx `useSettings`).

  const issueText = (issues: Issue[]) =>
    issues
      .slice(0, 3)
      .map((i) => t(`themeIssue.${i.code}`, { path: i.path ?? "/", min: i.min ?? 0, max: i.max ?? 0 }))
      .join("; ");

  const edit = (fn: (p: ThemePreferences) => void) => {
    const next = structuredClone(draft);
    fn(next);
    setNote(null);
    previewAppearance(next);
  };
  const setOverride = <K extends keyof Overrides>(k: K, v: Overrides[K]) => edit((p) => void (p.overrides[a.scheme][k] = v));

  const save = (prefs: ThemePreferences) => {
    const ok = saveAppearance(prefs);
    setNote(ok ? null : { err: true, text: t("appearance.notSaved") });
  };
  // The mode is saved straight away; an open draft takes it too so the preview keeps it.
  const pickMode = (mode: Mode) => {
    save({ ...a.saved, mode });
    if (a.draft) previewAppearance({ ...a.draft, mode });
  };
  // The widget style too, and as the mode, an open draft takes it.
  const pickWidgetStyle = (widgetStyle: WidgetStyle) => {
    save({ ...a.saved, widgetStyle });
    if (a.draft) previewAppearance({ ...a.draft, widgetStyle });
  };
  const pickPreset = (id: string, keep: boolean) => {
    setPendingPreset(null);
    edit((p) => {
      p.presetId = id;
      if (!keep) p.overrides = { light: {}, dark: {} };
    });
  };

  const download = () => {
    const blob = new Blob([exportPreferences(a.saved)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "ai-space-panel-theme.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  };
  const upload = async (f: File | undefined) => {
    if (file.current) file.current.value = "";
    if (!f) return;
    const r = f.size > MAX_IMPORT_BYTES ? ({ ok: false, issues: [{ code: "tooLarge", max: MAX_IMPORT_BYTES / 1024 }] } as const) : importPreferences(await f.text());
    if (!r.ok) return setNote({ err: true, text: t("appearance.importFailed", { error: issueText([...r.issues]) }) });
    previewAppearance(r.prefs);
    setNote({ err: false, text: t("appearance.imported") });
  };

  const r = a.resolved;
  const o = draft.overrides[a.scheme];
  const range = (label: Key, value: number, min: number, max: number, set: (v: number) => void, unit = "") => (
    <label className="setrow">
      {t(label)}
      <span className="setrange">
        <input type="range" min={min} max={max} step={1} value={value} onChange={(e) => set(Number(e.target.value))} />
        <span>
          {value}
          {unit}
        </span>
      </span>
    </label>
  );
  const color = (label: Key, k: "accent" | "background") => (
    <label className="setrow">
      {t(label)}
      <span className="setcolor">
        {o[k] !== undefined && (
          <button type="button" title={t("appearance.reset")} onClick={() => edit((p) => void delete p.overrides[a.scheme][k])}>
            ↺
          </button>
        )}
        <input type="color" value={toHex(r[k])} onChange={(e) => setOverride(k, e.target.value)} />
      </span>
    </label>
  );

  const presets = PRESETS.map((p) => (
    <option key={p.id} value={p.id}>
      {t(presetKey(p.id))}
    </option>
  ));

  return (
    <>
      {a.problem && (
        <div className="setnote err setline" role="alert">
          <span>{t("appearance.unreadable", { error: issueText(a.problem.issues) })}</span>
          <button className="btn2" onClick={() => save({ ...defaultPreferences(a.saved.mode), widgetStyle: a.saved.widgetStyle })}>
            {t("appearance.resetNow")}
          </button>
        </div>
      )}
      <label className="setrow">
        {t("appearance.mode")}
        <select className="setselect" value={a.saved.mode} onChange={(e) => pickMode(e.target.value as Mode)}>
          {MODES.map((m) => (
            <option key={m.mode} value={m.mode}>
              {t(m.key)}
            </option>
          ))}
        </select>
      </label>
      {space && (
        <>
          <label className="setrow">
            {t("appearance.preset")}
            <select className="setselect" value={space.light || space.dark ? "own" : (space.theme ?? "")} onChange={(e) => onSpace?.(e.target.value || null)}>
              {(space.light || space.dark) && (
                <option value="own" disabled>
                  {t("iface.theme.own")}
                </option>
              )}
              <option value="">{t("iface.theme.each")}</option>
              {presets}
            </select>
          </label>
          <p className="setnote">{t("iface.theme.all")}</p>
        </>
      )}
      {!space && <label className="setrow">
        {t("appearance.preset")}
        <select
          className="setselect"
          value={pendingPreset ?? draft.presetId}
          onChange={(e) => (hasOverrides(draft) ? setPendingPreset(e.target.value) : pickPreset(e.target.value, false))}
        >
          {presets}
        </select>
      </label>}
      {pendingPreset && !space && (
        <div className="setnote">
          {t("appearance.presetPrompt", { name: t(presetKey(pendingPreset)) })}
          <div className="setbtns">
            <button className="btn2" onClick={() => setPendingPreset(null)}>
              {t("common.cancel")}
            </button>
            <button className="btn2" onClick={() => pickPreset(pendingPreset, false)}>
              {t("appearance.clear")}
            </button>
            <button className="btn2 primary" onClick={() => pickPreset(pendingPreset, true)}>
              {t("appearance.keep")}
            </button>
          </div>
        </div>
      )}
      <label className="setrow">
        {t("appearance.widgetStyle")}
        <select className="setselect" value={a.saved.widgetStyle} onChange={(e) => isWidgetStyle(e.target.value) && pickWidgetStyle(e.target.value)}>
          {WIDGET_STYLES.map((w) => (
            <option key={w} value={w}>
              {t(WIDGET_STYLE_KEY[w])}
            </option>
          ))}
        </select>
      </label>
      {!space && <button className="setrow setlink" aria-expanded={open} onClick={() => setOpen((x) => !x)}>
        {t("appearance.customize")}
        <span className={`setchev${open ? " open" : ""}`}>›</span>
      </button>}
      {open && !space && (
        <div className="setgroup">
          <p className="setnote">{t("appearance.editing", { scheme: t(a.scheme === "dark" ? "appearance.schemeDark" : "appearance.schemeLight") })}</p>
          {color("appearance.accent", "accent")}
          {color("appearance.background", "background")}
          {typeof a.look?.radius !== "number" && range("appearance.radius", r.radius, NUMBER_BOUNDS.radius[0], NUMBER_BOUNDS.radius[1], (v) => setOverride("radius", v), "px")}
          {range("appearance.blur", r.blur, NUMBER_BOUNDS.blur[0], NUMBER_BOUNDS.blur[1], (v) => setOverride("blur", v), "px")}
          {range("appearance.opacity", Math.round(alphaOf(r.surface) * 100), 0, 100, (v) => setOverride("surfaceAlpha", v / 100), "%")}
          <label className="setrow">
            {t("appearance.glow")}
            <input type="checkbox" role="switch" checked={r.glow} onChange={() => setOverride("glow", !r.glow)} />
          </label>
          <div className="setbtns">
            <button className="btn2" onClick={download}>
              {t("appearance.export")}
            </button>
            <button className="btn2" onClick={() => file.current?.click()}>
              {t("appearance.import")}
            </button>
            <input ref={file} type="file" accept=".json,application/json" hidden onChange={(e) => void upload(e.target.files?.[0])} />
            <span className="setbtns-gap" />
            <button className="btn2" onClick={() => edit((p) => Object.assign(p, { ...defaultPreferences(p.mode), widgetStyle: p.widgetStyle }))}>
              {t("appearance.reset")}
            </button>
          </div>
        </div>
      )}
      {note && (
        <p className={`setnote${note.err ? " err" : ""}`} role={note.err ? "alert" : undefined}>
          {note.text}
        </p>
      )}
      {dirty && !space && (
        <div className="setbtns">
          <span className="setnote">{t("appearance.unsaved")}</span>
          <span className="setbtns-gap" />
          <button
            className="btn2"
            onClick={() => {
              setNote(null);
              previewAppearance(null);
            }}
          >
            {t("common.cancel")}
          </button>
          <button className="btn2 primary" onClick={() => save(draft)}>
            {t("common.save")}
          </button>
        </div>
      )}
    </>
  );
}
