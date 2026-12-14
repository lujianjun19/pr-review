import { splitRow } from "./csv";

export interface Row {
  id: string;
  name: string;
}

export function parseRows(text: string): Row[] {
  const lines = text.split("\n").filter((line) => line.length > 0);
  return lines.slice(1).map((line) => {
    const [id, name] = splitRow(line);
    return { id, name };
  });
}
