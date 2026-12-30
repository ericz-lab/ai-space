import { type FormEvent, useCallback, useEffect, useState } from "react";
import type { BackupSettingsView } from "../space/storage/backup/settings.ts";
import { type BackupInfo, getJson, sendJson } from "./api.ts";
import { relTime } from "./format.ts";
import { type Key, useLang } from "./i18n.ts";
import { Loading } from "./States.tsx";
import { useConfirm } from "./Window.tsx";

/**
 * Settings → Backups (docs/backup.md#settings): where the daily snapshots go. A place is tested before
 * it is saved, and used from then on without a restart. Each app's own state is on the Status page.
 */

type Kind = BackupSettingsView["kind"];
type Form = Pick<BackupSettingsView, "kind" | "dir" | "endpoint" | "region" | "bucket" | "prefix"> & { accessKeyId: string; secretAccessKey: string };
type Said = { text: string; tone: "" | "warn" | "err" };

const KINDS: { id: Kind; key: Key }[] = [
  { id: "off", key: "backupSet.kind.off" },
  { id: "s3", key: "backupSet.kind.s3" },
  { id: "dir", key: "backupSet.kind.dir" },
];

export const formOf = (v: BackupSettingsView): Form => ({ kind: v.kind, dir: v.dir, endpoint: v.endpoint, region: v.region, bucket: v.bucket, prefix: v.prefix, accessKeyId: "", secretAccessKey: "" });

/** What of the form is sent: only the chosen kind's fields. */
export function bodyOf(f: Form): Record<string, string> {
  if (f.kind === "off") return { kind: "off" };
  if (f.kind === "dir") return { kind: "dir", dir: f.dir.trim() };
  const { dir: _, ...s3 } = f;
  return s3;
}

/** Whether there is enough to try: a directory, or a bucket with keys typed or kept. */
export const isComplete = (f: Form, hasKey: boolean): boolean => f.kind === "off" || (f.kind === "dir" ? !!f.dir.trim() : !!f.bucket.trim() && (f.accessKeyId.trim() ? !!f.secretAccessKey.trim() : hasKey && !f.secretAccessKey.trim()));

/** Whether the form asks for something else than what is in force. */
export const isChanged = (f: Form, v: BackupSettingsView): boolean => JSON.stringify(bodyOf(f)) !== JSON.stringify(bodyOf(formOf(v)));

export default function BackupSettings() {
  const { lang, t } = useLang();
  const [view, setView] = useState<BackupSettingsView | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [apps, setApps] = useState<BackupInfo[]>([]);
  const [unread, setUnread] = useState("");
  const [busy, setBusy] = useState<"" | "test" | "save" | "run">("");
  const [said, setSaid] = useState<Said | null>(null);
  const { ask, dialog } = useConfirm();

  const load = useCallback(async () => {
    const [v, b] = await Promise.all([getJson<BackupSettingsView>("/api/backups/settings"), getJson<{ backups: BackupInfo[] }>("/api/backups").catch(() => ({ backups: [] }))]);
    setView(v);
    setForm((f) => f ?? formOf(v));
    setApps(b.backups || []);
  }, []);
  useEffect(() => {
    load().catch((e) => setUnread((e as Error).message));
  }, [load]);
  const pending = view?.pending ?? 0;
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(() => void load().catch(() => {}), 2000);
    return () => clearInterval(timer);
  }, [pending > 0, load]);

  if (!view || !form) return <div className="setcard">{unread ? <p className="setnote err" role="alert">{t("common.loadFailed", { error: unread })}</p> : <Loading small />}</div>;

  const set = (patch: Partial<Form>) => {
    setForm({ ...form, ...patch });
    setSaid(null);
  };
  const act = async (what: "test" | "save" | "run", work: () => Promise<Said | null>) => {
    setBusy(what);
    setSaid(null);
    try {
      setSaid(await work());
    } catch (e) {
      setSaid({ text: t(what === "run" ? "backupSet.runFailed" : "backupSet.failed", { error: (e as Error).message }), tone: "err" });
    } finally {
      setBusy("");
    }
  };
  const test = () =>
    act("test", async () => {
      const r = await sendJson<{ sameDisk: boolean }>("POST", "/api/backups/settings/test", bodyOf(form));
      return r.sameDisk ? { text: t("backupSet.testedSameDisk"), tone: "warn" } : { text: t("backupSet.tested"), tone: "" };
    });
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (form.kind === "off" && !(await ask({ title: t("backupSet.offTitle"), body: t("backupSet.offBody"), confirmLabel: t("backupSet.offConfirm"), danger: true }))) return;
    await act("save", async () => {
      const v = await sendJson<BackupSettingsView>("PUT", "/api/backups/settings", bodyOf(form));
      setView(v);
      setForm(formOf(v));
      await load().catch(() => {});
      return { text: t(v.kind === "off" ? "backupSet.savedOff" : "backupSet.saved"), tone: "" };
    });
  };
  const run = () =>
    act("run", async () => {
      await sendJson("POST", "/api/backups/run");
      await load();
      return null;
    });

  const text = (k: Exclude<keyof Form, "kind">, label: Key, more: { placeholder?: string; type?: string } = {}) => (
    <label className="gw-field">
      {t(label)}
      <input className="field" value={form[k]} disabled={locked} onChange={(e) => set({ [k]: e.target.value })} autoCapitalize="none" autoComplete="off" spellCheck={false} {...more} />
    </label>
  );
  const locked = view.fixed.length > 0;
  const changed = isChanged(form, view);
  const ready = !busy && !locked && isComplete(form, view.hasKey);
  const live = apps.filter((a) => !a.retired);
  const good = live.filter((a) => a.lastOkAt !== undefined);
  const last = Math.max(0, ...good.map((a) => a.lastOkAt!));
  const kept = view.hasKey ? (view.keyLast4 ? t("backupSet.keyKept", { end: view.keyLast4 }) : t("backupSet.keyKeptPlain")) : "";
  return (
    <>
      <div className="setcard">
        <p className="setnote hook-intro">{t(view.kind === "off" ? "backupSet.introOff" : "backupSet.intro")}</p>
        {view.target && (
          <>
            <div className="setrow">
              <span>
                {t("backupSet.now")}
                <small className="setsub">{view.kind === "dir" ? view.dir : view.target}</small>
              </span>
            </div>
            <div className="setrow" role="status">
              <span>
                {t("backupSet.apps", { n: good.length, all: live.length })}
                <small className="setsub">{pending ? t("backupSet.running", { n: pending }) : last ? t("backupSet.last", { time: relTime(last, lang) }) : t("settings.noBackups")}</small>
              </span>
              <button type="button" className="btn2 sm" disabled={!!busy || pending > 0} onClick={() => void run()}>{t("backupSet.run")}</button>
            </div>
          </>
        )}
        {view.target && view.sameDisk && <p className="setnote warn">{t("backupSet.sameDisk")}</p>}
        {view.missing.length > 0 && <p className="setnote warn">{t("backupSet.missing", { tools: view.missing.join(", ") })}</p>}
      </div>
      <form className="setcard" onSubmit={(e) => void save(e)}>
        <p className="sethead">{t("backupSet.where")}</p>
        <div className="hook-form">
          <label className="gw-field">
            {t("backupSet.kind")}
            <select className="setselect" value={form.kind} disabled={locked} onChange={(e) => set({ kind: KINDS.find((k) => k.id === e.target.value)?.id ?? form.kind })}>
              {KINDS.map((k) => <option key={k.id} value={k.id}>{t(k.key)}</option>)}
            </select>
          </label>
          {form.kind === "s3" && (
            <>
              {text("endpoint", "backupSet.endpoint", { placeholder: "https://<account>.r2.cloudflarestorage.com" })}
              {text("bucket", "backupSet.bucket")}
              {text("accessKeyId", "backupSet.keyId", { placeholder: kept })}
              {text("secretAccessKey", "backupSet.secret", { type: "password", placeholder: view.hasKey ? t("backupSet.keyKeptPlain") : "" })}
              {text("prefix", "backupSet.prefix")}
              {text("region", "backupSet.region", { placeholder: "auto" })}
              <p className="setnote">{t("backupSet.s3Help")}</p>
            </>
          )}
          {form.kind === "dir" && (
            <>
              {text("dir", "backupSet.dir", { placeholder: "/Volumes/Backup/ai-space" })}
              <p className="setnote">{t("backupSet.dirHelp")}</p>
            </>
          )}
          {locked && <p className="setnote warn">{t("backupSet.fixed", { names: view.fixed.join(", ") })}</p>}
          {!locked && changed && view.kind !== "off" && form.kind !== "off" && <p className="setnote">{t("backupSet.moveNote")}</p>}
        </div>
        {said && <p className={`setnote ${said.tone}`} role={said.tone === "err" ? "alert" : "status"}>{said.text}</p>}
        <div className="setbtns">
          {form.kind !== "off" && <button type="button" className="btn2" disabled={!ready} onClick={() => void test()}>{t(busy === "test" ? "backupSet.testing" : "backupSet.test")}</button>}
          <button type="submit" className="btn2 primary" disabled={!ready || !changed}>{t(busy === "save" ? "backupSet.saving" : "common.save")}</button>
        </div>
      </form>
      {dialog}
    </>
  );
}
