/**
 * Preferences › Floating Ball and Preferences › Desk Pet (src/main/features/floating-ball.ts,
 * desk-pet.ts), drawn as the client's other sections: the panel's Settings cards, rows, switches
 * and menus, the words from core's table where it has them (`floatingBall`, `ballTop`, `deskPet`,
 * `deskPetWhere`, …). What each system cannot do (native Wayland) is said here, not attempted.
 */
import type { BallPrefsView } from "../../main/features/floating-ball.ts";
import type { PetPrefsView } from "../../main/features/desk-pet.ts";
import type { Key } from "../../shared/i18n.ts";
import type { PetPlace, PetSize } from "../../shared/desk-pet.ts";
import type { Section } from "../../shared/floating-ball.ts";
import { space, useShell } from "./bridge.ts";
import "./ornaments.css";

const POSITION: Record<Section, Key> = { keep: "ballTop", assistant: "ballRight", todo: "ballBottom", design: "ballLeft" };

const Svg = ({ children }: { children: React.ReactNode }) => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {children}
  </svg>
);
/** A ball with its dial's four sections around it. */
export const IconBall = () => (
  <Svg>
    <circle cx="8" cy="8" r="6.2" />
    <circle cx="8" cy="8" r="2.4" />
    <path d="M3.6 3.6L6.3 6.3M12.4 3.6L9.7 6.3M3.6 12.4L6.3 9.7M12.4 12.4L9.7 9.7" />
  </Svg>
);
/** A paw. */
export const IconPet = () => (
  <Svg>
    <ellipse cx="8" cy="10.6" rx="3" ry="2.6" />
    <circle cx="3.6" cy="7.2" r="1.3" />
    <circle cx="6.1" cy="4.2" r="1.3" />
    <circle cx="9.9" cy="4.2" r="1.3" />
    <circle cx="12.4" cy="7.2" r="1.3" />
  </Svg>
);

export function FloatingBallPrefs() {
  const { s, w } = useShell();
  const v = s.features.floatingBall as BallPrefsView | undefined;
  if (!v) return null;
  const can = v.support === "full" || v.support === "xwayland";
  const note = v.support === "wayland" ? w.t("ballWayland") : v.support === "none" ? w.t("floatingBallNoDisplay") : v.support === "xwayland" ? w.t("ballXWayland") : undefined;
  // How it stands on this desktop (docs/electron-desktop.md#on-the-desktop).
  const mode = v.support === "full" ? w.t(s.platform === "darwin" ? "ballModeMac" : s.platform === "win32" ? "ballModeWin" : "ballModeX11") : undefined;
  return (
    <>
      <div className="setcard">
        <label className="setrow">
          {w.t("floatingBallShow")}
          <input type="checkbox" role="switch" disabled={!can} checked={can && v.enabled} onChange={() => void space.invoke("floatingBall.set", { enabled: !v.enabled })} />
        </label>
        <p className="setnote">{w.t("floatingBallHint")}</p>
        {mode && <p className="setnote">{mode}</p>}
        {note && <p className="setnote ornament-warn">{note}</p>}
      </div>
      <p className="setnote dk-lead ornament-subhead">{v.space ? w.t("ballSectionsFor", { name: v.space.name }) : w.t("ballNoSpace")}</p>
      {v.space && v.sections.length > 0 && (
        <div className="setcard">
          {v.sections.map((x) => (
            <label key={x.section} className="setrow">
              {w.t(POSITION[x.section])}
              <select className="setselect" value={x.value} onChange={(e) => void space.invoke("floatingBall.set", { space: v.space!.id, section: x.section, value: e.target.value })}>
                {x.choices.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
          ))}
          <p className="setnote">{w.t("ballHubDrop")}</p>
        </div>
      )}
    </>
  );
}

export function DeskPetPrefs() {
  const { s, w } = useShell();
  const v = s.features.deskPet as PetPrefsView | undefined;
  if (!v) return null;
  const can = v.support === "full" || v.support === "xwayland";
  const note = v.support === "wayland" ? w.t("petWayland") : v.support === "none" ? w.t("deskPetNoDisplay") : v.support === "xwayland" ? w.t("petXWayland") : undefined;
  const set = (patch: { place?: PetPlace; size?: PetSize }) => void space.invoke("deskPet.set", patch);
  return (
    <>
      <div className="setcard">
        <label className="setrow">
          {w.t("deskPetWhere")}
          <select className="setselect" value={v.place === "desktop" && !can ? "window" : v.place} onChange={(e) => set({ place: e.target.value as PetPlace })}>
            <option value="window">{w.t("deskPetInWindow")}</option>
            <option value="desktop" disabled={!can}>
              {w.t("deskPetOnDesktop")}
            </option>
            <option value="off">{w.t("deskPetOff")}</option>
          </select>
        </label>
        <p className="setnote">{w.t("deskPetHint")}</p>
        <p className="setnote">{w.t("deskPetWindowNote")}</p>
        {note && <p className="setnote ornament-warn">{note}</p>}
      </div>
      <div className="setcard">
        <label className="setrow">
          {w.t("deskPetSize")}
          <select className="setselect" value={v.size} disabled={v.place !== "desktop"} onChange={(e) => set({ size: e.target.value as PetSize })}>
            <option value="small">{w.t("petSmall")}</option>
            <option value="medium">{w.t("petMedium")}</option>
            <option value="large">{w.t("petLarge")}</option>
          </select>
        </label>
        <p className="setnote">{w.t("deskPetSizeNote")}</p>
      </div>
    </>
  );
}
