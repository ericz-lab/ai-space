import { useEffect, useRef, useState } from "react";
import type { TryView } from "../../shared/capsule.ts";
import type { Key } from "../../shared/i18n.ts";
import type { MicDevice, SettingsPatch, SettingsView, StatusView } from "../../shared/ipc.ts";
import { hotkeyFromEvent, hotkeyLabel } from "../../shared/keys.ts";
import { SETTINGS_SECTIONS, type SettingsSection } from "../../shared/routes.ts";
import { bridge, useApp, useRenderedSignal } from "../app-context.ts";
import { NAV_ICONS } from "../components/icons.tsx";
import { PageHead } from "../components/PageHead.tsx";
import { Loading } from "../components/StateScreen.tsx";
import { Window } from "../components/Window.tsx";

/**
 * 设置 (settings.html): a left nav of sections and one pane. Only what works is here; the mock's
 * "说话时把别的声音调小" is left out (the client cannot lower other apps' sound on every system).
 * Every change is saved at once in the main process (src/main/settings.ts); the device credential
 * goes there once and never comes back.
 */
export function Settings({ section }: { section: SettingsSection }) {
  const { t, go } = useApp();
  const [view, setView] = useState<SettingsView | null>(null);
  const [status, setStatus] = useState<StatusView | null>(null);
  const [error, setError] = useState<string | null>(null);
  useRenderedSignal(!!view && !!status);

  const refreshStatus = () => void bridge().settings.status().then(setStatus);
  useEffect(() => {
    void bridge().settings.get().then(setView);
    refreshStatus();
  }, []);
  useEffect(() => {
    // Permissions and the Space change outside the window: look again when it comes back.
    const onFocus = () => refreshStatus();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  const patch = async (p: SettingsPatch) => {
    setError(null);
    const r = await bridge().settings.set(p);
    if (r.ok) {
      setView(r.data);
      refreshStatus();
    } else setError(r.problem.message ?? r.problem.kind);
  };
  const ctx: PaneCtx = { view: view!, status, patch, setView, refreshStatus };

  return (
    <Window>
      <main className="as-main">
        <div className="as-col as-page">
          <PageHead title={t("page.settings")} />
          <div className="as-settings">
            <nav className="as-nav">
              {SETTINGS_SECTIONS.map((s) => (
                <a key={s} className={`as-nav__item${s === section ? " as-nav__item--selected" : ""}`} onClick={() => go({ name: "settings", section: s })}>
                  {NAV_ICONS[s]}
                  {t(`settings.nav.${s}` as Key)}
                </a>
              ))}
            </nav>
            <section className="as-pane">
              {!view ? (
                <Loading />
              ) : (
                <>
                  {section === "general" && <General {...ctx} />}
                  {section === "keys" && <Keys {...ctx} />}
                  {section === "voice" && <Voice {...ctx} />}
                  {section === "look" && <Look {...ctx} />}
                  {section === "device" && <Device {...ctx} />}
                  {section === "advanced" && <Advanced {...ctx} />}
                  {section === "about" && <About />}
                  {error && <p className="as-note as-note--danger as-pane__error">{t("action.failed", { error })}</p>}
                </>
              )}
            </section>
          </div>
        </div>
      </main>
    </Window>
  );
}

type PaneCtx = {
  view: SettingsView;
  status: StatusView | null;
  patch: (p: SettingsPatch) => Promise<void>;
  setView: (v: SettingsView) => void;
  refreshStatus: () => void;
};

function Head({ title, lede }: { title: string; lede?: string }) {
  return (
    <>
      <h2 className="as-pane__title">{title}</h2>
      {lede && <p className="as-pane__lede">{lede}</p>}
    </>
  );
}

function Row({ label, sub, children }: { label: string; sub?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <li className="as-row">
      <div className="as-row__body">
        <span className="as-row__label">{label}</span>
        {sub && <span className="as-row__sub">{sub}</span>}
      </div>
      {children}
    </li>
  );
}

function Switch({ on, label, onChange }: { on: boolean; label: string; onChange: (on: boolean) => void }) {
  return <button className={`as-switch${on ? " as-switch--on" : ""}`} role="switch" aria-checked={on} aria-label={label} onClick={() => onChange(!on)} />;
}

function Seg<T extends string>({ value, options, onChange }: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <div className="as-seg" role="radiogroup">
      {options.map((o) => (
        <button key={o.value} className={`as-seg__opt${o.value === value ? " as-seg__opt--selected" : ""}`} role="radio" aria-checked={o.value === value} onClick={() => o.value !== value && onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

function General({ view, patch }: PaneCtx) {
  const { t, info } = useApp();
  return (
    <>
      <Head title={t("settings.nav.general")} lede={t("settings.general.lede")} />
      <ul className="as-list">
        <Row label={t("settings.login")} {...(view.launchAtLoginDry ? { sub: t("settings.login.dry") } : {})}>
          <Switch on={view.launchAtLogin} label={t("settings.login")} onChange={(on) => void patch({ launchAtLogin: on })} />
        </Row>
        <Row label={t("settings.language")}>
          <Seg
            value={view.language}
            options={[
              { value: "system", label: t("settings.language.system") },
              { value: "zh", label: "中文" },
              { value: "en", label: "English" },
            ]}
            onChange={(language) => void patch({ language })}
          />
        </Row>
        <Row label={t("settings.tray")} sub={info.platform === "darwin" ? t("settings.tray.mac") : t("settings.tray.other")}>
          <Switch on={view.keepInTray} label={t("settings.tray")} onChange={(on) => void patch({ keepInTray: on })} />
        </Row>
      </ul>
    </>
  );
}

const MODS: Record<string, string> = { darwin: "⌃ ⌥ ⌘", win32: "Ctrl Alt Win", linux: "Ctrl Alt Super" };

function KeyRecorder({ view, status, setView, refreshStatus }: PaneCtx) {
  const { t, info } = useApp();
  const [recording, setRecording] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const box = useRef<HTMLButtonElement>(null);
  const stop = () => {
    setRecording(false);
    bridge().settings.recording(false);
  };
  useEffect(() => () => bridge().settings.recording(false), []);
  const start = () => {
    setNote(null);
    setRecording(true);
    bridge().settings.recording(true);
    requestAnimationFrame(() => box.current?.focus());
  };
  const onKey = async (e: React.KeyboardEvent) => {
    if (!recording) return;
    e.preventDefault();
    if (e.key === "Escape" && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) return stop();
    const r = hotkeyFromEvent(e.nativeEvent, info.platform);
    if (!r.ok) {
      if (r.reason === "modifier-only") return;
      setNote(r.reason === "needs-modifier" ? t("settings.key.needs-modifier", { mods: MODS[info.platform] ?? MODS.linux! }) : t("settings.key.unsupported"));
      return;
    }
    const res = await bridge().settings.key(r.accelerator);
    stop();
    if (res.ok) {
      setView({ ...view, hotkey: r.accelerator });
      setNote(null);
    } else setNote(res.reason === "taken" ? t("settings.key.taken") : t("settings.key.unsupported"));
    refreshStatus();
  };
  const inactive = status && !status.key.registered;
  return (
    <Row label={t("settings.key")} {...(note || inactive ? { sub: <span className="as-note--danger">{note ?? t("settings.key.inactive")}</span> } : {})}>
      <div className="as-row__end">
        {recording ? (
          <button ref={box} className="as-keycap as-keycap--recording" onKeyDown={(e) => void onKey(e)} onBlur={stop}>
            {t("settings.key.press")}
          </button>
        ) : (
          <span className="as-keycap">{hotkeyLabel(info.platform, view.hotkey)}</span>
        )}
        {!recording && (
          <button className="as-btn as-btn--quiet as-btn--sm" onClick={start}>
            {t("settings.key.change")}
          </button>
        )}
      </div>
    </Row>
  );
}

function HookNote({ status }: { status: StatusView }) {
  const { t, info } = useApp();
  const hook = status.key.hook;
  if (status.key.chosenMode !== "hold" || hook.state !== "unavailable") return null;
  return (
    <div className="as-callout">
      <p>{t(`settings.hook.${hook.reason}` as Key)}</p>
      {hook.reason === "permission" && info.platform === "darwin" && (
        <div className="as-callout__actions">
          <button className="as-btn as-btn--quiet as-btn--sm" onClick={() => bridge().settings.open("accessibility")}>
            {t("settings.hook.open")}
          </button>
        </div>
      )}
    </div>
  );
}

function Keys(ctx: PaneCtx) {
  const { t } = useApp();
  const { view, status, patch } = ctx;
  return (
    <>
      <Head title={t("settings.nav.keys")} lede={view.pressMode === "hold" ? t("settings.keys.lede.hold") : t("settings.keys.lede.toggle")} />
      <ul className="as-list">
        <KeyRecorder {...ctx} />
        <Row label={t("settings.mode")}>
          <Seg
            value={view.pressMode}
            options={[
              { value: "hold", label: t("settings.mode.hold") },
              { value: "toggle", label: t("settings.mode.toggle") },
            ]}
            onChange={(pressMode) => void patch({ pressMode })}
          />
        </Row>
        <Row label={t("settings.review")} sub={t("settings.review.sub")}>
          <Switch on={view.reviewBeforeSend} label={t("settings.review")} onChange={(on) => void patch({ reviewBeforeSend: on })} />
        </Row>
      </ul>
      {status && <HookNote status={status} />}
      <Try view={view} status={status} />
    </>
  );
}

const BARS = [0.55, 0.8, 1, 0.7, 0.9, 0.6, 0.45];

/** 试一下: the key (or a click) runs the capsule in a mode that sends nothing; the level and words show here. */
function Try({ view, status }: { view: SettingsView; status: StatusView | null }) {
  const { t, info } = useApp();
  const [tv, setTv] = useState<TryView | null>(null);
  useEffect(() => bridge().capsule.onTry(setTv), []);
  const key = hotkeyLabel(info.platform, view.hotkey);
  const mode = status?.key.effectiveMode ?? view.pressMode;
  const active = tv?.active;
  const words = tv && (tv.text || tv.tentative);
  return (
    <div className="as-try">
      <div className="as-section-head">
        <h3 className="as-section-title">{t("settings.try")}</h3>
      </div>
      <div className={`as-try__slot${active ? " as-try__slot--active" : ""}`}>
        <span className={`as-wave${active ? " as-wave--level" : " as-wave--idle"}`} aria-hidden="true">
          {BARS.map((k, i) => (
            <i key={i} style={active ? { transform: `scaleY(${Math.max(0.18, Math.min(1, 0.18 + (tv?.level ?? 0) * k * 1.1)).toFixed(3)})` } : undefined} />
          ))}
        </span>
        {words ? (
          <span className="as-try__words">
            {tv!.text}
            {tv!.tentative && <span className="as-capsule__text--tentative">{tv!.tentative}</span>}
          </span>
        ) : active ? (
          <span>{t("settings.try.listening")}</span>
        ) : tv?.done && tv.error ? (
          <span>{tv.error === "speech-unavailable" ? t("settings.try.unavailable") : t("settings.try.nothing")}</span>
        ) : (
          <span>
            {(mode === "hold" ? t("settings.try.hold", { key: "\u0000" }) : t("settings.try.toggle", { key: "\u0000" })).split("\u0000").map((part, i) => (
              <span key={i}>
                {i > 0 && <span className="as-keycap as-keycap--sm">{key}</span>}
                {part}
              </span>
            ))}
            <a className="as-try__click" onClick={() => bridge().capsule.try()}>
              {t("settings.try.click")}
            </a>
          </span>
        )}
      </div>
      <p className="as-try__note">{t("settings.try.note")}</p>
    </div>
  );
}

function Voice({ view, status, patch }: PaneCtx) {
  const { t, info } = useApp();
  const [devices, setDevices] = useState<MicDevice[] | null | undefined>(undefined);
  useEffect(() => {
    void bridge().settings.devices().then(setDevices);
  }, []);
  const labelled = (devices ?? []).filter((d) => d.label);
  const speech = status?.speech;
  const speechWords =
    !speech || speech.state === "unknown"
      ? t("settings.speechService.unknown")
      : speech.state === "ready"
        ? t("settings.speechService.ready")
        : speech.state === "problem"
          ? t(`status.${speech.problem}.title` as Key)
          : t("settings.speechService.unavailable");
  const mic = status?.mic ?? "unknown";
  return (
    <>
      <Head title={t("settings.nav.voice")} lede={t("settings.voice.lede")} />
      <ul className="as-list">
        <Row label={t("settings.mic")} {...(labelled.length === 0 ? { sub: t("settings.mic.unlisted") } : {})}>
          <select className="as-select" value={view.microphone} onChange={(e) => void patch({ microphone: e.target.value })}>
            <option value="">{t("settings.mic.default")}</option>
            {labelled.map((d) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label}
              </option>
            ))}
            {view.microphone && !labelled.some((d) => d.deviceId === view.microphone) && <option value={view.microphone}>{view.microphone.slice(0, 12)}…</option>}
          </select>
        </Row>
        <Row label={t("settings.speechLang")}>
          <select className="as-select" value={view.speechLanguage} onChange={(e) => void patch({ speechLanguage: e.target.value as SettingsView["speechLanguage"] })}>
            <option value="ui">{t("settings.speechLang.ui")}</option>
            <option value="zh">中文</option>
            <option value="en">English</option>
            <option value="ja">日本語</option>
            <option value="ko">한국어</option>
          </select>
        </Row>
        <Row label={t("settings.speechService")} sub={speech?.state === "ready" ? undefined : speechWords}>
          {speech?.state === "ready" && <span className="as-state--live">{speechWords}</span>}
        </Row>
        <Row label={t("settings.micPermission")} {...(mic === "granted" ? {} : { sub: t(`settings.mic.${mic}` as Key) })}>
          {mic === "granted" ? (
            <span className="as-state--done">{t("settings.mic.granted")}</span>
          ) : (mic === "denied" || mic === "restricted") && info.platform !== "linux" ? (
            <button className="as-btn as-btn--quiet as-btn--sm" onClick={() => bridge().settings.open("microphone")}>
              {t("settings.hook.open")}
            </button>
          ) : null}
        </Row>
      </ul>
    </>
  );
}

function Look({ view, patch }: PaneCtx) {
  const { t } = useApp();
  return (
    <>
      <Head title={t("settings.nav.look")} lede={t("settings.look.lede")} />
      <ul className="as-list">
        <Row label={t("settings.theme")}>
          <Seg
            value={view.theme}
            options={[
              { value: "system", label: t("settings.theme.system") },
              { value: "light", label: t("settings.theme.light") },
              { value: "dark", label: t("settings.theme.dark") },
            ]}
            onChange={(theme) => void patch({ theme })}
          />
        </Row>
      </ul>
    </>
  );
}

function Device({ view, status, setView, refreshStatus }: PaneCtx) {
  const { t, info } = useApp();
  const remote = view.space.kind === "remote" ? view.space : null;
  const [kind, setKind] = useState<"local" | "remote">(view.space.kind);
  const [url, setUrl] = useState(remote?.url ?? "");
  const [credential, setCredential] = useState("");
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async (k: "local" | "remote") => {
    setBusy(true);
    setNote(null);
    const r = await bridge().settings.space(k === "local" ? { kind: "local" } : { kind: "remote", url, ...(credential ? { credential } : { keepCredential: true }) });
    setBusy(false);
    if (r.ok) {
      setView(r.data);
      setCredential("");
      setNote({ ok: true, text: t("settings.saved") });
      refreshStatus();
    } else {
      const m = r.problem.message ?? "";
      const known = ["https-required", "credential-format", "no-safe-storage", "invalid"].includes(m);
      setNote({ ok: false, text: known ? t(`settings.space.${m}` as Key) : t("action.failed", { error: m || r.problem.kind }) });
    }
  };
  const space = status?.space;
  return (
    <>
      <Head title={t("settings.nav.device")} lede={t("settings.device.lede")} />
      {view.spaceFromEnv ? (
        <p className="as-callout">{t("settings.space.fromEnv", { url: view.spaceFromEnv })}</p>
      ) : null}
      <ul className="as-list">
        {!view.spaceFromEnv && (
        <Row label={t("settings.space.which")}>
          <Seg
            value={kind}
            options={[
              { value: "local", label: t("settings.space.local") },
              { value: "remote", label: t("settings.space.remote") },
            ]}
            onChange={(k) => {
              setKind(k);
              if (k === "local" && view.space.kind !== "local") void save("local");
            }}
          />
        </Row>
        )}
        {kind === "remote" && !view.spaceFromEnv && (
          <>
            <li className="as-row as-row--field">
              <label className="as-field">
                <span className="as-row__label">{t("settings.space.url")}</span>
                <input className="as-input" value={url} placeholder="https://space.example.com" spellCheck={false} onChange={(e) => setUrl(e.target.value)} />
              </label>
            </li>
            <li className="as-row as-row--field">
              <label className="as-field">
                <span className="as-row__label">{t("settings.space.credential")}</span>
                <input
                  className="as-input"
                  type="password"
                  autoComplete="off"
                  value={credential}
                  disabled={!view.canStoreCredential}
                  placeholder={remote?.hasCredential ? t("settings.space.credential.kept") : "spd_…"}
                  onChange={(e) => setCredential(e.target.value)}
                />
                <span className="as-row__sub">{view.canStoreCredential ? t("settings.space.credential.hint") : t("settings.space.no-safe-storage")}</span>
              </label>
            </li>
            <li className="as-row as-row--actions">
              {note && <span className={note.ok ? "as-state--done" : "as-note--danger"}>{note.text}</span>}
              <button className="as-btn" disabled={busy || !url.trim()} onClick={() => void save("remote")}>
                {t("settings.space.save")}
              </button>
            </li>
          </>
        )}
        <Row label={t("settings.space.state")} sub={status?.baseUrl ?? info.baseUrl}>
          {space?.state === "ok" ? (
            <span className="as-state--live">
              {t("settings.space.ok")}
              {space.name || space.version ? ` · ${[space.name, space.version].filter(Boolean).join(" ")}` : ""}
            </span>
          ) : space ? (
            <span className="as-note--danger">{t(`status.${space.problem}.title` as Key)}</span>
          ) : null}
        </Row>
        {kind === "local" && note && (
          <li className="as-row">
            <span className={note.ok ? "as-state--done" : "as-note--danger"}>{note.text}</span>
          </li>
        )}
      </ul>
    </>
  );
}

function Advanced({ setView, refreshStatus }: PaneCtx) {
  const { t } = useApp();
  return (
    <>
      <Head title={t("settings.nav.advanced")} lede={t("settings.advanced.lede")} />
      <ul className="as-list">
        <Row label={t("settings.console")} sub={t("settings.console.sub")}>
          <button className="as-btn as-btn--quiet as-btn--sm" onClick={() => bridge().settings.open("console")}>
            {t("settings.open")}
          </button>
        </Row>
        <Row label={t("settings.logs")} sub={t("settings.logs.sub")}>
          <button className="as-btn as-btn--quiet as-btn--sm" onClick={() => bridge().settings.open("logs")}>
            {t("settings.open")}
          </button>
        </Row>
        <Row label={t("settings.reset")} sub={t("settings.reset.sub")}>
          <button
            className="as-btn as-btn--quiet as-btn--sm"
            onClick={async () => {
              const r = await bridge().settings.reset();
              if (r.ok && r.data) {
                setView(await bridge().settings.get());
                refreshStatus();
              }
            }}
          >
            {t("settings.reset.do")}
          </button>
        </Row>
      </ul>
    </>
  );
}

function About() {
  const { t, info } = useApp();
  return (
    <>
      <Head title={info.brand} />
      <ul className="as-list">
        <Row label={t("settings.version")}>
          <span className="as-num as-row__value">{info.version}</span>
        </Row>
        <Row label={t("settings.licence")}>
          <button className="as-btn as-btn--quiet as-btn--sm" onClick={() => bridge().settings.open("licence")}>
            {t("settings.open")}
          </button>
        </Row>
      </ul>
    </>
  );
}
