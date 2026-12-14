/**
 * CSV as RFC 4180 writes it: fields separated by commas, records by CRLF or LF; a field in double
 * quotes may hold commas, line breaks and doubled quotes (""). A BOM is dropped. Lenient where it
 * costs nothing (a quote inside an unquoted field is kept as it is); an unclosed quote is an error.
 */

export class CsvError extends Error {
  constructor(message: string, readonly line: number) {
    super(message);
  }
}

export function parseCsv(text: string): string[][] {
  const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let i = 0;
  let line = 1;
  const n = s.length;
  // A file that ends with a line break has no empty last record.
  const endRecord = () => {
    row.push(field);
    rows.push(row);
    row = [];
    field = "";
  };
  while (i < n) {
    const ch = s[i]!;
    if (ch === '"' && field === "") {
      // A quoted field.
      const start = line;
      i++;
      for (;;) {
        if (i >= n) throw new CsvError(`a quote opened on line ${start} is never closed`, start);
        const q = s[i]!;
        if (q === '"') {
          if (s[i + 1] === '"') {
            field += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        if (q === "\n") line++;
        field += q;
        i++;
      }
      // Anything up to the next separator is kept (lenient).
      while (i < n && s[i] !== "," && s[i] !== "\n" && s[i] !== "\r") field += s[i++];
      continue;
    }
    if (ch === ",") {
      row.push(field);
      field = "";
      i++;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      endRecord();
      i += ch === "\r" && s[i + 1] === "\n" ? 2 : 1;
      line++;
      continue;
    }
    field += ch;
    i++;
  }
  if (field !== "" || row.length) endRecord();
  return rows;
}

/** One field as CSV writes it: quoted when it holds a comma, a quote, a line break or edge spaces. */
export function csvField(s: string): string {
  return /[",\r\n]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsvText(rows: string[][]): string {
  return rows.map((r) => r.map(csvField).join(",")).join("\r\n") + (rows.length ? "\r\n" : "");
}
