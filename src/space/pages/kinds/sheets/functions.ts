/**
 * The functions a formula can call. Each takes its arguments already worked out (a range comes as
 * an Area, read with eachCell / areaAt) and gives one value. Names are matched without case.
 * ARITY is checked at publish, so a wrong count is a clear error there rather than #VALUE!.
 */
import {
  type Area, areaAt, areaDims, type Book, compare, criterion, eachCell, type Fn, isArea, scalar, toBool, toNum, toText, type V, wildcard,
} from "./formula.ts";
import { applyPattern, general, roundTo } from "./numfmt.ts";
import { dateSerial, type Err, err, isErr, isoSerial, numberText, type Scalar, serialParts } from "./values.ts";

/** Fewest and most arguments of each function. */
export const ARITY: Record<string, [number, number]> = {
  SUM: [1, 255], AVERAGE: [1, 255], MIN: [1, 255], MAX: [1, 255], COUNT: [1, 255], COUNTA: [1, 255], COUNTBLANK: [1, 1],
  PRODUCT: [1, 255], MEDIAN: [1, 255], LARGE: [2, 2], SMALL: [2, 2], SUMPRODUCT: [1, 30],
  ROUND: [1, 2], ROUNDUP: [1, 2], ROUNDDOWN: [1, 2], INT: [1, 1], ABS: [1, 1], MOD: [2, 2], POWER: [2, 2], SQRT: [1, 1],
  SUMIF: [2, 3], SUMIFS: [3, 255], COUNTIF: [2, 2], COUNTIFS: [2, 254], AVERAGEIF: [2, 3], AVERAGEIFS: [3, 255],
  IF: [2, 3], IFS: [2, 254], IFERROR: [2, 2], IFNA: [2, 2], AND: [1, 255], OR: [1, 255], NOT: [1, 1],
  VLOOKUP: [3, 4], HLOOKUP: [3, 4], INDEX: [2, 3], MATCH: [2, 3], XLOOKUP: [3, 4],
  TEXT: [2, 2], CONCAT: [1, 255], CONCATENATE: [1, 255], TEXTJOIN: [3, 255], LEN: [1, 1], LEFT: [1, 2], RIGHT: [1, 2], MID: [3, 3],
  UPPER: [1, 1], LOWER: [1, 1], TRIM: [1, 1], SUBSTITUTE: [3, 4], VALUE: [1, 1],
  TODAY: [0, 0], DATE: [3, 3], YEAR: [1, 1], MONTH: [1, 1], DAY: [1, 1], WEEKDAY: [1, 2], EDATE: [2, 2], EOMONTH: [2, 2], DAYS: [2, 2],
  ISBLANK: [1, 1], ISNUMBER: [1, 1], ISTEXT: [1, 1], ISERROR: [1, 1], NA: [0, 0],
};

/** Functions whose answer is a date (a formula that ends in one shows a date). */
export const DATE_FNS = new Set(["TODAY", "DATE", "EDATE", "EOMONTH"]);

export function arityProblem(name: string, n: number): string | null {
  const a = ARITY[name];
  if (!a) return `unknown function ${name}`;
  if (n >= a[0] && n <= a[1]) return null;
  return a[0] === a[1] ? `${name} takes ${a[0]} argument${a[0] === 1 ? "" : "s"}, not ${n}` : `${name} takes ${a[0]} to ${a[1]} arguments, not ${n}`;
}

const num = (s: string) => numberText(s) ?? isoSerial(s.trim());

/** The numbers of the arguments: in ranges only numbers count (an error stops it); a value given directly is read as a number. */
function numbers(args: V[], book: Book): number[] | Err {
  const out: number[] = [];
  for (const a of args) {
    if (isArea(a)) {
      let bad: Err | null = null;
      eachCell(a, book, (v) => {
        if (typeof v === "number") out.push(v);
        else if (isErr(v)) {
          bad = v;
          return false;
        }
      });
      if (bad) return bad;
    } else {
      if (a === null) continue;
      const n = toNum(a);
      if (isErr(n)) return n;
      out.push(n);
    }
  }
  return out;
}

const one = (args: V[], i: number, book: Book): Scalar => (i < args.length ? scalar(args[i]!, book) : null);
const n1 = (args: V[], i: number, book: Book): number | Err => toNum(one(args, i, book));
const t1 = (args: V[], i: number, book: Book): string | Err => toText(one(args, i, book), general);
const ok = (n: number): number | Err => (Number.isFinite(n) ? n : err("#NUM!"));

/** A date argument: a serial number, or a date written as text. */
function dateArg(v: Scalar): number | Err {
  if (typeof v === "string") {
    const d = isoSerial(v.trim());
    if (d !== null) return d;
  }
  return toNum(v);
}

/** Every value of the arguments, ranges flattened (for text joins and logic). */
function flat(args: V[], book: Book, fn: (v: Scalar) => void | false) {
  for (const a of args) {
    if (isArea(a)) {
      let stop = false;
      eachCell(a, book, (v) => {
        if (fn(v) === false) {
          stop = true;
          return false;
        }
      });
      if (stop) return;
    } else if (fn(a) === false) return;
  }
}

function area(v: V | undefined): Area | null {
  return v !== undefined && isArea(v) ? v : null;
}

/** A one-row or one-column range as a list (cut at the sheet's data). */
function line(a: Area, book: Book): { values: Scalar[]; vertical: boolean } | null {
  const d = areaDims(a, book);
  if (d.rows !== 1 && d.cols !== 1) return null;
  const vertical = d.cols === 1;
  const size = book.size(a.sheet);
  const n = vertical ? Math.min(d.rows, Math.max(0, size.rows - a.r1)) : Math.min(d.cols, Math.max(0, size.cols - a.c1));
  const values: Scalar[] = [];
  for (let k = 0; k < n; k++) values.push(vertical ? areaAt(a, book, k, 0) : areaAt(a, book, 0, k));
  return { values, vertical };
}

/** Exact lookup equality: text without case and with wildcards, numbers and booleans as they are. */
function same(x: Scalar, v: Scalar): boolean {
  if (typeof x === "string" && typeof v === "string") return /[*?]/.test(x) ? wildcard(x).test(v) : x.toLowerCase() === v.toLowerCase();
  if (x === null) return v === null;
  return typeof x === typeof v && compare(x, v) === 0;
}

/** Position of x in a list: exact (0), largest ≤ x in an ascending list (1), smallest ≥ x in a descending one (-1). */
function position(x: Scalar, values: Scalar[], mode: number): number {
  if (mode === 0) return values.findIndex((v) => same(x, v));
  const rank = (v: Scalar) => (typeof v === "number" ? 0 : typeof v === "string" ? 1 : typeof v === "boolean" ? 2 : 3);
  let found = -1;
  for (let k = 0; k < values.length; k++) {
    const v = values[k]!;
    if (v === null || rank(v) !== rank(x)) continue;
    const c = compare(v, x);
    if (mode > 0) {
      if (c <= 0) found = k;
      else break;
    } else {
      if (c >= 0) found = k;
      else break;
    }
  }
  return found;
}

/**
 * Whether two ranges have the same shape: as written, so two open columns are equally long whatever
 * their sheets hold, or with their open ends cut at the data (`A:A` beside `B1:B9` on nine rows).
 */
function sameShape(a: Area, b: Area, book: Book): boolean {
  if (a.r2 - a.r1 === b.r2 - b.r1 && a.c2 - a.c1 === b.c2 - b.c1) return true;
  const d = areaDims(a, book);
  const e = areaDims(b, book);
  return d.rows === e.rows && d.cols === e.cols;
}

/**
 * Walk ranges side by side, down to the last row any of their sheets has; a shorter one reads as
 * blank there. Each row goes only as far right as the ranges that reach it, so the walk stays within
 * the sheets' own cells. `along` is read at the same places without having to match in shape. #VALUE!
 * when the shapes differ; stops at an error `fn` returns.
 */
function walk(areas: Area[], along: Area | null, book: Book, fn: (i: number, j: number) => Err | void): Err | undefined {
  const [first] = areas;
  if (!first) return undefined;
  if (areas.some((a) => !sameShape(first, a, book))) return err("#VALUE!");
  const reach = [...areas, ...(along ? [along] : [])].map((a) => {
    const d = areaDims(a, book);
    return { rows: Math.min(d.rows, book.size(a.sheet).rows - a.r1, first.r2 - first.r1 + 1), cols: Math.min(d.cols, first.c2 - first.c1 + 1) };
  });
  const rows = Math.max(...reach.map((x) => x.rows));
  for (let i = 0; i < rows; i++) {
    let cols = 0;
    for (const x of reach) if (x.rows > i && x.cols > cols) cols = x.cols;
    for (let j = 0; j < cols; j++) {
      const e = fn(i, j);
      if (e) return e;
    }
  }
  return undefined;
}

/** Cells of a criteria pair matching, as (i, j) inside the first range's shape. */
function matching(pairs: [Area, Scalar][], book: Book, target: Area | null = null): [number, number][] | Err {
  const tests = pairs.map(([a, c]) => [a, criterion(c, num)] as const);
  const out: [number, number][] = [];
  const bad = walk(pairs.map(([a]) => a), target, book, (i, j) => {
    if (tests.every(([a, t]) => t(areaAt(a, book, i, j)))) out.push([i, j]);
  });
  return bad ?? out;
}

function pairsOf(args: V[], from: number, book: Book): [Area, Scalar][] | Err {
  const pairs: [Area, Scalar][] = [];
  for (let k = from; k < args.length; k += 2) {
    const a = area(args[k]);
    if (!a) return err("#VALUE!");
    pairs.push([a, one(args, k + 1, book)]);
  }
  return pairs;
}

function sumAt(a: Area, cells: [number, number][], book: Book): { sum: number; n: number } | Err {
  let sum = 0;
  let n = 0;
  for (const [i, j] of cells) {
    const v = areaAt(a, book, i, j);
    if (isErr(v)) return v;
    if (typeof v === "number") {
      sum += v;
      n++;
    }
  }
  return { sum, n };
}

function rounding(args: V[], book: Book, how: (y: number) => number): V {
  const x = n1(args, 0, book);
  const d = args.length > 1 ? n1(args, 1, book) : 0;
  if (isErr(x)) return x;
  if (isErr(d)) return d;
  const k = Math.trunc(d);
  if (how === Math.round) return k >= 0 ? roundTo(x, k) : roundTo(x / 10 ** -k, 0) * 10 ** -k;
  const f = 10 ** k;
  const y = Number((Math.abs(x) * f).toPrecision(15));
  return (Math.sign(x) || 1) * (how(y) / f);
}

function sortedNumbers(args: V[], book: Book): number[] | Err {
  const ns = numbers(args, book);
  return isErr(ns) ? ns : ns.sort((a, b) => a - b);
}

function monthsLater(start: number, months: number): { y: number; m: number; d: number } {
  const p = serialParts(start);
  const total = p.y * 12 + (p.m - 1) + Math.trunc(months);
  return { y: Math.floor(total / 12), m: (total % 12) + 1, d: p.d };
}

const text1 = (f: (s: string) => V): Fn => (args, book) => {
  const s = t1(args, 0, book);
  return isErr(s) ? s : f(s);
};
const num1 = (f: (n: number) => V): Fn => (args, book) => {
  const n = n1(args, 0, book);
  return isErr(n) ? n : f(n);
};
const date1 = (f: (n: number) => V): Fn => (args, book) => {
  const n = dateArg(one(args, 0, book));
  return isErr(n) ? n : f(n);
};

export const FUNCTIONS: Record<string, Fn> = {
  SUM: (args, book) => {
    const ns = numbers(args, book);
    return isErr(ns) ? ns : ns.reduce((a, b) => a + b, 0);
  },
  AVERAGE: (args, book) => {
    const ns = numbers(args, book);
    if (isErr(ns)) return ns;
    return ns.length ? ns.reduce((a, b) => a + b, 0) / ns.length : err("#DIV/0!");
  },
  MIN: (args, book) => {
    const ns = numbers(args, book);
    return isErr(ns) ? ns : ns.length ? ns.reduce((a, b) => Math.min(a, b)) : 0;
  },
  MAX: (args, book) => {
    const ns = numbers(args, book);
    return isErr(ns) ? ns : ns.length ? ns.reduce((a, b) => Math.max(a, b)) : 0;
  },
  PRODUCT: (args, book) => {
    const ns = numbers(args, book);
    return isErr(ns) ? ns : ok(ns.reduce((a, b) => a * b, 1));
  },
  MEDIAN: (args, book) => {
    const ns = sortedNumbers(args, book);
    if (isErr(ns)) return ns;
    if (!ns.length) return err("#NUM!");
    const h = ns.length >> 1;
    return ns.length % 2 ? ns[h]! : (ns[h - 1]! + ns[h]!) / 2;
  },
  LARGE: (args, book) => {
    const ns = sortedNumbers([args[0]!], book);
    const k = n1(args, 1, book);
    if (isErr(ns)) return ns;
    if (isErr(k)) return k;
    const i = Math.ceil(k);
    return i >= 1 && i <= ns.length ? ns[ns.length - i]! : err("#NUM!");
  },
  SMALL: (args, book) => {
    const ns = sortedNumbers([args[0]!], book);
    const k = n1(args, 1, book);
    if (isErr(ns)) return ns;
    if (isErr(k)) return k;
    const i = Math.ceil(k);
    return i >= 1 && i <= ns.length ? ns[i - 1]! : err("#NUM!");
  },
  COUNT: (args, book) => {
    let n = 0;
    for (const a of args) {
      if (isArea(a)) eachCell(a, book, (v) => void (typeof v === "number" && n++));
      else if (typeof a === "number" || typeof a === "boolean" || (typeof a === "string" && numberText(a) !== null)) n++;
    }
    return n;
  },
  COUNTA: (args, book) => {
    let n = 0;
    flat(args, book, (v) => void (v !== null && v !== "" && n++));
    return n;
  },
  COUNTBLANK: (args, book) => {
    const a = area(args[0]);
    if (!a) return one(args, 0, book) === null ? 1 : 0;
    const d = areaDims(a, book);
    let filled = 0;
    eachCell(a, book, (v) => void (v !== null && v !== "" && filled++));
    return d.rows * d.cols - filled;
  },
  SUMPRODUCT: (args, book) => {
    const areas = args.map(area).filter((a) => a !== null);
    if (areas.length < args.length) return err("#VALUE!");
    let sum = 0;
    const bad = walk(areas, null, book, (i, j) => {
      let p = 1;
      for (const a of areas) {
        const v = areaAt(a, book, i, j);
        if (isErr(v)) return v;
        p *= typeof v === "number" ? v : 0;
      }
      sum += p;
    });
    return bad ?? sum;
  },
  ROUND: (args, book) => rounding(args, book, Math.round),
  ROUNDUP: (args, book) => rounding(args, book, Math.ceil),
  ROUNDDOWN: (args, book) => rounding(args, book, Math.floor),
  INT: num1((n) => Math.floor(n)),
  ABS: num1((n) => Math.abs(n)),
  SQRT: num1((n) => (n < 0 ? err("#NUM!") : Math.sqrt(n))),
  MOD: (args, book) => {
    const a = n1(args, 0, book);
    const b = n1(args, 1, book);
    if (isErr(a)) return a;
    if (isErr(b)) return b;
    if (b === 0) return err("#DIV/0!");
    return a - b * Math.floor(a / b);
  },
  POWER: (args, book) => {
    const a = n1(args, 0, book);
    const b = n1(args, 1, book);
    if (isErr(a)) return a;
    if (isErr(b)) return b;
    return ok(a ** b);
  },

  SUMIF: (args, book) => {
    const range = area(args[0]);
    if (!range) return err("#VALUE!");
    const target = args.length > 2 ? area(args[2]) : range;
    if (!target) return err("#VALUE!");
    const cells = matching([[range, one(args, 1, book)]], book, target);
    if (isErr(cells)) return cells;
    const s = sumAt(target, cells, book);
    return isErr(s) ? s : s.sum;
  },
  AVERAGEIF: (args, book) => {
    const range = area(args[0]);
    if (!range) return err("#VALUE!");
    const target = args.length > 2 ? area(args[2]) : range;
    if (!target) return err("#VALUE!");
    const cells = matching([[range, one(args, 1, book)]], book, target);
    if (isErr(cells)) return cells;
    const s = sumAt(target, cells, book);
    return isErr(s) ? s : s.n ? s.sum / s.n : err("#DIV/0!");
  },
  COUNTIF: (args, book) => {
    const range = area(args[0]);
    if (!range) return err("#VALUE!");
    const cells = matching([[range, one(args, 1, book)]], book);
    return isErr(cells) ? cells : cells.length;
  },
  SUMIFS: (args, book) => {
    const target = area(args[0]);
    const pairs = pairsOf(args, 1, book);
    if (!target || isErr(pairs) || args.length % 2 === 0) return err("#VALUE!");
    const cells = matching(pairs, book, target);
    if (isErr(cells)) return cells;
    const s = sumAt(target, cells, book);
    return isErr(s) ? s : s.sum;
  },
  AVERAGEIFS: (args, book) => {
    const target = area(args[0]);
    const pairs = pairsOf(args, 1, book);
    if (!target || isErr(pairs) || args.length % 2 === 0) return err("#VALUE!");
    const cells = matching(pairs, book, target);
    if (isErr(cells)) return cells;
    const s = sumAt(target, cells, book);
    return isErr(s) ? s : s.n ? s.sum / s.n : err("#DIV/0!");
  },
  COUNTIFS: (args, book) => {
    const pairs = pairsOf(args, 0, book);
    if (isErr(pairs) || args.length % 2 === 1) return err("#VALUE!");
    const cells = matching(pairs, book);
    return isErr(cells) ? cells : cells.length;
  },

  IF: (args, book) => {
    const c = toBool(one(args, 0, book));
    if (isErr(c)) return c;
    return c ? (args[1] ?? true) : args.length > 2 ? args[2]! : false;
  },
  IFS: (args, book) => {
    if (args.length % 2) return err("#VALUE!");
    for (let k = 0; k < args.length; k += 2) {
      const c = toBool(one(args, k, book));
      if (isErr(c)) return c;
      if (c) return args[k + 1]!;
    }
    return err("#N/A");
  },
  IFERROR: (args, book) => (isErr(one(args, 0, book)) ? args[1]! : args[0]!),
  IFNA: (args, book) => {
    const v = one(args, 0, book);
    return isErr(v) && v.e === "#N/A" ? args[1]! : args[0]!;
  },
  AND: (args, book) => {
    const bs = logic(args, book);
    return isErr(bs) ? bs : bs.length ? bs.every(Boolean) : err("#VALUE!");
  },
  OR: (args, book) => {
    const bs = logic(args, book);
    return isErr(bs) ? bs : bs.length ? bs.some(Boolean) : err("#VALUE!");
  },
  NOT: (args, book) => {
    const b = toBool(one(args, 0, book));
    return isErr(b) ? b : !b;
  },

  VLOOKUP: (args, book) => lookup(args, book, true),
  HLOOKUP: (args, book) => lookup(args, book, false),
  MATCH: (args, book) => {
    const a = area(args[1]);
    if (!a) return err("#N/A");
    const l = line(a, book);
    if (!l) return err("#N/A");
    const mode = args.length > 2 ? n1(args, 2, book) : 1;
    if (isErr(mode)) return mode;
    const x = one(args, 0, book);
    if (isErr(x)) return x;
    const k = position(x, l.values, Math.sign(mode));
    return k < 0 ? err("#N/A") : k + 1;
  },
  INDEX: (args, book) => {
    const a = area(args[0]);
    const r = n1(args, 1, book);
    const c = args.length > 2 ? n1(args, 2, book) : null;
    if (isErr(r)) return r;
    if (c !== null && isErr(c)) return c;
    if (!a) return r === 1 && (c === null || c === 1) ? one(args, 0, book) : err("#REF!");
    const d = areaDims(a, book);
    let i = Math.trunc(r) - 1;
    let j = c === null ? 0 : Math.trunc(c) - 1;
    // One index into a single row reads along the row.
    if (c === null && d.rows === 1) {
      j = i;
      i = 0;
    }
    if (i < 0 || j < 0) return err("#VALUE!");
    if (i >= d.rows || j >= d.cols) return err("#REF!");
    return areaAt(a, book, i, j);
  },
  XLOOKUP: (args, book) => {
    const look = area(args[1]);
    const ret = area(args[2]);
    if (!look || !ret) return err("#VALUE!");
    const l = line(look, book);
    if (!l) return err("#VALUE!");
    const x = one(args, 0, book);
    if (isErr(x)) return x;
    const k = l.values.findIndex((v) => same(x, v));
    if (k < 0) return args.length > 3 ? args[3]! : err("#N/A");
    return l.vertical ? areaAt(ret, book, k, 0) : areaAt(ret, book, 0, k);
  },

  TEXT: (args, book) => {
    const v = one(args, 0, book);
    const p = t1(args, 1, book);
    if (isErr(v)) return v;
    if (isErr(p)) return p;
    const n = typeof v === "string" ? (numberText(v) ?? isoSerial(v.trim())) : toNum(v);
    if (n === null) return v as string;
    if (isErr(n)) return n;
    return applyPattern(n, p);
  },
  CONCAT: (args, book) => join(args, book, "", false),
  CONCATENATE: (args, book) => join(args, book, "", false),
  TEXTJOIN: (args, book) => {
    const d = t1(args, 0, book);
    const skip = toBool(one(args, 1, book));
    if (isErr(d)) return d;
    if (isErr(skip)) return skip;
    return join(args.slice(2), book, d, skip);
  },
  LEN: text1((s) => s.length),
  UPPER: text1((s) => s.toUpperCase()),
  LOWER: text1((s) => s.toLowerCase()),
  TRIM: text1((s) => s.trim().replace(/ {2,}/g, " ")),
  LEFT: (args, book) => {
    const s = t1(args, 0, book);
    const n = args.length > 1 ? n1(args, 1, book) : 1;
    if (isErr(s)) return s;
    if (isErr(n)) return n;
    return n < 0 ? err("#VALUE!") : s.slice(0, Math.trunc(n));
  },
  RIGHT: (args, book) => {
    const s = t1(args, 0, book);
    const n = args.length > 1 ? n1(args, 1, book) : 1;
    if (isErr(s)) return s;
    if (isErr(n)) return n;
    return n < 0 ? err("#VALUE!") : Math.trunc(n) === 0 ? "" : s.slice(-Math.trunc(n));
  },
  MID: (args, book) => {
    const s = t1(args, 0, book);
    const a = n1(args, 1, book);
    const n = n1(args, 2, book);
    if (isErr(s)) return s;
    if (isErr(a)) return a;
    if (isErr(n)) return n;
    if (a < 1 || n < 0) return err("#VALUE!");
    return s.slice(Math.trunc(a) - 1, Math.trunc(a) - 1 + Math.trunc(n));
  },
  SUBSTITUTE: (args, book) => {
    const s = t1(args, 0, book);
    const from = t1(args, 1, book);
    const to = t1(args, 2, book);
    if (isErr(s)) return s;
    if (isErr(from)) return from;
    if (isErr(to)) return to;
    if (!from) return s;
    if (args.length < 4) return s.split(from).join(to);
    const k = n1(args, 3, book);
    if (isErr(k)) return k;
    if (Math.trunc(k) < 1) return err("#VALUE!");
    let at = -1;
    for (let n = 0; n < Math.trunc(k); n++) {
      at = s.indexOf(from, at + 1);
      if (at < 0) return s;
    }
    return s.slice(0, at) + to + s.slice(at + from.length);
  },
  VALUE: (args, book) => {
    const v = one(args, 0, book);
    if (typeof v === "string") {
      const n = numberText(v) ?? isoSerial(v.trim());
      if (n !== null) return n;
    }
    return toNum(v);
  },

  TODAY: (_args, book) => book.today,
  DATE: (args, book) => {
    const y = n1(args, 0, book);
    const m = n1(args, 1, book);
    const d = n1(args, 2, book);
    if (isErr(y)) return y;
    if (isErr(m)) return m;
    if (isErr(d)) return d;
    const year = Math.trunc(y) < 1900 ? Math.trunc(y) + 1900 : Math.trunc(y);
    return dateSerial(year, Math.trunc(m), Math.trunc(d));
  },
  YEAR: date1((n) => serialParts(n).y),
  MONTH: date1((n) => serialParts(n).m),
  DAY: date1((n) => serialParts(n).d),
  WEEKDAY: (args, book) => {
    const n = dateArg(one(args, 0, book));
    const type = args.length > 1 ? n1(args, 1, book) : 1;
    if (isErr(n)) return n;
    if (isErr(type)) return type;
    const wd = serialParts(n).wd;
    return type === 2 ? ((wd + 6) % 7) + 1 : type === 3 ? (wd + 6) % 7 : wd + 1;
  },
  EDATE: (args, book) => {
    const n = dateArg(one(args, 0, book));
    const k = n1(args, 1, book);
    if (isErr(n)) return n;
    if (isErr(k)) return k;
    const t = monthsLater(n, k);
    const last = serialParts(dateSerial(t.y, t.m + 1, 0)).d;
    return dateSerial(t.y, t.m, Math.min(t.d, last));
  },
  EOMONTH: (args, book) => {
    const n = dateArg(one(args, 0, book));
    const k = n1(args, 1, book);
    if (isErr(n)) return n;
    if (isErr(k)) return k;
    const t = monthsLater(n, k);
    return dateSerial(t.y, t.m + 1, 0);
  },
  DAYS: (args, book) => {
    const a = dateArg(one(args, 0, book));
    const b = dateArg(one(args, 1, book));
    if (isErr(a)) return a;
    if (isErr(b)) return b;
    return Math.trunc(a) - Math.trunc(b);
  },

  ISBLANK: (args, book) => one(args, 0, book) === null,
  ISNUMBER: (args, book) => typeof one(args, 0, book) === "number",
  ISTEXT: (args, book) => typeof one(args, 0, book) === "string",
  ISERROR: (args, book) => isErr(one(args, 0, book)),
  NA: () => err("#N/A"),
};

/** TRUE/FALSE of the arguments: in ranges numbers and booleans count, text and blanks do not. */
function logic(args: V[], book: Book): boolean[] | Err {
  const out: boolean[] = [];
  for (const a of args) {
    if (isArea(a)) {
      let bad: Err | null = null;
      eachCell(a, book, (v) => {
        if (isErr(v)) {
          bad = v;
          return false;
        }
        if (typeof v === "number" || typeof v === "boolean") out.push(Boolean(v));
      });
      if (bad) return bad;
    } else if (a !== null) {
      const b = toBool(a);
      if (isErr(b)) return b;
      out.push(b);
    }
  }
  return out;
}

function join(args: V[], book: Book, delim: string, skipEmpty: boolean): V {
  const parts: string[] = [];
  let bad: Err | null = null;
  flat(args, book, (v) => {
    const s = toText(v, general);
    if (isErr(s)) {
      bad = s;
      return false;
    }
    if (!(skipEmpty && s === "")) parts.push(s);
  });
  return bad ?? parts.join(delim);
}

function lookup(args: V[], book: Book, vertical: boolean): V {
  const x = one(args, 0, book);
  if (isErr(x)) return x;
  const a = area(args[1]);
  if (!a) return err("#VALUE!");
  const k = n1(args, 2, book);
  if (isErr(k)) return k;
  const approx = args.length > 3 ? toBool(one(args, 3, book)) : true;
  if (isErr(approx)) return approx;
  const d = areaDims(a, book);
  const idx = Math.trunc(k) - 1;
  if (idx < 0) return err("#VALUE!");
  if (idx >= (vertical ? d.cols : d.rows)) return err("#REF!");
  const size = book.size(a.sheet);
  const n = vertical ? Math.min(d.rows, Math.max(0, size.rows - a.r1)) : Math.min(d.cols, Math.max(0, size.cols - a.c1));
  const keys: Scalar[] = [];
  for (let i = 0; i < n; i++) keys.push(vertical ? areaAt(a, book, i, 0) : areaAt(a, book, 0, i));
  const at = position(x, keys, approx ? 1 : 0);
  if (at < 0) return err("#N/A");
  return vertical ? areaAt(a, book, at, idx) : areaAt(a, book, idx, at);
}
