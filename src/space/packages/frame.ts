/**
 * The gateway's side of an application frame in the shell (docs/app-packages.md#in-a-frame): who may embed it, the
 * cookie its session lives in, the headers its answers carry and the two pages of the gateway's own it can show.
 */
import { randomBytes } from "node:crypto";
import { LOOPBACK_IP, hostName } from "../auth/hosts.ts";
import { FRAME_PATH, type FrameState, frameMessage } from "./frame-protocol.ts";
import { sha256 } from "./pack.ts";

/** A framed session's cookie starts with this; `__Host-` keeps another host of the domain from setting one. */
const FRAME_COOKIE = "__Host-space-package-frame-";
/**
 * And with this on this machine's own names, which are plain http. A phone's WebView (133, measured) takes a `Secure` and
 * `Partitioned` cookie from `*.localhost` but refuses the prefix there, and no app could be shown in the shell.
 */
const LOCAL_FRAME_COOKIE = "__space-package-frame-";
/** `host`: the app's, as a Host header has it. */
const prefixAt = (host: string) => (onThisMachine(hostName(host)) ? LOCAL_FRAME_COOKIE : FRAME_COOKIE);
/** Whether a cookie of this name is a framed session's, on any origin. */
export const isFrameCookie = (name: string) => name.startsWith(FRAME_COOKIE) || name.startsWith(LOCAL_FRAME_COOKIE);

/**
 * An origin that may embed an application: https, or http on this machine, written as a browser writes it. Checked
 * wherever one comes in (a Host header, another Space's request, a cookie), since it goes into a policy header.
 */
export function frameOrigin(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length > 300 || !/^https?:\/\/[a-z0-9.-]+(?::\d+)?$/.test(raw) || !URL.canParse(raw)) return undefined;
  const u = new URL(raw);
  return u.origin === raw && (u.protocol === "https:" || onThisMachine(u.hostname)) ? raw : undefined;
}
const onThisMachine = (name: string) => name === "localhost" || name.endsWith(".localhost") || LOOPBACK_IP.test(name);

/**
 * The panel page that asks for a frame, by its origin; undefined for any other request. The browser vouches for it: only
 * the panel's own page is `same-origin` with the panel's route, and `iframe` rules out a tab. The scheme is not in the
 * request behind a tunnel, but a browser sends these headers only to https and to this machine's own names.
 */
export function embedderOf(req: Request): string | undefined {
  const h = req.headers, host = h.get("host") ?? "";
  if (h.get("sec-fetch-site") !== "same-origin" || h.get("sec-fetch-dest") !== "iframe") return undefined;
  const https = !onThisMachine(hostName(host)) || new URL(req.url).protocol === "https:" || h.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https";
  const raw = `${https ? "https" : "http"}://${host.toLowerCase()}`;
  return URL.canParse(raw) ? frameOrigin(new URL(raw).origin) : undefined;
}

/** A frame's document, not a tab's. */
export const framedPage = (req: Request) => req.headers.get("sec-fetch-mode") === "navigate" && ["iframe", "frame", "embed", "object"].includes(req.headers.get("sec-fetch-dest") ?? "");

/**
 * Whether the app's own page made this request. A framed session counts for nothing else: its cookie may be
 * `SameSite=None`, so a request another page started has to be told apart here, a navigation too.
 */
export const fromOwnPage = (req: Request, origin: string) => {
  const from = req.headers.get("origin");
  return from ? from === origin : req.headers.get("sec-fetch-site") === "same-origin";
};

/**
 * The cookie of a framed session on the app's `host`, one per embedder, so two panels of one domain do not end each other's. It names the
 * embedder, which the page that says the session ended needs when the gateway has forgotten everything else.
 * `sameSite`: the browser found the panel and the app on one site. Else only `None` reaches the frame, and `Partitioned`
 * keeps it under that panel's site.
 */
export function frameCookie(token: string, host: string, embedder: string, sameSite: boolean): string {
  return `${prefixAt(host)}${sha256(new TextEncoder().encode(embedder)).slice(0, 12)}=${token}.${Buffer.from(embedder).toString("base64url")}; HttpOnly; Secure; Path=/; ${sameSite ? "SameSite=Strict" : "SameSite=None; Partitioned"}`;
}
/** The framed sessions a request names, live or not. */
export function frameCookies(req: Request): { token: string; embedder: string }[] {
  const prefix = prefixAt(req.headers.get("host") ?? "");
  return (req.headers.get("cookie") ?? "").split(";").flatMap((raw) => {
    const part = raw.trim();
    const [, token, named] = (part.startsWith(prefix) && /^[0-9a-f]{12}=([\w-]+)\.([\w-]+)$/.exec(part.slice(prefix.length))) || [];
    const embedder = named && frameOrigin(Buffer.from(named, "base64url").toString());
    return token && embedder ? [{ token, embedder }] : [];
  });
}

/**
 * Lets a framed session's answer show inside its embedders and nowhere else. The app's own word on framing
 * (`X-Frame-Options`, `frame-ancestors`) is taken out: written for a tab, it would refuse the shell; the rest of its policy stays.
 */
export function framedHeaders(headers: Headers, embedders: string[]): void {
  const own = (headers.get("content-security-policy") ?? "").split(",")
    .map((policy) => policy.split(";").filter((d) => d.trim() && !/^\s*frame-ancestors(\s|$)/i.test(d)).join(";").trim()).filter(Boolean);
  headers.delete("x-frame-options");
  headers.set("content-security-policy", [...own, `frame-ancestors 'self' ${embedders.join(" ")}`].join(", "));
}

const inScript = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");
/** A page of the gateway's own in the frame: its script may tell `embedders` one thing, and ask this origin alone. */
function page(status: number, body: string, script: string, embedders: string[], headers: Record<string, string> = {}): Response {
  const nonce = randomBytes(16).toString("base64");
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>Application</title>${body}<script nonce="${nonce}">const tell = (m) => { for (const to of ${inScript(embedders)}) parent.postMessage(m, to); };
${script}</script>`, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors ${embedders.join(" ")}`,
      "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", ...headers,
    },
  });
}
const say = (state: FrameState) => `tell(${inScript(frameMessage(state))})`;

/**
 * Two drawn frames, or 100 ms where none are drawn (a card below the fold). Chrome (159, measured) may never paint a
 * cross-site frame whose page leaves before its first paint: the app then runs, answers clicks and stays blank.
 */
const AFTER_PAINT = "Promise.race([new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))), new Promise((r) => setTimeout(r, 100))])";

/**
 * A framed ticket's page: it looks whether the browser kept the cookie, tells the panel, and goes on to the app's page in
 * place of itself, so the panel's Back button does not lead to a spent ticket. A renewal (`FRAME_PATH`) ends here.
 */
export function framedTicketPage(path: string, embedder: string, cookie: string): Response {
  return page(200, "", `fetch(${inScript(FRAME_PATH)}, { cache: "no-store" }).then((r) => r.status === 204, () => false).then((kept) => {
  if (!kept) return ${say("blocked")};
  ${say("ready")};${path.split("?")[0] === FRAME_PATH ? "" : `\n  ${AFTER_PAINT}.then(() => location.replace(${inScript(path)}));`}
});`, [embedder], { "set-cookie": cookie });
}

/** The 401 of a frame whose session is over: it asks the panel, by the origins its cookies name, for a new one at this address. */
export function framedEndedPage(embedders: string[]): Response {
  return page(401, "<p>Open this application from Space</p>", `tell({ ...${inScript(frameMessage("ended"))}, path: location.pathname + location.search });`, embedders);
}
