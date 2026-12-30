import { $ } from "bun";
import { expect } from "bun:test";
import { createHash, createPublicKey, verify } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A self-signed certificate for `names`, its own authority. */
export async function testCertificate(names: string[]): Promise<{ key: string; cert: string }> {
  const dir = await mkdtemp(join(tmpdir(), "cert-"));
  const san = `subjectAltName=${names.map((n) => `DNS:${n}`).join(",")}`;
  await $`openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout ${dir}/k -out ${dir}/c -days 30 -subj /CN=test -addext ${san}`.quiet();
  const out = { key: await Bun.file(`${dir}/k`).text(), cert: await Bun.file(`${dir}/c`).text() };
  await $`rm -r ${dir}`.quiet();
  return out;
}

/** A small authority that checks what a real one checks: the signature, the nonce, the DNS proof and the request's names. */
export async function testAuthority(names: () => string[], proofs: () => string[], opts: { wrongProof?: boolean; staleNonce?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "acme-"));
  await $`openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout ${dir}/ca.key -out ${dir}/ca.pem -days 5 -subj /CN=ca`.quiet();
  const at = "https://ca.test";
  const nonces = new Set<string>();
  let n = 0, jwk: JsonWebKey | undefined, thumb = "", status = "pending", cert = "", stale = opts.staleNonce === true;
  const fresh = () => { const v = `n${n++}`; nonces.add(v); return v; };
  const answer = (body: unknown, extra: Record<string, string> = {}, code = 200) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status: code, headers: { "replay-nonce": fresh(), ...extra } });
  const order = () => ({ status: cert ? "valid" : status === "valid" ? "ready" : "pending", authorizations: [`${at}/authz/0`, `${at}/authz/1`], finalize: `${at}/finalize`, ...(cert ? { certificate: `${at}/cert` } : {}) });
  const asked: string[] = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const path = url.slice(at.length);
    asked.push(path);
    if (path === "/directory") return Response.json({ newNonce: `${at}/nonce`, newAccount: `${at}/account`, newOrder: `${at}/order` });
    if (path === "/nonce") return answer("");
    const jws = JSON.parse(String(init?.body)) as { protected: string; payload: string; signature: string };
    const head = JSON.parse(Buffer.from(jws.protected, "base64url").toString()) as { nonce: string; url: string; jwk?: JsonWebKey; kid?: string };
    if (stale || !nonces.delete(head.nonce)) { stale = false; return answer({ type: "urn:ietf:params:acme:error:badNonce", detail: "bad nonce" }, {}, 400); }
    if (path === "/account") { jwk = head.jwk; const { crv, kty, x, y } = jwk!; thumb = createHash("sha256").update(JSON.stringify({ crv, kty, x, y })).digest("base64url"); } else expect(head.kid).toBe(`${at}/me`);
    expect(head.url).toBe(url);
    expect(verify("sha256", Buffer.from(`${jws.protected}.${jws.payload}`), { key: createPublicKey({ key: jwk!, format: "jwk" }), dsaEncoding: "ieee-p1363" }, Buffer.from(jws.signature, "base64url"))).toBe(true);
    const payload = jws.payload ? JSON.parse(Buffer.from(jws.payload, "base64url").toString()) as Record<string, unknown> : undefined;
    if (path === "/account") return answer({}, { location: `${at}/me` }, 201);
    if (path === "/order") { expect(payload).toEqual({ identifiers: names().map((value) => ({ type: "dns", value })) }); return answer(order(), { location: `${at}/order/1` }, 201); }
    if (path === "/order/1") return answer(order());
    if (path.startsWith("/authz/")) return answer({ status, challenges: [{ type: "http-01", url: `${at}/no`, token: "no" }, { type: "dns-01", url: `${at}/try${path.slice(6)}`, token: `t${path.at(-1)}`, ...(status === "invalid" ? { error: { detail: "no TXT record found" } } : {}) }] });
    if (path.startsWith("/try/")) {
      const wanted = createHash("sha256").update(`t${path.at(-1)}.${thumb}`).digest("base64url");
      status = !opts.wrongProof && proofs().includes(wanted) ? "valid" : "invalid";
      return answer({});
    }
    if (path === "/finalize") {
      await Bun.write(`${dir}/csr`, Buffer.from(payload!.csr as string, "base64url"));
      const text = await $`openssl req -inform DER -in ${dir}/csr -noout -text -verify 2>&1`.text();
      expect(text).toContain(names().map((v) => `DNS:${v}`).join(", "));
      expect(text.toLowerCase()).toContain("verify ok");
      const san = `subjectAltName=${names().map((v) => `DNS:${v}`).join(",")}`;
      await Bun.write(`${dir}/ext`, san);
      cert = await $`openssl x509 -req -inform DER -in ${dir}/csr -CA ${dir}/ca.pem -CAkey ${dir}/ca.key -CAcreateserial -days 3 -extfile ${dir}/ext`.quiet().text();
      return answer(order());
    }
    if (path === "/cert") return answer(cert);
    throw new Error(`asked for ${path}`);
  };
  return { ca: await Bun.file(`${dir}/ca.pem`).text(), directory: `${at}/directory`, fetch, asked };
}
