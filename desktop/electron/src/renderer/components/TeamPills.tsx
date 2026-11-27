import { useEffect, useRef, useState } from "react";
import type { Key } from "../../shared/i18n.ts";
import { modelGroups, modelLabel, modelName, PERMISSIONS, type Permission, runtimeName, type TeamPatch, type TeamView } from "../../shared/team.ts";
import type { Result } from "../../shared/types.ts";
import { bridge, useApp } from "../app-context.ts";
import { problemWords } from "./actions.ts";
import { MenuCheck, PillChevron, Shield } from "./icons.tsx";

/** Closes an open menu on a click outside it or Escape. */
function useDismiss(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && close();
    const key = (e: KeyboardEvent) => e.key === "Escape" && close();
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  }, [open]);
  return ref;
}

/** The Director's permission and model as two pills in the composer (thread-menu-*.html), from `/api/team`. */
export function useTeam() {
  const [team, setTeam] = useState<TeamView | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    void bridge()
      .team.get()
      .then((r) => live && setTeam(r.ok ? r.data : null));
    return () => {
      live = false;
    };
  }, []);
  const set = async (patch: TeamPatch): Promise<Result<TeamView>> => {
    const r = await bridge().team.set(patch);
    if (r.ok) setTeam(r.data);
    return r;
  };
  return { team, set };
}

type SetFn = (patch: TeamPatch) => Promise<Result<TeamView>>;

function useChange(set: SetFn, done: () => void) {
  const { t } = useApp();
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async (patch: TeamPatch) => {
    setBusy(true);
    setErr("");
    const r = await set(patch);
    setBusy(false);
    if (r.ok) done();
    else setErr(t("menu.failed", { error: problemWords(r.problem, t) }));
  };
  return { err, busy, run };
}

/** 先问我 / 可以改文件 / 全部放开; 全部放开 asks again inside the menu. Red whenever it is full. */
export function PermissionPill({ value, set }: { value: Permission; set: SetFn }) {
  const { t } = useApp();
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const close = () => {
    setOpen(false);
    setConfirming(false);
  };
  const ref = useDismiss(open, close);
  const change = useChange(set, close);
  const pick = (p: Permission) => {
    if (p === value) return close();
    if (p === "full" && !confirming) return setConfirming(true);
    void change.run({ permission: p });
  };
  return (
    <div className="as-pillwrap" ref={ref}>
      {open && (
        <div className="as-menu" role="menu">
          {PERMISSIONS.map((p) => (
            <div key={p} role="menuitemradio" aria-checked={p === value} className={`as-menu__item${p === value ? " as-menu__item--current" : ""}`} onClick={() => !change.busy && pick(p)}>
              <span className="as-menu__text">
                <span className="as-menu__name">{t(`perm.${p}` as Key)}</span>
                <span className="as-menu__desc">{t(`perm.${p}.desc` as Key)}</span>
                {p === "full" && confirming && (
                  <>
                    <span className="as-menu__note">{t("perm.full.note")}</span>
                    <span className="as-menu__confirm">
                      <button
                        className="as-btn as-btn--sm as-btn--quiet as-btn--danger-text"
                        disabled={change.busy}
                        onClick={(e) => {
                          e.stopPropagation();
                          void change.run({ permission: "full" });
                        }}
                      >
                        {t("perm.full.confirm")}
                      </button>
                      <button
                        className="as-btn as-btn--sm as-btn--quiet"
                        onClick={(e) => {
                          e.stopPropagation();
                          setConfirming(false);
                        }}
                      >
                        {t("action.cancel")}
                      </button>
                    </span>
                  </>
                )}
              </span>
              <MenuCheck on={p === value} />
            </div>
          ))}
          <div className="as-menu__foot">{change.err ? <span className="as-menu__err">{change.err}</span> : t("menu.scope.all")}</div>
        </div>
      )}
      <button className={`as-pill${value === "full" ? " as-pill--danger" : ""}${open ? " as-pill--open" : ""}`} title={t("perm.label")} onClick={() => (open ? close() : setOpen(true))}>
        <Shield />
        {t(`perm.${value}` as Key)}
        <PillChevron />
      </button>
    </div>
  );
}

/** The Director's model, from the Space's own list: the default, then one group per runtime. */
export function ModelPill({ team, set }: { team: TeamView; set: SetFn }) {
  const { t } = useApp();
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  const change = useChange(set, () => setOpen(false));
  const label = modelLabel(team);
  const pick = (model: string | null) => (model === team.model ? setOpen(false) : void change.run({ model }));
  // Only the list the Space gives: nothing to choose from is a plain label, not a menu.
  if (!team.options.length)
    return <span className="as-pill as-pill--plain as-pill--static">{label.kind === "default" ? t("model.default") : label.name}</span>;
  return (
    <div className="as-pillwrap" ref={ref}>
      {open && (
        <div className="as-menu as-menu--right as-menu--scroll" role="menu">
          <div role="menuitemradio" aria-checked={!team.model} className={`as-menu__item as-menu__item--line${!team.model ? " as-menu__item--current" : ""}`} onClick={() => !change.busy && pick(null)}>
            <span className="as-menu__text">
              <span className="as-menu__name">{t("model.default")}</span>
              <span className="as-menu__desc">{t("model.default.desc")}</span>
            </span>
            <MenuCheck on={!team.model} />
          </div>
          <div className="as-menu__sep" />
          {modelGroups(team.options).map((g) => (
            <div key={g.runtime}>
              <div className="as-menu__group">{runtimeName(g.runtime)}</div>
              {g.items.map((o) => {
                const on = o.value === team.model;
                const tier = ["advanced", "intermediate", "junior", "basic"].includes(o.tier) ? t(`tier.${o.tier}` as Key) : "";
                return (
                  <div
                    key={o.value}
                    role="menuitemradio"
                    aria-checked={on}
                    aria-disabled={!!o.unavailable}
                    className={`as-menu__item as-menu__item--line${on ? " as-menu__item--current" : ""}${o.unavailable ? " as-menu__item--off" : ""}`}
                    onClick={() => !o.unavailable && !change.busy && pick(o.value)}
                  >
                    <span className="as-menu__text">
                      <span className="as-menu__name">{modelName(o.model)}</span>
                      <span className="as-menu__desc">{o.unavailable ? t("model.unavailable") : tier}</span>
                    </span>
                    <MenuCheck on={on} />
                  </div>
                );
              })}
            </div>
          ))}
          <div className="as-menu__foot">{change.err ? <span className="as-menu__err">{change.err}</span> : t("menu.scope.new")}</div>
        </div>
      )}
      <button className={`as-pill as-pill--plain${open ? " as-pill--open" : ""}`} title={t("model.label")} onClick={() => setOpen(!open)}>
        {label.kind === "default" ? t("model.default") : label.name}
        <PillChevron />
      </button>
    </div>
  );
}
