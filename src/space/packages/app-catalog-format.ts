import { integer } from "../decode.ts";
import { SPACE_APP } from "../space-app.ts";
import { DEFAULT_CATALOG_URL } from "./catalog-sources.ts";
import { releaseVersion } from "./contract.ts";
import { keyIdOf } from "./publishers.ts";

/**
 * The app catalog's documents (docs/app-catalog.md): `catalog.json` (format 1: its publishers, their
 * apps and each app's latest release) and the default store's `downloads.json`, their types and
 * their checks. Pure: reading, caching and installing are `app-catalog.ts`'s.
 */

export const CATALOG_FORMAT = 1;
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const TOKEN_RE = /^[a-z][a-z0-9-]{0,31}$/;

export type Localized = { en: string; zh?: string };
export type CatalogPackage = { url: string; sha256: string };
export type CatalogRelease = { version: string; tag: string; package: CatalogPackage; sourcePackage?: CatalogPackage; requires: { spaceApi: number; bun?: string } };
export type CatalogPublisher = { id: string; name: string; keyId: string; publicKey: string; url?: string };
export type CatalogApp = {
  name: string;
  publisher: string;
  title: Localized;
  description: Localized;
  icon?: string;
  repo: string;
  license: string;
  recommended: boolean;
  /** What the app needs from the Space beyond itself: `model`, `s3`, `claude-code`, ... */
  needs: string[];
  /** What only works online. */
  online: Localized[];
  latest?: CatalogRelease;
};
export type Catalog = { catalog: 1; publishers: CatalogPublisher[]; apps: CatalogApp[] };

// ---------------------------------------------------------------------------------------------
// Parsing. Unknown keys are ignored so that an older Space reads a newer catalog of format 1;
// every key it knows is checked strictly.

function obj(raw: unknown, where: string): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${where} must be an object`);
  return raw as Record<string, unknown>;
}
function str(raw: unknown, where: string, max = 300): string {
  if (typeof raw !== "string" || !raw.trim() || raw.length > max || /[\x00-\x08\x0b-\x1f\x7f]/.test(raw)) throw new Error(`${where} must be a non-empty string of at most ${max} characters`);
  return raw;
}
function list(raw: unknown, where: string, max: number): unknown[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > max) throw new Error(`${where} must be a list of at most ${max}`);
  return raw;
}
function localized(raw: unknown, where: string, max = 300): Localized {
  if (typeof raw === "string") return { en: str(raw, where, max) };
  const o = obj(raw, where);
  return { en: str(o.en, `${where}.en`, max), ...(o.zh === undefined ? {} : { zh: str(o.zh, `${where}.zh`, max) }) };
}
function location(raw: unknown, where: string): string {
  const value = str(raw, where, 2048);
  // Relative references resolve against the catalog's own location (a mirror keeps packages beside it).
  const url = new URL(value, "https://catalog.invalid/");
  if (url.username || url.password || !["https:", "http:", "file:"].includes(url.protocol)) throw new Error(`${where} must be an https URL or a relative path`);
  return value;
}
function pkg(raw: unknown, where: string): CatalogPackage {
  const o = obj(raw, where);
  const digest = str(o.sha256, `${where}.sha256`, 64);
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error(`${where}.sha256 must be a lowercase SHA-256 digest`);
  return { url: location(o.url, `${where}.url`), sha256: digest };
}

export function parseCatalog(raw: unknown): Catalog {
  const doc = obj(raw, "catalog");
  if (doc.catalog !== CATALOG_FORMAT) throw new Error(`unsupported catalog format ${String(doc.catalog)}; this Space reads format ${CATALOG_FORMAT}`);
  const publishers = list(doc.publishers, "publishers", 200).map((raw, i): CatalogPublisher => {
    const at = `publishers[${i}]`, p = obj(raw, at);
    const id = str(p.id, `${at}.id`, 64);
    if (!NAME_RE.test(id)) throw new Error(`${at}.id is not a valid id`);
    const publicKey = str(p.publicKey, `${at}.publicKey`, 1024);
    const keyId = str(p.keyId, `${at}.keyId`, 64);
    let actual: string;
    try { actual = keyIdOf(publicKey); } catch { throw new Error(`${at}.publicKey is not an Ed25519 public key`); }
    if (actual !== keyId) throw new Error(`${at}.keyId does not match its public key`);
    return { id, name: str(p.name, `${at}.name`, 100), keyId, publicKey, ...(p.url === undefined ? {} : { url: location(p.url, `${at}.url`) }) };
  });
  const ids = new Set(publishers.map((p) => p.id));
  if (ids.size !== publishers.length) throw new Error("publisher ids must be unique");
  const names = new Set<string>();
  const apps = list(doc.apps, "apps", 1000).map((raw, i): CatalogApp => {
    const at = `apps[${i}]`, a = obj(raw, at);
    const name = str(a.name, `${at}.name`, 64);
    if (!NAME_RE.test(name) || name === SPACE_APP) throw new Error(`${at}.name is not a valid app name`);
    if (names.has(name)) throw new Error(`${at}: ${name} is listed twice`);
    names.add(name);
    const publisher = str(a.publisher, `${at}.publisher`, 64);
    if (!ids.has(publisher)) throw new Error(`${at}.publisher names no publisher of this catalog`);
    const repo = str(a.repo, `${at}.repo`, 500);
    // file: repositories serve local mirrors and tests; they are used only from a local catalog.
    if (!/^(https|file):\/\/[^\s@]+$/.test(repo)) throw new Error(`${at}.repo must be an https URL`);
    const needs = list(a.needs, `${at}.needs`, 20).map((n, j) => {
      if (typeof n !== "string" || !TOKEN_RE.test(n)) throw new Error(`${at}.needs[${j}] must be a lowercase word`);
      return n;
    });
    let latest: CatalogRelease | undefined;
    if (a.latest !== undefined && a.latest !== null) {
      const l = obj(a.latest, `${at}.latest`);
      const r = obj(l.requires, `${at}.latest.requires`);
      const tag = str(l.tag, `${at}.latest.tag`, 100);
      if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(tag)) throw new Error(`${at}.latest.tag is not a valid tag`);
      latest = {
        version: releaseVersion(l.version, `${at}.latest.version`), tag,
        package: pkg(l.package, `${at}.latest.package`),
        ...(l.sourcePackage === undefined ? {} : { sourcePackage: pkg(l.sourcePackage, `${at}.latest.sourcePackage`) }),
        requires: { spaceApi: integer(r.spaceApi, `${at}.latest.requires.spaceApi`, 1, Number.MAX_SAFE_INTEGER), ...(r.bun === undefined ? {} : { bun: releaseVersion(r.bun, `${at}.latest.requires.bun`) }) },
      };
    }
    if (a.recommended !== undefined && typeof a.recommended !== "boolean") throw new Error(`${at}.recommended must be true or false`);
    return {
      name, publisher,
      title: localized(a.title, `${at}.title`, 100),
      description: localized(a.description, `${at}.description`, 1000),
      ...(a.icon === undefined ? {} : { icon: location(a.icon, `${at}.icon`) }),
      repo, license: str(a.license, `${at}.license`, 64), recommended: a.recommended === true, needs,
      online: list(a.online, `${at}.online`, 20).map((o, j) => localized(o, `${at}.online[${j}]`)),
      ...(latest ? { latest } : {}),
    };
  });
  return { catalog: 1, publishers, apps };
}

/**
 * The store's `downloads.json`: each app's downloads, `{ since, updatedAt, apps: { <app>: n } }`.
 * An entry that is not an app name with a whole number of at least 1 is left out.
 */
export function parseDownloads(raw: unknown): Map<string, number> {
  const apps = obj(obj(raw, "downloads").apps, "downloads.apps");
  const out = new Map<string, number>();
  for (const [name, n] of Object.entries(apps)) if (NAME_RE.test(name) && Number.isSafeInteger(n) && (n as number) > 0) out.set(name, n as number);
  return out;
}

/** Where the download counts of a catalog are: only the default catalog has them, beside it. */
export function downloadsUrl(catalog: string): string | undefined {
  return catalog === DEFAULT_CATALOG_URL ? new URL("downloads.json", catalog).href : undefined;
}
