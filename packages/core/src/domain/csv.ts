/** Formula-injection prefixes that spreadsheet apps interpret as formulas. */
const FORMULA_PREFIX = /^[=+\-@]/;

/**
 * RFC 4180-style cell escaping plus a spreadsheet formula-injection guard.
 * Null/undefined become an empty cell; a formula-looking value gets a leading
 * apostrophe so Excel/Sheets treat it as text. The apostrophe is inside the
 * quotes when the cell also needs comma/quote/newline escaping.
 */
export function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? "" : String(value);
  if (FORMULA_PREFIX.test(text)) {
    text = `'${text}`;
  }
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/** Builds a UTF-8-with-BOM CSV with CRLF row endings. */
export function buildCsv(header: string[], rows: unknown[][]): string {
  const lines = [
    header.map(csvCell).join(","),
    ...rows.map((row) => row.map(csvCell).join(",")),
  ];
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}
