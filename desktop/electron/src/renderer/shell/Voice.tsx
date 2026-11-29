/**
 * Preferences › Voice (src/main/features/voice.ts): hold a key to talk in any app, the second key
 * for a spoken note (its app, the screenshot), the voice language, the permissions with the
 * system's panes, the key hook's state, `--dictate` under Wayland, and Try it. Drawn with the
 * panel's settings cards, as the rest of Preferences.
 */
import type { VoiceView } from "../../main/features/voice.ts";
import type { VoicePatch } from "../../shared/dictation.ts";
import { space, useShell } from "./bridge.ts";
import "./voice.css";

const Mic = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
    <rect x="9" y="3" width="6" height="12" rx="3" />
    <path d="M6 11v1a6 6 0 0 0 12 0v-1M12 18v3M9 21h6" />
  </svg>
);
export const IconVoice = Mic;

export function VoicePrefs() {
  const { s, w } = useShell();
  const v = s.features.voice as VoiceView | undefined;
  if (!v) return null;
  const set = (patch: VoicePatch) => void space.invoke("voice.set", patch);
  const mac = s.platform === "darwin";
  const sp = v.space ?? "";
  const grant = (g: string | undefined) => (g === "granted" ? "voiceGranted" : g === "not-determined" ? "voiceAsk" : g === "restricted" ? "voiceRestricted" : "voiceDenied");
  const hookText =
    v.hook.state === "running"
      ? w.t("voiceHookRunning")
      : v.hook.state === "off"
        ? w.t("voiceHookOff")
        : v.hook.reason === "permission"
          ? w.t("voiceHookPermission")
          : v.hook.reason === "wayland"
            ? w.t("voiceHookWayland")
            : w.t("voiceHookFailed", { reason: v.hook.detail ?? v.hook.reason });
  const trying = v.trial.phase === "listening";
  const chosen = v.settings.notesTargets[s.selected ?? ""] ?? v.targets.list[0]?.id ?? "";
  return (
    <>
      <p className="setnote dk-lead">{sp ? w.t("voiceLead", { space: sp }) : w.t("voiceLeadNone")}</p>

      {v.wayland ? (
        <div className="setcard">
          <p className="setnote voice-note">{w.t("voiceWaylandBody")}</p>
          <code className="voice-command">{v.dictateCommand}</code>
        </div>
      ) : (
        <>
          <div className="setcard">
            <label className="setrow">
              <span className="voice-label">
                {w.t("voiceDictation")}
                <small>{w.t("voiceDictationBody")}</small>
              </span>
              <input type="checkbox" role="switch" checked={v.settings.dictation} onChange={() => set({ dictation: !v.settings.dictation })} />
            </label>
            {v.settings.dictation && (
              <label className="setrow">
                {w.t("voiceKey")}
                <select className="setselect" value={v.settings.dictationKey} onChange={(e) => set({ dictationKey: e.target.value as VoicePatch["dictationKey"] })}>
                  {v.keys.dictation.map((k) => (
                    <option key={k.id} value={k.id}>
                      {k.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {mac && v.settings.dictation && <p className="setnote">{w.t("voiceNoFn")}</p>}
          </div>

          <div className="setcard">
            <label className="setrow">
              <span className="voice-label">
                {w.t("voiceNotes")}
                <small>{w.t("voiceNotesBody")}</small>
              </span>
              <input type="checkbox" role="switch" checked={v.settings.notes} onChange={() => set({ notes: !v.settings.notes })} />
            </label>
            {v.settings.notes && (
              <>
                <label className="setrow">
                  {w.t("voiceKey")}
                  <select className="setselect" value={v.settings.notesKey} onChange={(e) => set({ notesKey: e.target.value as VoicePatch["notesKey"] })}>
                    {v.keys.notes.map((k) => (
                      <option key={k.id} value={k.id}>
                        {k.label}
                      </option>
                    ))}
                  </select>
                </label>
                {v.clash && <p className="setnote voice-warn">{w.t("voiceKeysClash")}</p>}
                <div className="setrow">
                  {w.t("voiceSendTo")}
                  {v.targets.state === "loading" && !v.targets.list.length ? (
                    <span className="voice-muted">{w.t("voiceTargetsLoading", { space: sp })}</span>
                  ) : v.targets.state === "failed" ? (
                    <span className="voice-muted">
                      {w.t("voiceTargetsFailed", { space: sp, reason: v.targets.error ?? "" })}{" "}
                      <button className="btn2" onClick={() => void space.invoke("voice.targets")}>
                        ↻
                      </button>
                    </span>
                  ) : v.targets.list.length === 0 ? (
                    <span className="voice-muted">{w.t("voiceNoTargets", { space: sp })}</span>
                  ) : v.targets.list.length === 1 ? (
                    <span>{v.targets.list[0]!.title}</span>
                  ) : (
                    <select className="setselect" value={chosen} onChange={(e) => s.selected && set({ notesTarget: { conn: s.selected, target: e.target.value } })}>
                      {v.targets.list.map((x) => (
                        <option key={x.id} value={x.id}>
                          {x.title}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
                <label className="setrow">
                  <span className="voice-label">
                    {w.t("voiceScreenshot")}
                    <small>{w.t("voiceScreenshotBody")}</small>
                  </span>
                  <input type="checkbox" role="switch" checked={v.settings.screenshot} onChange={() => set({ screenshot: !v.settings.screenshot })} />
                </label>
              </>
            )}
          </div>
        </>
      )}

      <div className="setcard">
        <label className="setrow">
          {w.t("voiceLanguage")}
          <select className="setselect" value={v.settings.language || "same"} onChange={(e) => set({ language: (e.target.value === "same" ? "" : e.target.value) as VoicePatch["language"] })}>
            <option value="same">{w.t("voiceLanguageSame")}</option>
            <option value="auto">{w.t("voiceLanguageAuto")}</option>
            <option value="zh">中文</option>
            <option value="en">English</option>
            <option value="ja">日本語</option>
            <option value="ko">한국어</option>
          </select>
        </label>
      </div>

      {(v.permissions.accessibility || v.permissions.microphone || v.permissions.screen || !v.wayland) && (
        <>
          <h4 className="voice-subhead">{w.t("voicePermissions")}</h4>
          <div className="setcard">
            {v.permissions.accessibility && (
              <Perm kind="accessibility" title={w.t("voicePermAccessibility")} body={w.t("voicePermAccessibilityBody")} state={w.t(grant(v.permissions.accessibility))} ok={v.permissions.accessibility === "granted"} ask={false} />
            )}
            {v.permissions.microphone && <Perm kind="microphone" title={w.t("voicePermMicrophone")} state={w.t(grant(v.permissions.microphone))} ok={v.permissions.microphone === "granted"} ask={mac && v.permissions.microphone === "not-determined"} />}
            {v.permissions.screen && (
              <Perm kind="screen" title={w.t("voicePermScreen")} body={w.t("voicePermScreenBody")} state={w.t(grant(v.permissions.screen))} ok={v.permissions.screen === "granted"} ask={false} />
            )}
            {!v.wayland && (
              <div className="setrow">
                {w.t("voiceHook")}
                <span className={`voice-state${v.hook.state === "running" ? " ok" : v.hook.state === "off" ? "" : " bad"}`}>{hookText}</span>
              </div>
            )}
          </div>
        </>
      )}

      <h4 className="voice-subhead">{w.t("voiceTry")}</h4>
      <div className="setcard">
        <div className="setrow">
          <span className="voice-label">
            {w.t("voiceTryBody", { space: sp })}
            {v.trial.phase !== "idle" && (
              <small className={`voice-heard${v.trial.error ? " bad" : ""}`}>
                {v.trial.phase === "listening"
                  ? w.t("voiceTryListening")
                  : v.trial.phase === "working"
                    ? w.t("voiceTryWorking")
                    : v.trial.error
                      ? v.trial.error
                      : w.t("voiceTryHeard", { text: v.trial.text ?? "" })}
              </small>
            )}
          </span>
          <button className={`btn2 voice-try${trying ? " on" : ""}`} disabled={!sp || v.trial.phase === "working"} onClick={() => void space.invoke("voice.try", trying ? "stop" : "start")}>
            <Mic />
            {trying ? w.t("voiceTryStop") : w.t("voiceTryStart")}
          </button>
        </div>
      </div>
    </>
  );
}

function Perm({ kind, title, body, state, ok, ask }: { kind: "accessibility" | "microphone" | "screen"; title: string; body?: string; state: string; ok: boolean; ask: boolean }) {
  const { w } = useShell();
  return (
    <div className="setrow">
      <span className="voice-label">
        {title}
        {body && <small>{body}</small>}
      </span>
      <span className="voice-perm">
        <span className={`voice-state${ok ? " ok" : " bad"}`}>{state}</span>
        {!ok && (
          <button className="btn2" onClick={() => void space.invoke("voice.permission", kind, ask ? "ask" : "open")}>
            {ask ? w.t("voiceAllow") : w.t("voiceOpenSettings")}
          </button>
        )}
      </span>
    </div>
  );
}
