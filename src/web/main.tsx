import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { startDeviceUsage } from "./device-usage.ts";
import MicNotice from "./MicNotice.tsx";
import { startInterface } from "./shell/interface-data.ts";
import ShellPage from "./shell/ShellPage.tsx";
import { type AuthState, SignIn, loadAuth, safeNext, watchSignOut } from "./Auth.tsx";
import { FRONT } from "./front.ts";
import { backInPlace, gate } from "./gate.ts";
import { later } from "./later.tsx";
import { LOCALE, LangContext, STORAGE_KEY as LANG_KEY, loadLang } from "./i18n.ts";
import { startMath } from "./math.ts";
import { markRelColorMath } from "./widgets/mono-accent.ts";
import { initAppearance } from "./theme.ts";

/** The old panel, which few open: the shell does not wait for it. */
const App = later(() => import("./App.tsx"));

// The saved appearance is applied before the first render; index.html's inline script has
// already painted it from the boot record, so this confirms it and starts listening.
initAppearance();
// In the shell the Space's own look and layout go over it (docs/interface.md).
if (FRONT === "shell") startInterface();
// Before the first render too, so a mono card never shows the fallback mark first.
markRelColorMath();
startMath();
watchSignOut();
backInPlace();

/** The root owns the page language (saved preference, else the browser's) and provides it; see docs/i18n.md. */
function Root() {
  const [lang, setLang] = useState(loadLang);
  // Under SPACE_AUTH=builtin the panel waits for a session (docs/auth.md#the-panel); an expired one
  // opens the sign-in card over the page, so what is open stays open.
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [expired, setExpired] = useState(gate.shut === "card");
  const ready = auth !== null && (auth.mode === "external" || auth.signedIn === true);
  useEffect(() => {
    void loadAuth().then(setAuth);
    return gate.watch((shut) => setExpired(shut === "card"));
  }, []);
  useEffect(() => (ready ? startDeviceUsage() : undefined), [ready]);
  // Saved elsewhere (another tab, or the desktop client): taken at once, as the appearance is.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === LANG_KEY || e.key === null) setLang(loadLang());
    };
    window.addEventListener("storage", onStorage);
    // Or between the first drawing and now, as the client does while the page loads.
    setLang(loadLang());
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  useEffect(() => {
    document.documentElement.lang = LOCALE[lang];
  }, [lang]);
  const signedIn = () => {
    const next = safeNext(location.search);
    // The Server's redirect names no fragment (it never sees one), so the browser left it on this address.
    if (next) return location.assign(next.includes("#") ? next : next + location.hash);
    gate.opened();
    setAuth((a) => (a ? { ...a, signedIn: true } : a));
  };
  return (
    <LangContext.Provider value={lang}>
      {ready && (FRONT === "shell" ? <ShellPage onLang={setLang} /> : <App onLang={setLang} />)}
      <MicNotice />
      {auth && auth.mode === "builtin" && (!auth.signedIn || expired) && <SignIn state={auth} onSignedIn={signedIn} />}
    </LangContext.Provider>
  );
}

createRoot(document.getElementById("root")!).render(<Root />);
