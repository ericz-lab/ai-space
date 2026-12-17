/**
 * Decoders: data that crosses a trust boundary (a request body, another machine's answer, a file a
 * person edits, a CLI's output) is checked once where it enters and carries a precise type after.
 *
 * A decoder takes `unknown` and the path of the value (`files[3].path`) and returns the typed value or
 * throws a `DecodeError` naming that path. `decode(json, decoder, source)` parses and decodes in one
 * step and names the source too. Pure: no Bun or Node imports, so the panel's bundle may use it.
 *
 * Read leniently where the other side grows: `object` ignores keys it does not name, and `lenient`
 * drops a field of the wrong type instead of refusing the whole value. `scripts/boundary-casts.ts`
 * keeps new unchecked casts of parsed data (`JSON.parse(s) as T`) out.
 */

/** A value that did not have the expected shape: where it was (`source`, `path`) and what was wanted. */
export class DecodeError extends Error {
  override name = "DecodeError";
  constructor(
    readonly path: string,
    readonly expected: string,
    readonly source?: string,
  ) {
    super(`${source ? `${source}: ` : ""}${path} ${expected}`);
  }
  /** The same error, read from `source`. */
  from(source: string): DecodeError {
    return new DecodeError(this.path, this.expected, this.source ? `${source}: ${this.source}` : source);
  }
}

/** Checks `raw` at `path` and returns it typed, or throws a `DecodeError`. */
export type Decoder<T> = (raw: unknown, path: string) => T;

/** The type a decoder returns. */
export type Decoded<D> = D extends Decoder<infer T> ? T : never;

/** A JSON object's fields, not yet checked one by one. */
export type Fields = Record<string, unknown>;

export function fail(path: string, expected: string): never {
  throw new DecodeError(path, expected);
}

/** A plain mapping: an object that is not null and not an array. */
export const isFields = (raw: unknown): raw is Fields => !!raw && typeof raw === "object" && !Array.isArray(raw);

// Scalars.

export const string: Decoder<string> = (raw, path) => (typeof raw === "string" ? raw : fail(path, "must be a string"));

export const boolean: Decoder<boolean> = (raw, path) => (typeof raw === "boolean" ? raw : fail(path, "must be a boolean"));

/** A finite number (JSON has no other). */
export const number: Decoder<number> = (raw, path) => (typeof raw === "number" && Number.isFinite(raw) ? raw : fail(path, "must be a number"));

/** A trimmed, non-empty, single-line string of at most `max` characters: a name, an id, a label. */
export function text(raw: unknown, path: string, max = 300): string {
  if (typeof raw !== "string" || !raw.length || raw !== raw.trim() || raw.length > max || /[\x00-\x1f\x7f]/.test(raw)) {
    fail(path, `must be a non-empty string without surrounding whitespace or control characters (max ${max})`);
  }
  return raw;
}

export function integer(raw: unknown, path: string, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < min || raw > max) fail(path, `must be an integer from ${min} to ${max}`);
  return raw;
}

export function choice<const T extends string>(raw: unknown, path: string, values: readonly T[]): T {
  if (typeof raw !== "string" || !values.includes(raw as T)) fail(path, `must be one of ${values.join(", ")}`);
  return raw as T;
}

/** `choice` as a decoder. */
export const oneOf = <const T extends string>(values: readonly T[]): Decoder<T> => (raw, path) => choice(raw, path, values);

/** `integer` as a decoder. */
export const int = (min?: number, max?: number): Decoder<number> => (raw, path) => integer(raw, path, min, max);

// Objects.

/** A JSON object (not an array, not null), its fields not checked yet. */
export const fields: Decoder<Fields> = (raw, path) => (isFields(raw) ? raw : fail(path, "must be an object"));

/** An object whose keys are all in `keys`: for formats where an unknown key is a mistake, not a newer writer. */
export function mapping(raw: unknown, path: string, keys: readonly string[]): Fields {
  if (!isFields(raw)) fail(path, "must be a mapping");
  for (const key of Object.keys(raw)) if (!keys.includes(key)) fail(path, `has unknown key "${key}"`);
  return raw;
}

type Shape = Record<string, Decoder<unknown>>;
type Simplify<T> = { [K in keyof T]: T[K] } & {};
/** The object a shape decodes to: a field whose decoder may return `undefined` is optional. */
export type ObjectOf<S extends Shape> = Simplify<
  { [K in keyof S as undefined extends Decoded<S[K]> ? never : K]: Decoded<S[K]> } & { [K in keyof S as undefined extends Decoded<S[K]> ? K : never]?: Decoded<S[K]> }
>;

const at = (path: string, key: string) => (/^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`);

/**
 * An object with the fields of `shape`, each decoded. Keys the shape does not name are dropped, so a
 * newer writer's additions are ignored; a field that decodes to `undefined` is left out.
 */
export function object<S extends Shape>(shape: S): Decoder<ObjectOf<S>> {
  return (raw, path) => {
    const doc = fields(raw, path);
    const out: Fields = {};
    for (const [key, decoder] of Object.entries(shape)) {
      const value = decoder(doc[key], at(path, key));
      if (value !== undefined) out[key] = value;
    }
    return out as ObjectOf<S>;
  };
}

/** An array whose items all decode. */
export const array = <T>(item: Decoder<T>): Decoder<T[]> => (raw, path) => (Array.isArray(raw) ? raw.map((v, i) => item(v, `${path}[${i}]`)) : fail(path, "must be an array"));

/** An object used as a map from string keys to values that all decode. */
export function record<T>(value: Decoder<T>): Decoder<Record<string, T>> {
  return (raw, path) => {
    const doc = fields(raw, path);
    const out: Record<string, T> = {};
    for (const [key, v] of Object.entries(doc)) out[key] = value(v, at(path, key));
    return out;
  };
}

/**
 * A union told apart by a string field (`kind`, `type`): the decoder for that field's value decodes
 * the whole object. A tag that is not listed fails.
 */
export function tagged<const K extends string, M extends Record<string, Decoder<unknown>>>(key: K, cases: M): Decoder<Decoded<M[keyof M]>> {
  const tags = Object.keys(cases);
  return (raw, path) => {
    const tag = choice(fields(raw, path)[key], at(path, key), tags);
    return cases[tag]!(raw, path) as Decoded<M[keyof M]>;
  };
}

// Absence and leniency.

/** `undefined` (the field is absent) or a value that decodes. */
export const optional = <T>(d: Decoder<T>): Decoder<T | undefined> => (raw, path) => (raw === undefined ? undefined : d(raw, path));

/** `null` or a value that decodes; `undefined` reads as `null`. */
export const nullable = <T>(d: Decoder<T>): Decoder<T | null> => (raw, path) => (raw === undefined || raw === null ? null : d(raw, path));

/** A value that decodes, or `fallback` when it is absent. */
export const withDefault = <T>(d: Decoder<T>, fallback: T): Decoder<T> => (raw, path) => (raw === undefined ? fallback : d(raw, path));

/**
 * The value if it decodes, else `undefined`: for a field read leniently where other writers grow
 * (another machine's older or newer version), where a wrong value is ignored rather than refused.
 */
export function lenient<T>(d: Decoder<T>): Decoder<T | undefined> {
  return (raw, path) => {
    try {
      return d(raw, path);
    } catch (e) {
      if (e instanceof DecodeError) return undefined;
      throw e;
    }
  };
}

/** `raw` as it is: a field passed on untouched, to be decoded by whoever reads it. */
export const unknown: Decoder<unknown> = (raw) => raw;

/** A decoder followed by a refinement that may fail with `expected`. */
export function refine<T, U extends T>(d: Decoder<T>, ok: (v: T) => v is U, expected: string): Decoder<U>;
export function refine<T>(d: Decoder<T>, ok: (v: T) => boolean, expected: string): Decoder<T>;
export function refine<T>(d: Decoder<T>, ok: (v: T) => boolean, expected: string): Decoder<T> {
  return (raw, path) => {
    const v = d(raw, path);
    return ok(v) ? v : fail(path, expected);
  };
}

// Entry points.

/** Decodes a value already parsed (a `Response.json()`, a YAML document) read from `source`. */
export function decodeValue<T>(raw: unknown, decoder: Decoder<T>, source: string, path = "$"): T {
  try {
    return decoder(raw, path);
  } catch (e) {
    throw e instanceof DecodeError ? e.from(source) : e;
  }
}

/** Parses JSON text read from `source` and decodes it; a parse error is a `DecodeError` too. */
export function decode<T>(json: string, decoder: Decoder<T>, source: string): T {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (e) {
    throw new DecodeError("$", `is not JSON (${(e as Error).message})`, source);
  }
  return decodeValue(raw, decoder, source);
}

/** The fields of a JSON object, or null for anything else (an array, a scalar, null). */
export const fieldsOrNull = (raw: unknown): Fields | null => (isFields(raw) ? raw : null);

/**
 * The top-level fields of a request's or response's JSON body, or null when there is none: not JSON,
 * empty, or not an object. Routes that answer a missing body with their own error read it so.
 */
export async function bodyFields(r: { json(): Promise<unknown> }): Promise<Fields | null> {
  return fieldsOrNull(await r.json().catch(() => null));
}

/** A config file's optional text field, trimmed; absent or null is undefined, blank refuses. Throws a plain `Error` in the caller's words. */
export function optionalNonEmpty(v: unknown, what: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || !v.trim()) throw new Error(`${what} must be a non-empty string`);
  return v.trim();
}

/** As `optionalNonEmpty`, but blank reads as undefined and only a non-string refuses. */
export function optionalTrimmed(v: unknown, what: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw new Error(`${what} must be a string`);
  return v.trim() || undefined;
}
