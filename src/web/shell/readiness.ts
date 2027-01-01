import { useEffect, useRef, useState } from "react";
import type { Readiness, ReadinessAnswer, ReadinessCli } from "../../space/model/readiness.ts";
import { getJson, sendJson } from "../api.ts";
import type { Key } from "../i18n.ts";
import { INSTALL } from "../CliInstall.tsx";
import { SIGN_IN } from "../CliSignIn.tsx";
import { pollWhileVisible } from "../poll.ts";

/**
 * Whether the machine a conversation begins on can answer (docs/model-machines.md#readiness), read by the
 * start page: what is missing is said before the first message, and only certainty holds one back.
 */

/** How often a machine that is still being looked at is asked, and how many times. */
const SOON_MS = 2000;
const SOON_TIMES = 15;
/** While nothing answers, what someone did about it elsewhere shows by itself. */
const HELD_MS = 15_000;
/** A person back from signing in is looked at again at once, not at every glance. */
const BACK_MS = 4000;

export type ReadinessNow = {
  /** This Space's own name. */
  space: string;
  /** Undefined until it was read, and for a Space too old to say. */
  now: Readiness | undefined;
  checking: boolean;
  /** Why the last check did not go through. */
  failed: string;
  /** Read what is known; undefined when it could not be read. */
  read: () => Promise<Readiness | undefined>;
  /** Have the machine look again, then read. */
  recheck: () => Promise<Readiness | undefined>;
  /** Have this Space run a CLI that is signed in here, by its runtime kind, then read. */
  use: (kind: string) => Promise<Readiness | undefined>;
};

export function useReadiness(machine: string | null): ReadinessNow {
  const [answer, setAnswer] = useState<ReadinessAnswer | null>(null);
  const [checking, setChecking] = useState(false);
  const [failed, setFailed] = useState("");
  const of = (a: ReadinessAnswer | null) => a?.machines.find((m) => m.machine === (machine ?? ""));
  const now = of(answer);
  const read = () =>
    getJson<ReadinessAnswer>("/api/model/readiness").then(
      (a) => (setAnswer(a), of(a)),
      () => undefined,
    );
  const looked = useRef(0);
  const look = async (ask: () => Promise<Readiness | undefined>) => {
    looked.current = Date.now();
    setChecking(true);
    setFailed("");
    try {
      return await ask();
    } catch (e) {
      setFailed((e as Error).message);
      return undefined;
    } finally {
      setChecking(false);
    }
  };
  const recheck = () =>
    look(async () => {
      const a = await sendJson<ReadinessAnswer>("POST", "/api/model/readiness", { machine: machine ?? "" });
      setAnswer(a);
      return of(a);
    });
  const use = (kind: string) => look(() => sendJson("POST", "/api/model/runtimes", { kind }).then(read));
  useEffect(() => void read(), [machine]);
  const unknown = now?.state === "unknown" && !machine;
  useEffect(() => {
    if (!unknown) return;
    let left = SOON_TIMES;
    const stop = pollWhileVisible(() => (left-- > 0 ? read() : stop()), SOON_MS);
    return stop;
  }, [unknown]);
  const held = now?.canSend === false;
  useEffect(() => {
    if (!held) return;
    const stop = pollWhileVisible(read, HELD_MS);
    const back = () => void (Date.now() - looked.current > BACK_MS && recheck());
    addEventListener("focus", back);
    return () => {
      stop();
      removeEventListener("focus", back);
    };
  }, [held, machine]);
  return { space: answer?.name ?? "", now, checking, failed, read, recheck, use };
}

/** One way to an answer, as the card lists it. `act`: what its button does; absent, there is nothing to do from here. */
export type SetupRow = {
  key: string;
  /** The vendor whose mark it carries; absent: a key's. */
  mark?: string;
  name?: string;
  title?: Key;
  says: Key;
  /** What `says` names. */
  vars?: Record<string, string>;
  act?: { kind: "command"; label: Key; name: string; command: string; /** The runtime kind a sign-in from here works for. */ signIn?: string } | { kind: "page"; label: Key; href: string } | { kind: "install"; label: Key; runtime: string; } | { kind: "settings"; label: Key; section: "gateway" } | { kind: "use"; label: Key; runtime: string } | { kind: "others"; label: Key };
};

/** The agent CLIs whose account a person is likely to have, the likelier first, and the others by the name they go by. */
const CLIS: Record<string, { mark: string; name: string; account?: string; title?: Key; uses?: Key; login?: string }> = {
  claude: { mark: "anthropic", name: "Claude Code", account: "Claude", title: "talk.setup.claudeAccount", uses: "talk.setup.claudeUses", login: "claude auth login" },
  codex: { mark: "openai", name: "Codex", account: "ChatGPT", title: "talk.setup.codexAccount", uses: "talk.setup.codexUses", login: "codex login" },
  // Its key or account is set in the harness itself.
  dsh: { mark: "deepseek", name: "DeepSeek Harness" },
  agy: { mark: "gemini", name: "Antigravity", login: "agy" },
};

/** One that is here, while runtimes.yaml names another path for it: said, and offered beside those. */
function misplacedRow(c: ReadinessCli, login?: string): SetupRow[] {
  const { mark, name, account } = CLIS[c.cli]!;
  const vars = { names: c.misplaced!.join(", ") };
  if (c.signedIn !== false) return [{ key: c.cli, mark, name, says: "talk.setup.misplaced", vars, act: { kind: "use", label: "talk.setup.use", runtime: c.kind } }];
  if (!login) return [{ key: c.cli, mark, name, says: "talk.setup.ownSignIn" }];
  return [{ key: c.cli, mark, name, says: "talk.setup.misplacedOut", vars, act: { kind: "command", label: "talk.setup.signInTo", name: account ?? name, command: login, ...(SIGN_IN[c.kind] ? { signIn: c.kind } : {}) } }];
}

/** The row of one CLI: signed in and unused, there and signed out, or to be installed. None for a lesser one that is not there. */
function cliRow(c: ReadinessCli, r: Readiness): SetupRow[] {
  const known = CLIS[c.cli];
  if (!known) return [];
  const { mark, name } = known;
  if (c.installed && c.misplaced) return misplacedRow(c, known.login);
  // Not known: a CLI may answer with a key or an address of its own (runtimes/own-access.ts).
  if (c.installed && c.signedIn === undefined) return c.configured ? [] : [{ key: c.cli, mark, name, says: "talk.setup.unusedOwn", act: { kind: "use", label: "talk.setup.use", runtime: c.kind } }];
  if (c.installed && c.signedIn) return c.configured ? [] : [{ key: c.cli, mark, name, says: "talk.setup.unused", act: { kind: "use", label: "talk.setup.use", runtime: c.kind } }];
  if (c.installed && !known.login) return [{ key: c.cli, mark, name, says: "talk.setup.ownSignIn" }];
  if (c.installed && known.login) return [{ key: c.cli, mark, name, says: "talk.setup.signedOut", act: { kind: "command", label: "talk.setup.signInTo", name: known.account ?? name, command: known.login, ...(SIGN_IN[c.kind] ? { signIn: c.kind } : {}) } }];
  const from = INSTALL[c.kind];
  if (!known.title || !known.uses || !from) return [];
  // An older peer's gateway models run in a Claude Code nobody signed in to. A peer's is installed on the peer.
  const signIn = r.state !== "needs-claude";
  const act: SetupRow["act"] = r.machine ? { kind: "page", label: "talk.setup.install", href: from.page } : { kind: "install", label: signIn ? "talk.setup.installSignIn" : "talk.setup.installOnly", runtime: c.kind };
  // There it is a program to install, not an account to have.
  if (!signIn && c.cli === "claude") return [{ key: c.cli, mark, name, says: "talk.setup.claudeRuns", act }];
  return [{ key: c.cli, mark, title: known.title, says: known.uses, act }];
}

/** What works at once, then what a button here helps with, then what is to be installed. */
const rank = (c: ReadinessCli) => (c.installed && c.signedIn !== false ? 0 : !c.installed ? 2 : CLIS[c.cli]?.login ? 1 : 3);

/**
 * What the card offers, the best first. `others`: a refused key's card was asked for the other ways. What is
 * there and wants a sign-in comes first, then the key, for which nothing is installed, then what a subscription needs installed.
 */
export function setupRows(r: Readiness, others: boolean): SetupRow[] {
  const refused = r.refused.map((p): SetupRow => ({ key: p.provider, mark: p.provider, name: p.vendor, says: "talk.setup.refused", act: { kind: "settings", label: "talk.setup.changeKey", section: "gateway" } }));
  if (r.state === "key-refused" && !others) return [...refused, { key: "others", title: "talk.setup.other", says: "talk.setup.otherSays", act: { kind: "others", label: "talk.setup.otherShow" } }];
  const order = Object.keys(CLIS);
  const sorted = [...r.clis].sort((a, b) => rank(a) - rank(b) || order.indexOf(a.cli) - order.indexOf(b.cli));
  const rowsOf = (of: ReadinessCli[]) => of.flatMap((c) => cliRow(c, r));
  const clis = rowsOf(sorted);
  if (r.state === "needs-claude") return clis.filter((c) => c.key === "claude" || c.act?.kind !== "install" && c.act?.kind !== "page").sort((a, b) => Number(b.key === "claude") - Number(a.key === "claude"));
  return [...(r.state === "key-refused" ? refused : []), ...rowsOf(sorted.filter((c) => rank(c) < 2)), { key: "key", title: "talk.setup.keyRow", says: "talk.setup.keyVendors", act: { kind: "settings", label: "talk.setup.enterKey", section: "gateway" } }, ...rowsOf(sorted.filter((c) => rank(c) >= 2))];
}

/** The card's title and the line under it. `there`: the conversation runs on a computer other than the one in front of the person. */
export function setupWords(r: Readiness, there: boolean): { title: Key; says: Key } {
  if (r.state === "key-refused") return { title: "talk.setup.key", says: "talk.setup.keySays" };
  if (there) return { title: "talk.setup.there", says: "talk.setup.thereSays" };
  if (r.state === "needs-claude") return { title: "talk.setup.claude", says: "talk.setup.claudeSays" };
  // One that is signed in to in itself, and nothing else here: the card is about connecting one.
  if (r.state === "signed-out" && r.clis.some((c) => c.installed && CLIS[c.cli]?.login)) return { title: "talk.setup.signIn", says: "talk.setup.signInSays" };
  return { title: "talk.setup.connect", says: "talk.setup.connectSays" };
}
