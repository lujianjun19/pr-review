const entries = new Map<string, string>();

export function read(key: string): string | undefined {
  return entries.get(key);
}

export function write(key: string, value: string): void {
  entries.set(key, value);
}
