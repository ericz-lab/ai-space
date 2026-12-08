import { useEffect, useState } from "react";

// The Space's mood (GET /api/pets/mood, docs/app-spec.md#space-mood), read by one loop the page
// shares: the desk pet asks for it every 30 seconds, the launcher's agent tiles every few seconds
// for their rings (docs/panel.md#agent-state); the loop reads at the shortest interval asked, only
// while the page is visible, and again as soon as it is shown.

/** The Space's mood as GET /api/pets/mood answers it. */
export type SpaceMood = {
  ok: boolean;
  state: "working" | "waiting" | "error" | "done" | "idle" | "sleep";
  reason?: string;
  move: "roam" | "stay";
  say?: Record<string, string>;
  open?: { kind: "chat"; agent: string } | { kind: "inbox" };
  /** Each agent of this machine with a turn running (`<app>/<agent>`): `working`, or `waiting` on the person. Absent from an older Space. */
  agents?: Record<string, string>;
};

/** The ring an agent's tile shows. */
export type AgentRing = "working" | "waiting";

/**
 * An agent's ring from the mood: its own state there, or none. The mood holds this machine's turns
 * only, so a peer's agent (one with `peer`) has none; anything but the two states is none too.
 */
export function agentRing(mood: Pick<SpaceMood, "agents"> | null, agent: { id: string; peer?: string | null }): AgentRing | undefined {
  if (!mood?.agents || agent.peer) return undefined;
  const s = mood.agents[agent.id];
  return s === "working" || s === "waiting" ? s : undefined;
}

type Reader = { every: number; set: (m: SpaceMood | null) => void };
const readers = new Set<Reader>();
let last: { at: number; mood: SpaceMood | null } | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let reading = false;
let listening = false;

const visible = () => document.visibilityState === "visible";

function plan() {
  clearTimeout(timer);
  timer = undefined;
  if (!readers.size || !visible()) return;
  const every = Math.min(...[...readers].map((r) => r.every));
  timer = setTimeout(read, Math.max(0, (last?.at ?? 0) + every - Date.now()));
}

function read() {
  clearTimeout(timer);
  if (reading || !readers.size || !visible()) return;
  reading = true;
  void fetch("/api/pets/mood")
    .then((r) => r.json())
    .then((j: SpaceMood) => (j.ok ? j : null))
    .catch(() => null)
    .then((mood) => {
      reading = false;
      last = { at: Date.now(), mood };
      for (const r of readers) r.set(mood);
      plan();
    });
}

/** The Space's mood, read at least every `every` ms while the page is visible; null when off (`every` null), until read, or when it cannot be. */
export function useSpaceMood(every: number | null): SpaceMood | null {
  const [mood, setMood] = useState<SpaceMood | null>(null);
  useEffect(() => {
    if (every === null) {
      setMood(null);
      return;
    }
    if (!listening) {
      listening = true;
      document.addEventListener("visibilitychange", () => (visible() ? read() : plan()));
    }
    const reader: Reader = { every, set: setMood };
    readers.add(reader);
    if (last) setMood(last.mood);
    plan();
    return () => {
      readers.delete(reader);
      plan();
    };
  }, [every]);
  return every === null ? null : mood;
}
