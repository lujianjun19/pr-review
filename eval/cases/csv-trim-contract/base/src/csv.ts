/** Splits one CSV row into fields. Quoting is not supported. */
export function splitRow(line: string): string[] {
  return line.split(",").map((field) => field.trim());
}
