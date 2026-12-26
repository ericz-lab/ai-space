/**
 * Settings › General, the client's version and its updates (src/main/features/update.ts): what is going
 * on in one line, one button for what can be done about it, and the switch for automatic downloads.
 */
import type { FailReason, ManualReason } from "../../core/update.ts";
import type { Key } from "../../shared/i18n.ts";
import { UPDATE_LOADING, type UpdateProblem, type UpdateState, type UpdateView } from "../../shared/update.ts";
import { space, useShell, type Words } from "./bridge.ts";

const WHY: Record<ManualReason, Key> = { image: "updateWhyImage", moved: "updateWhyMoved", tarball: "updateWhyTarball", copy: "updateWhyCopy", folder: "updateWhyFolder", unsigned: "updateWhyUnsigned", signer: "updateWhySigner" };
const FAILED: Record<FailReason, Key> = { start: "updateFailedStart", swap: "updateFailedSwap", installer: "updateFailedInstaller" };
const PROBLEM: Record<UpdateProblem, Key> = { offline: "updateProblemOffline", answer: "updateProblemAnswer", size: "updateProblemSize", sum: "updateProblemSum", room: "updateProblemRoom", unpack: "updateProblemUnpack", signature: "updateProblemSignature", "other-app": "updateProblemOtherApp", start: "updateProblemStart", disk: "updateProblemDisk" };

export function updateLine(t: Words["t"], s: UpdateState): string {
  switch (s.kind) {
    case "off":
      return t(s.why === "source" ? "updateOffSource" : "updateOffBuild");
    case "idle":
      return t("updateIdle");
    case "checking":
      return t("updateChecking");
    case "current":
      return t("updateCurrent");
    case "available":
      return t("updateAvailable", { v: s.version });
    case "downloading":
      return t("updateDownloading", { v: s.version, n: s.percent });
    case "preparing":
      return t("updatePreparing", { v: s.version });
    case "ready":
      return t("updateReady", { v: s.version });
    case "manual":
      return t("updateManual", { v: s.version, why: t(WHY[s.why]) });
    case "failed":
      return t(FAILED[s.why], { v: s.version });
    case "problem":
      return t(PROBLEM[s.why]);
  }
}

type Do = { label: Key; channel: "update.check" | "update.download" | "update.install" | "update.openDownload"; primary?: boolean };
/** The one thing to do about it; none while it is at work, or where the copy never updates. */
export function updateAction(s: UpdateState): Do | null {
  switch (s.kind) {
    case "off":
    case "checking":
    case "downloading":
    case "preparing":
      return null;
    case "available":
      return { label: "updateDownload", channel: "update.download", primary: true };
    case "ready":
      return { label: "updateRestart", channel: "update.install", primary: true };
    case "manual":
      return { label: "updateDownload", channel: "update.openDownload" };
    case "failed":
      return { label: "updateRetry", channel: "update.download" };
    default:
      return { label: "updateCheck", channel: "update.check" };
  }
}

export function UpdatePrefs() {
  const { s, w } = useShell();
  const v = (s.features.update as UpdateView | undefined) ?? UPDATE_LOADING;
  const act = v.held && v.state.kind === "ready" ? null : updateAction(v.state);
  return (
    <div className="setcard" data-client-rows="update">
      <div className="setrow dk-conn">
        <span className="dk-conn-text">
          <b>
            {s.brand} {s.version}
          </b>
          <small className="dk-wrap" role="status" title={v.state.kind === "problem" ? v.state.detail : undefined}>
            {updateLine(w.t, v.state)}
          </small>
        </span>
        {act && (
          <span className="dk-conn-actions">
            <button className={`btn2${act.primary ? " primary" : ""}`} onClick={() => void space.invoke(act.channel)}>
              {w.t(act.label)}
            </button>
          </span>
        )}
      </div>
      {v.state.kind !== "off" && (
        <>
          <label className="setrow">
            {w.t("updateAuto")}
            <input type="checkbox" role="switch" checked={v.auto} onChange={() => void space.invoke("update.setAuto", !v.auto)} />
          </label>
          <p className="setnote">{w.t("updateAutoBody")}</p>
        </>
      )}
    </div>
  );
}
