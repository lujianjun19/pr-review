import { splitRow } from "./csv";

export interface Row {
  id: string;
  name: string;
}

const HEADER = ["id", "name"];

export function parseRows(text: string): Row[] {
  const lines = text.split("\n").filter((line) => line.length > 0);
  const header = splitRow(lines[0] ?? "");
  if (header.join(",") !== HEADER.join(",")) {
    throw new Error(`unexpected header: ${lines[0]}`);
  }
  return lines.slice(1).map((line) => {
    const [id, name] = splitRow(line);
    return { id, name };
  });
}
