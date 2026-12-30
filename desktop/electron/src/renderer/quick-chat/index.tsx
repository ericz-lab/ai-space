/**
 * Quick Chat's page (src/main/features/quick-chat.ts): the web panel's own chat window
 * (src/web/Chat.tsx), whole and unchanged, on the Space's own origin, so its conversations, its
 * model and permission choices, its theme and its words are the panel's. What is the client's:
 *
 * - the window's fit: the page tells the window how tall the chat wants to be (the header and the
 *   field while empty, growing with the replies to 420 px), and quick-chat.css lays the panel's
 *   phone layout of the chat into a 380 px card;
 * - the agent list, opened from the agent's name in the chat's header (⌘J / Ctrl+J), with the other
 *   saved Spaces when there are several, drawn with the panel's sidebar rows;
 * - what the main process hands over: an agent, text for the field (never sent), pictures (given
 *   to the chat as a drop, so the panel's own checks apply);
 * - its keys: ⌘N a new conversation, ⌘O the conversation in the main window.
 */
// The panel page's WebSocket stand-in first (src/renderer/panel/ws-install.ts): the chat runs on the
// same origin, so a socket it opens reaches the Space through the same bridge.
import "../panel/ws-install.ts";
import "../../../../../src/web/styles.css";
import "./quick-chat.css";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { groupAgents, preferredMachine } from "../../../../../src/web/agent-groups.ts";
import { type AgentInfo, type AppInfo, getJson, isImgIcon } from "../../../../../src/web/api.ts";
import { loadAuth } from "../../../../../src/web/Auth.tsx";
import Chat, { type Draft } from "../../../../../src/web/Chat.tsx";
import { LangContext, loadLang, LOCALE, localized, translate } from "../../../../../src/web/i18n.ts";
import { startMath } from "../../../../../src/web/math.ts";
import { markRelColorMath } from "../../../../../src/web/widgets/mono-accent.ts";
import { linkedAgent } from "../../../../../src/web/panel-link.ts";
import { initAppearance } from "../../../../../src/web/theme.ts";
import { IconButton } from "../../../../../src/web/Window.tsx";
import { type Key, t as clientT } from "../../shared/i18n.ts";
import { pickAgent, QUICK_CHAT, type QuickChatBridge, type QuickChatCommand, type QuickChatInfo, type QuickImage } from "../../shared/quick-chat.ts";

declare global {
  interface Window {
    quickChat: QuickChatBridge;
  }
}

const bridge = window.quickChat;
initAppearance();
markRelColorMath();
startMath();

type Problem = "signin" | "unreachable" | "noagents";

const Ava = ({ icon }: { icon?: string }) => (isImgIcon(icon) ? <img src={icon} alt="" /> : <>{icon || "✨"}</>);

/** The pictures handed over, given to the chat's field as a drop (Chat.tsx reads and checks them). */
function dropImages(images: QuickImage[]): void {
  const target = document.querySelector(".chat-input");
  if (!target || !images.length) return;
  const dt = new DataTransfer();
  for (const i of images) {
    const bytes = Uint8Array.from(atob(i.data), (c) => c.charCodeAt(0));
    dt.items.add(new File([bytes], i.name, { type: i.mediaType }));
  }
  target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
}

/** The height the chat wants: its header, the conversation's whole length, the notes and the field. */
function wanted(root: HTMLElement): number {
  const main = root.querySelector<HTMLElement>(".chat-main");
  const card = root.querySelector<HTMLElement>(".chat");
  if (!main || !card) return root.scrollHeight;
  let h = card.offsetHeight - card.clientHeight; // the card's border
  for (const el of Array.from(main.children) as HTMLElement[]) {
    const cs = getComputedStyle(el);
    if (cs.position === "absolute" || cs.position === "fixed" || cs.display === "none") continue;
    h += (el.classList.contains("chat-body") ? el.scrollHeight : el.offsetHeight) + parseFloat(cs.marginTop) + parseFloat(cs.marginBottom);
  }
  const picker = root.querySelector<HTMLElement>(".qc-picker");
  if (picker) h = Math.max(h, picker.offsetTop + picker.scrollHeight + 10);
  return h;
}

function QuickChat() {
  const [lang] = useState(loadLang);
  const [info, setInfo] = useState<QuickChatInfo | null>(null);
  const t = (key: Key, vars?: Record<string, string | number>) => clientT(lang, key, { brand: info?.brand ?? "AI Space", ...vars });
  const [agents, setAgents] = useState<AgentInfo[] | null>(null);
  const [apps, setApps] = useState<AppInfo[]>([]);
  const [agent, setAgent] = useState<AgentInfo | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [picking, setPicking] = useState(false);
  // The list opens under the chat's header.
  const [pickerTop, setPickerTop] = useState(44);
  useLayoutEffect(() => {
    if (!picking) return;
    const head = document.querySelector(".chat-head");
    if (head) setPickerTop(Math.round(head.getBoundingClientRect().bottom) + 4);
  }, [picking]);
  const pending = useRef<QuickChatCommand[]>([]);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    document.documentElement.lang = LOCALE[lang];
  }, [lang]);

  // What the client says, then the Space: signed in, its agents and apps.
  useEffect(() => {
    let live = true;
    void (async () => {
      const i = await bridge.info();
      if (!live || !i) return;
      setInfo(i);
      const auth = await loadAuth();
      if (auth.mode === "builtin" && !auth.signedIn) return live && setProblem("signin");
      try {
        const [a, p] = await Promise.all([getJson<{ agents: AgentInfo[] }>("/api/agents"), getJson<{ apps: AppInfo[] }>("/api/apps").catch(() => ({ apps: [] as AppInfo[] }))]);
        if (!live) return;
        setAgents(a.agents);
        setApps(p.apps);
        const first = pickAgent(a.agents, (ref) => linkedAgent(a.agents, ref), undefined, i.lastAgent);
        setAgent(first);
        if (!first) setProblem("noagents");
      } catch (e) {
        if (live) setProblem(/sign in|401|403/i.test((e as Error).message) ? "signin" : "unreachable");
      }
    })();
    return () => {
      live = false;
    };
  }, []);

  const switchTo = useCallback((a: AgentInfo) => {
    setAgent(a);
    setPicking(false);
    bridge.agent(a.id);
  }, []);

  // A command: its agent first, then the text and the pictures for that agent's field.
  const apply = useCallback(
    (c: QuickChatCommand) => {
      if (!agents) {
        pending.current.push(c);
        return;
      }
      if (c.agent) {
        const a = linkedAgent(agents, c.agent);
        if (a) switchTo(a);
      }
      if (c.text) setDraft((d) => ({ id: (d?.id ?? 0) + 1, text: c.text! }));
      if (c.images?.length) setTimeout(() => dropImages(c.images!), 80);
      setTimeout(() => document.querySelector<HTMLTextAreaElement>(".chat-input textarea")?.focus(), 50);
    },
    [agents, switchTo],
  );
  const applyRef = useRef(apply);
  applyRef.current = apply;
  useEffect(() => bridge.onCommand((c) => applyRef.current(c)), []);
  useEffect(() => {
    if (!agents || !pending.current.length) return;
    const q = pending.current;
    pending.current = [];
    for (const c of q) apply(c);
  }, [agents, apply]);
  useEffect(() => {
    if (info && (agents || problem)) bridge.ready();
  }, [info, agents, problem]);
  useEffect(() => {
    if (agent) bridge.agent(agent.id);
  }, [agent?.id]);

  // The agent's name in the chat's header opens the list; ⌘N and ⌘O as above.
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const el = e.target as HTMLElement | null;
      if (el?.closest(".chat-head .chat-name, .chat-head .chat-ava")) {
        e.preventDefault();
        setPicking((p) => !p);
      } else if (!el?.closest(".qc-picker")) setPicking(false);
    };
    const onKey = (e: KeyboardEvent) => {
      const mod = info?.platform === "darwin" ? e.metaKey : e.ctrlKey;
      if (e.key === "Escape" && picking) {
        e.preventDefault();
        e.stopPropagation();
        setPicking(false);
        return;
      }
      if (!mod || e.shiftKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === "j") setPicking((p) => !p);
      else if (k === "n") document.querySelector<HTMLButtonElement>(".chat-head .chat-narrow:not([aria-pressed])")?.click();
      else if (k === "o") document.querySelector<HTMLAnchorElement>(".chat-head a.icon-btn")?.click();
      else return;
      e.preventDefault();
    };
    document.addEventListener("click", onClick, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("click", onClick, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [info, picking]);

  // The window follows what the chat wants to show.
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    let frame = 0;
    let last = 0;
    const report = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const h = Math.min(QUICK_CHAT.maxHeight, Math.ceil(wanted(root)));
        if (Math.abs(h - last) < 1) return;
        last = h;
        bridge.resize(h);
      });
    };
    const ro = new ResizeObserver(report);
    ro.observe(root);
    const mo = new MutationObserver(() => {
      report();
      for (const el of Array.from(root.querySelectorAll(".chat-main > *, .chat-body > *"))) ro.observe(el);
    });
    mo.observe(root, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["class", "style"] });
    report();
    return () => {
      ro.disconnect();
      mo.disconnect();
      cancelAnimationFrame(frame);
    };
  }, []);

  const groups = useMemo(() => groupAgents(agents ?? []), [agents]);
  const others = (info?.spaces ?? []).filter((s) => s.id.toLowerCase() !== info?.spaceId.toLowerCase());

  return (
    <LangContext.Provider value={lang}>
      <div className="qc" ref={rootRef}>
        {agent && agents ? (
          <Chat open agent={agent} agents={agents} apps={apps} onClose={() => bridge.hide()} onSwitch={switchTo} newTab draft={draft} />
        ) : (
          <div className="overlay qc-overlay">
            <aside className="chat qc-notice" role="dialog" aria-label={t("quickChat")}>
              <div className="chat-main">
                <div className="chat-head">
                  <div className="chat-head-top">
                    <span className="chat-name">
                      <b>{t("quickChat")}</b>
                    </span>
                    <IconButton icon="close" label={translate(lang, "common.close")} onClick={() => bridge.hide()} />
                  </div>
                </div>
                <div className="qc-notice-body">
                  {problem ? <p>{t(problem === "signin" ? "quickChatSignIn" : problem === "unreachable" ? "quickChatUnreachable" : "quickChatNoAgents")}</p> : <p className="qc-dots" aria-label="…" />}
                  {problem && (
                    <button className="btn2" onClick={() => bridge.showMain()}>
                      {t("quickChatOpenWindow")}
                    </button>
                  )}
                </div>
              </div>
            </aside>
          </div>
        )}
        {picking && agents && (
          <div className="qc-picker" style={{ top: pickerTop }} role="listbox" aria-label={t("quickChatChooseAgent")}>
            {others.length > 0 && (
              <>
                <p className="chat-side-head">{t("quickChatSpaces")}</p>
                <button className="chat-side-item on" aria-current="true">
                  <span className="chat-side-title">{info?.spaces.find((s) => s.id.toLowerCase() === info.spaceId.toLowerCase())?.name}</span>
                </button>
                {others.map((s) => (
                  <button key={s.id} className="chat-side-item" onClick={() => bridge.space(s.id)}>
                    <span className="chat-side-title">{s.name}</span>
                  </button>
                ))}
              </>
            )}
            <p className="chat-side-head">{t("quickChatChooseAgent")}</p>
            {groups.map((g) => {
              const on = !!agent && g.machines.some((m) => m.id === agent.id);
              const shown = localized(lang, g.primary);
              return (
                <button key={g.key} role="option" aria-selected={on} className={`chat-side-item${on ? " on" : ""}`} onClick={() => switchTo(on && agent ? agent : preferredMachine(g))}>
                  <span className="chat-side-ava">
                    <Ava icon={g.primary.avatar} />
                  </span>
                  <span className="chat-side-title">
                    {shown.title}
                    {shown.description && <small className="qc-picker-sub">{shown.description}</small>}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </LangContext.Provider>
  );
}

createRoot(document.getElementById("root")!).render(<QuickChat />);
