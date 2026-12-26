// RFC 4180 CSV reading and writing. Handles quoted fields, escaped quotes, CRLF and a UTF-8 BOM.

export class CsvError extends Error {
  constructor(message, file = null) {
    super(file ? `${file}: ${message}` : message);
    this.name = "CsvError";
    this.file = file;
  }
}

/** Parses CSV text into arrays of cells. Blank lines are skipped. */
export function parseCsvRows(text, { maxRows = 100_000, file = null } = {}) {
  const input = text.replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  let index = 0;

  const endRow = () => {
    row.push(cell);
    cell = "";
    if (row.length > 1 || row[0] !== "") {
      rows.push(row);
      if (rows.length > maxRows) throw new CsvError(`more than ${maxRows} rows`, file);
    }
    row = [];
  };

  while (index < input.length) {
    const char = input[index];
    if (quoted) {
      if (char === '"') {
        if (input[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += char;
      }
    } else if (char === '"' && cell === "") {
      quoted = true;
    } else if (char === ",") {
      row.push(cell);
      cell = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && input[index + 1] === "\n") index += 1;
      endRow();
    } else {
      cell += char;
    }
    index += 1;
  }
  if (quoted) throw new CsvError("unterminated quoted field", file);
  if (cell !== "" || row.length > 0) endRow();
  return rows;
}

/**
 * Parses CSV with a header row into objects keyed by lower-cased header.
 * When a header repeats, the first non-empty value wins.
 */
export function parseCsvRecords(text, options = {}) {
  if (!text.replace(/^\uFEFF/, "").trim()) return [];
  const [header = [], ...rows] = parseCsvRows(text, options);
  const keys = header.map((name) => name.trim().toLowerCase().replace(/\s+/g, " "));
  return rows.map((cells) => {
    const record = {};
    keys.forEach((key, column) => {
      if (key && !record[key]) record[key] = (cells[column] ?? "").trim();
    });
    return record;
  });
}

function escapeCell(value) {
  if (value === null || value === undefined) return "";
  const text = String(value);
  return /[",\r\n]/.test(text) || /^\s|\s$/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** Writes rows (objects) as CSV with the given column order and a trailing newline. */
export function toCsv(columns, rows) {
  const lines = [columns.join(",")];
  for (const row of rows) lines.push(columns.map((column) => escapeCell(row[column])).join(","));
  return `${lines.join("\n")}\n`;
}
