/**
 * Splits one CSV row into fields. Quoting is not supported.
 * Fields are returned as written, without copying, for large imports.
 */
export function splitRow(line: string): string[] {
  return line.split(",");
}
