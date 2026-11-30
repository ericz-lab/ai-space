/**
 * Settings › Voice (src/main/features/voice.ts): hold a key to talk in any app, the second key
 * for a spoken note (its app, the screenshot), how the key is seen on this desktop (the key hook,
 * the Wayland portal's shortcut, or a command to bind: src/shared/key-modes.ts) with its setup steps
 * (the permissions, the key seen once, then a hold), the voice language, the permissions with the
 * system's panes, the key hook's state, and Try it. Drawn with the panel's settings cards, as the
 * rest of Settings.
 */
import type { VoiceView } from "../../main/features/voice.ts";
import type { VoicePatch } from "../../shared/dictation.ts";
import { space, useAlone, useShell } from "./bridge.ts";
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
  const alone = useAlone();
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
  const chosen = v.targets.chosen ?? v.settings.notesTargets[s.selected ?? ""] ?? v.targets.list[0]?.id ?? "";
  const chosenTitle = v.targets.list.find((x) => x.id === chosen)?.title ?? w.t("voiceSetupThenUnknown");
  const portal = v.mode.kind === "portal" ? v.mode : undefined;
  const toggle = v.mode.kind === "toggle" ? v.mode : undefined;
  const hookKeys = v.mode.kind === "hook";
  const reason = (r: string) => w.t(r === "no-portal" ? "voicePortalNoPortal" : r === "refused" ? "voicePortalRefused" : r === "closed" ? "voicePortalClosed" : r === "no-bus" ? "voicePortalNoBus" : "voicePortalFailed");
  const noteCap = v.keys.notes.find((k) => k.id === v.settings.notesKey)?.label ?? "";
  const trigger = (id: "ai-space-note" | "ai-space-dictation") => portal?.triggers[id] ?? "";
  return (
    <>
      <p className="setnote dk-lead">{sp ? w.t("voiceLead", { space: sp }) : w.t("voiceLeadNone")}</p>

      <div className="setcard">
        <div className="setrow">
          <span className="voice-label">
            {w.t("voiceHow")}
            <small>
              {portal
                ? w.t(portal.state === "bound" ? "voiceHowPortal" : "voiceHowPortalAsking")
                : toggle
                  ? w.t("voiceHowToggle", { reason: reason(toggle.reason) })
                  : w.t(v.session === "macos" ? "voiceHowMac" : v.session === "windows" ? "voiceHowWin" : "voiceHowX11")}
            </small>
          </span>
          {portal?.state === "bound" && portal.canConfigure && (
            <button className="btn2" onClick={() => void space.invoke("voice.portal", "configure")}>
              {w.t("voicePortalChange")}
            </button>
          )}
          {toggle && (toggle.reason === "refused" || toggle.reason === "closed" || toggle.reason === "failed") && (
            <button className="btn2" onClick={() => void space.invoke("voice.portal", "retry")}>
              {w.t("voicePortalRetry")}
            </button>
          )}
        </div>
        {toggle && <code className="voice-command">{v.noteCommand}</code>}
        {v.altGr && v.settings.notesKey === "rightAlt" && (
          <div className="setrow">
            <p className="setnote voice-warn">{w.t("voiceAltGr")}</p>
            <button className="btn2" onClick={() => set({ notesKey: "rightCtrl" })}>
              {w.t("voiceUseRightCtrl")}
            </button>
          </div>
        )}
        {v.elevated && <p className="setnote voice-warn">{w.t("voiceElevated", { app: v.elevated })}</p>}
      </div>

        <>
          <div className="setcard">
            <label className="setrow">
              <span className="voice-label">
                {w.t("voiceDictation")}
                <small>{w.t("voiceDictationBody")}</small>
              </span>
              <input type="checkbox" role="switch" checked={v.settings.dictation} onChange={() => set({ dictation: !v.settings.dictation })} />
            </label>
            {v.settings.dictation && hookKeys && (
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
            {v.settings.dictation && portal && <TriggerRow label={w.t("voicePortalTrigger")} value={trigger("ai-space-dictation") || w.t("voicePortalUnset")} />}
            {v.settings.dictation && v.wayland && (
              <>
                <p className="setnote voice-note">{w.t("voiceWaylandBody")}</p>
                <code className="voice-command">{v.dictateCommand}</code>
              </>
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
                {portal && <TriggerRow label={w.t("voicePortalTrigger")} value={trigger("ai-space-note") || w.t("voicePortalUnset")} />}
                {hookKeys && (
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
                )}
                {v.clash && hookKeys && <p className="setnote voice-warn">{w.t("voiceKeysClash")}</p>}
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

      {v.settings.notes && <Setup v={v} cap={portal ? trigger("ai-space-note") : noteCap} app={chosenTitle} />}

      {/* Next to a Space's Settings this is its General › Voice language, which the client's dictation follows. */}
      {alone && <div className="setcard">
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
      </div>}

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

function TriggerRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="setrow">
      {label}
      <span className="voice-key">{value}</span>
    </div>
  );
}

/**
 * The first use of the note's key: the permissions it needs here (macOS), the key pressed once and
 * seen (the hook, the portal or the command reached the client), then what a hold does. Try it below
 * checks the speech without sending anything.
 */
function Setup({ v, cap, app }: { v: VoiceView; cap: string; app: string }) {
  const { w } = useShell();
  const steps: { title: string; ok: boolean; action?: React.ReactNode }[] = [];
  const perm = (g: string | undefined) => g === "granted";
  if (v.session === "macos") {
    steps.push({
      title: w.t("voicePermAccessibility"),
      ok: perm(v.permissions.accessibility),
      action: !perm(v.permissions.accessibility) && (
        <button className="btn2" onClick={() => void space.invoke("voice.permission", "accessibility", "open")}>
          {w.t("voiceOpenSettings")}
        </button>
      ),
    });
  }
  if (v.permissions.microphone)
    steps.push({
      title: w.t("voicePermMicrophone"),
      ok: perm(v.permissions.microphone),
      action: !perm(v.permissions.microphone) && (
        <button className="btn2" onClick={() => void space.invoke("voice.permission", "microphone", v.session === "macos" && v.permissions.microphone === "not-determined" ? "ask" : "open")}>
          {v.session === "macos" && v.permissions.microphone === "not-determined" ? w.t("voiceAllow") : w.t("voiceOpenSettings")}
        </button>
      ),
    });
  const toggle = v.mode.kind === "toggle";
  steps.push({ title: toggle ? w.t("voiceSetupRun") : w.t("voiceSetupPress", { key: cap || "…" }), ok: !!v.seen.notes });
  return (
    <>
      <h4 className="voice-subhead">{w.t("voiceSetup")}</h4>
      <div className="setcard">
        {steps.map((st, i) => (
          <div key={i} className="setrow">
            <span className="voice-label">
              {i + 1}. {st.title}
            </span>
            <span className="voice-perm">
              <span className={`voice-state${st.ok ? " ok" : " bad"}`}>{st.ok ? (i === steps.length - 1 ? w.t("voiceSetupSeen") : w.t("voiceGranted")) : i === steps.length - 1 ? w.t("voiceSetupNotSeen") : w.t("voiceDenied")}</span>
              {st.action}
            </span>
          </div>
        ))}
        <p className="setnote">{toggle ? w.t("voiceSetupThenToggle", { app }) : w.t("voiceSetupThen", { key: cap || "…", app })}</p>
      </div>
    </>
  );
}
