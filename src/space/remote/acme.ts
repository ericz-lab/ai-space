import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import { array, decodeValue, object, optional, string } from "../decode.ts";
import { certificateRequest } from "./csr.ts";

/**
 * Gets a certificate from an ACME authority (RFC 8555, Let's Encrypt) by DNS proofs. The private key is made here and
 * never leaves this machine. `prove` puts TXT values at `_acme-challenge.<name>`.
 */

export const LETS_ENCRYPT = "https://acme-v02.api.letsencrypt.org/directory";

const directory = object({ newNonce: string, newAccount: string, newOrder: string });
const order = object({ status: string, authorizations: array(string), finalize: string, certificate: optional(string) });
const authorization = object({ status: string, challenges: array(object({ type: string, url: string, token: optional(string) })) });

export type AcmeOptions = {
  directory?: string;
  /** The account's EC P-256 key (PEM); a new account is made for a key the authority does not know. */
  accountKey: string;
  names: string[];
  prove: (values: string[]) => Promise<void>;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  /** How long between two looks at an answer that is not ready. */
  pollMs?: number;
  /** How long a proof takes to be seen everywhere. */
  settleMs?: number;
  signal?: AbortSignal;
};

export const newKey = (): string => generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "pem", type: "pkcs8" }) as string;

const b64 = (v: string | Buffer) => Buffer.from(v).toString("base64url");

export async function requestCertificate(o: AcmeOptions): Promise<{ key: string; cert: string }> {
  const ask = o.fetch ?? fetch;
  const account = createPrivateKey(o.accountKey);
  const jwk = publicJwk(account);
  const thumbprint = createHash("sha256").update(JSON.stringify(jwk)).digest("base64url");
  const get = async (url: string) => {
    const r = await ask(url, { headers: { "user-agent": "ai-space" }, ...(o.signal ? { signal: o.signal } : {}) });
    if (!r.ok) throw new Error(`the certificate authority answered ${r.status}`);
    return r;
  };
  const dir = decodeValue(await (await get(o.directory ?? LETS_ENCRYPT)).json(), directory, "ACME directory");
  let nonce = "", kid = "";
  const post = async (url: string, payload: unknown, again = true): Promise<Response> => {
    nonce ||= (await get(dir.newNonce)).headers.get("replay-nonce") ?? "";
    const head = b64(JSON.stringify({ alg: "ES256", nonce, url, ...(kid ? { kid } : { jwk }) }));
    const body = payload === undefined ? "" : b64(JSON.stringify(payload));
    const signature = sign("sha256", Buffer.from(`${head}.${body}`), { key: account, dsaEncoding: "ieee-p1363" }).toString("base64url");
    const r = await ask(url, { method: "POST", headers: { "content-type": "application/jose+json", "user-agent": "ai-space" }, body: JSON.stringify({ protected: head, payload: body, signature }), ...(o.signal ? { signal: o.signal } : {}) });
    nonce = r.headers.get("replay-nonce") ?? "";
    if (r.ok) return r;
    const problem = await r.text();
    if (again && problem.includes("badNonce")) return post(url, payload, false);
    throw new Error(`the certificate authority refused (${r.status}): ${reason(problem)}`);
  };
  const until = async <T extends { status: string }>(read: () => Promise<T>, done: string[]): Promise<T> => {
    for (let i = 0; i < 40; i++) {
      const v = await read();
      if (done.includes(v.status)) return v;
      if (v.status === "invalid") throw new Error(`the certificate authority found the proof wrong: ${reason(JSON.stringify(v))}`);
      await wait(o.pollMs ?? 3000, o.signal);
    }
    throw new Error("the certificate authority did not finish in time");
  };

  kid = (await post(dir.newAccount, { termsOfServiceAgreed: true })).headers.get("location") ?? "";
  if (!kid) throw new Error("the certificate authority gave no account");
  const made = await post(dir.newOrder, { identifiers: o.names.map((value) => ({ type: "dns", value })) });
  const orderUrl = made.headers.get("location") ?? "";
  let current = decodeValue(await made.json(), order, "ACME order");
  const proofs: string[] = [], challenges: string[] = [];
  for (const url of current.authorizations) {
    const a = decodeValue(await (await post(url, undefined)).json(), authorization, "ACME authorization");
    if (a.status === "valid") continue;
    const c = a.challenges.find((x) => x.type === "dns-01");
    if (!c?.token) throw new Error("the certificate authority offers no DNS proof");
    proofs.push(createHash("sha256").update(`${c.token}.${thumbprint}`).digest("base64url"));
    challenges.push(c.url);
  }
  try {
    if (proofs.length) {
      await o.prove(proofs);
      await wait(o.settleMs ?? 2000, o.signal);
      for (const url of challenges) await post(url, {});
      for (const url of current.authorizations) await until(async () => decodeWithError(await (await post(url, undefined)).json()), ["valid"]);
    }
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    await until(async () => (current = decodeValue(await (await post(orderUrl, undefined)).json(), order, "ACME order")), ["ready"]);
    await post(current.finalize, { csr: b64(certificateRequest(o.names, pair.privateKey, pair.publicKey)) });
    current = await until(async () => decodeValue(await (await post(orderUrl, undefined)).json(), order, "ACME order"), ["valid"]);
    if (!current.certificate) throw new Error("the certificate authority gave no certificate");
    const cert = await (await post(current.certificate, undefined)).text();
    return { key: pair.privateKey.export({ format: "pem", type: "pkcs8" }) as string, cert };
  } finally {
    if (proofs.length) await o.prove([]).catch(() => {});
  }
}

/** The authorization with what went wrong kept in it, for the message. */
function decodeWithError(raw: unknown): { status: string; raw: unknown } {
  return { status: decodeValue(raw, authorization, "ACME authorization").status, raw };
}

function publicJwk(key: KeyObject): { crv: string; kty: string; x: string; y: string } {
  const { crv, kty, x, y } = createPublicKey(key).export({ format: "jwk" });
  if (crv !== "P-256" || !kty || !x || !y) throw new Error("the account key must be an EC P-256 key");
  // The members in this order are what the thumbprint is taken of (RFC 7638).
  return { crv, kty, x, y };
}

/** The authority's own words in a problem document, shortened. */
function reason(text: string): string {
  const found = [...text.matchAll(/"detail"\s*:\s*"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!.replace(/\\(["\\/])/g, "$1"));
  return (found.at(-1) ?? text).slice(0, 300);
}

const wait = (ms: number, signal?: AbortSignal) => new Promise<void>((done, fail) => {
  if (signal?.aborted) return fail(signal.reason as Error);
  const t = setTimeout(done, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); fail(signal.reason as Error); }, { once: true });
});
