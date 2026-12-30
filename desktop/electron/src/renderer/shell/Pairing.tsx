/**
 * Connecting to a Space by the link of its Settings › Connect a device
 * (docs/electron-desktop.md#a-paired-space): the steps, in the card the link was pasted into (the
 * form of a Space's address, Welcome.tsx), and the card of a Space that does not know this computer
 * any more, which asks for a new link. What happens is src/main/features/pairing.ts's.
 */
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import type { PairingEnd, PairingState } from "../../core/pairing.ts";
import type { Key } from "../../shared/i18n.ts";
import type { PairingView } from "../../shared/pairing.ts";
import type { Connection } from "../../shared/state.ts";
import { space, useShell } from "./bridge.ts";
import { Progress } from "./Progress.tsx";

/** One pairing of the page's: begun by a link, over when the page leaves or `stop`s it. */
export function usePairing() {
  const { s } = useShell();
  const [on, setOn] = useState(false);
  useEffect(() => () => void space.invoke("pairing.stop"), []);
  const view: PairingView = (s.features.pairing as PairingView | null | undefined) ?? { host: "", state: { kind: "connecting" }, retrying: false };
  return {
    view: on ? view : null,
    /** Answers why the text is no such link, or null once it is under way. */
    async start(link: string, as: { name?: string; id?: string } = {}): Promise<Key | null> {
      const r = await space.invoke("pairing.start", link, as);
      if (!r.ok) return r.error.startsWith("pair.") ? (r.error as Key) : "pair.other";
      setOn(true);
      return null;
    },
    stop() {
      setOn(false);
      void space.invoke("pairing.stop");
    },
  };
}

const ENDS: Record<PairingEnd, { title: Key; body: Key }> = {
  refused: { title: "pairRefusedTitle", body: "pairRefusedBody" },
  expired: { title: "pairExpiredTitle", body: "pairExpiredBody" },
  unreachable: { title: "pairUnreachableTitle", body: "pairUnreachableBody" },
  untrusted: { title: "pairUntrustedTitle", body: "pairUntrustedBody" },
  notASpace: { title: "pairNotASpaceTitle", body: "pair.other" },
  notKept: { title: "pairNotKeptTitle", body: "pairNotKeptBody" },
};

const titleOf = (state: PairingState): Key => (state.kind === "connecting" ? "pairConnecting" : state.kind === "allow" ? "pairAllowTitle" : state.kind === "done" ? "pairDone" : ENDS[state.kind].title);

/** Where the pairing stands: its title, its words, and what can be done. The caller's card draws them. */
export function usePairingStep(view: PairingView, onBack: () => void): { title: string; body: ReactNode; actions: ReactNode } {
  const { w } = useShell();
  const { state } = view;
  const again = view.retrying && <p className="setnote">{w.t("pairRetrying")}</p>;
  const button = (key: Key | "cancel", run: () => void, primary = false) => (
    <button type="button" className={`btn2${primary ? " primary" : ""}`} onClick={run}>
      {key === "cancel" ? w.p("common.cancel") : w.t(key)}
    </button>
  );
  const title = w.t(titleOf(state));
  if (state.kind === "connecting" || state.kind === "done")
    return {
      title,
      body: (
        <>
          <p className="setnote dk-pair-host">{view.host}</p>
          <Progress />
          {again}
        </>
      ),
      actions: button("cancel", onBack),
    };
  if (state.kind === "allow")
    return {
      title,
      body: (
        <>
          <p className="setnote">{w.t("pairAllowBody")}</p>
          <output className="dk-pair-number">{state.number}</output>
          {again}
        </>
      ),
      actions: button("cancel", onBack),
    };
  return {
    title,
    body: <p className="setnote">{w.t(ENDS[state.kind].body)}</p>,
    actions:
      state.kind === "unreachable" ? (
        <>
          {button("pairAnother", onBack)}
          {button("tryAgain", () => void space.invoke("pairing.again"), true)}
        </>
      ) : (
        button("pairAnother", onBack, true)
      ),
  };
}

/** The steps in the form's own card. */
export function PairingSteps({ view, onBack }: { view: PairingView; onBack: () => void }) {
  const step = usePairingStep(view, onBack);
  return (
    <div className="setcard dk-welcome-card dk-form" data-pairing={view.state.kind}>
      <div className="dk-welcome-msg" role="status">
        <b>{step.title}</b>
        {step.body}
        <div className="actions">{step.actions}</div>
      </div>
    </div>
  );
}

/** A Space that does not know this computer any more: not a sign-in, which has nothing to sign in with, but a new link. */
export function UnpairedCard({ conn }: { conn: Connection }) {
  const { w } = useShell();
  const pairing = usePairing();
  const [link, setLink] = useState("");
  const [err, setErr] = useState<Key | null>(null);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void pairing.start(link).then(setErr);
  };
  if (pairing.view) return <Steps view={pairing.view} onBack={() => (setLink(""), pairing.stop())} />;
  const title = w.t("unpairedTitle", { name: conn.name });
  return (
    <div className="overlay dk-overlay">
      <form className="modal dk-card" role="dialog" aria-label={title} data-unpaired={conn.id} onSubmit={submit}>
        <h3>{title}</h3>
        <p className="dk-card-body">{w.t("unpairedBody")}</p>
        <div className="field dk-pair-field">
          <label htmlFor="dk-link">{w.t("pairLink")}</label>
          <input id="dk-link" autoFocus value={link} placeholder={w.t("pairLinkPlaceholder")} onChange={(e) => setLink(e.target.value)} spellCheck={false} autoCapitalize="off" autoComplete="off" />
        </div>
        {err && (
          <div className="form-err" role="alert">
            {w.t(err)}
          </div>
        )}
        <div className="actions">
          <button type="submit" className="btn2 primary" disabled={!link.trim()}>
            {w.t("connect")}
          </button>
        </div>
      </form>
    </div>
  );
}

function Steps({ view, onBack }: { view: PairingView; onBack: () => void }) {
  const step = usePairingStep(view, onBack);
  return (
    <div className="overlay dk-overlay">
      <div className="modal dk-card dk-pair-steps" role="dialog" aria-label={step.title} data-pairing={view.state.kind}>
        <h3>{step.title}</h3>
        {step.body}
        <div className="actions">{step.actions}</div>
      </div>
    </div>
  );
}
