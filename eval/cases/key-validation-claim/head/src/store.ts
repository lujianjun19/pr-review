const entries = new Map<string, string>();
const KEY = /^[a-z0-9:_-]{1,64}$/;

function checkKey(key: string): void {
  if (!KEY.test(key)) throw new Error(`invalid key: ${JSON.stringify(key)}`);
}

export function read(key: string): string | undefined {
  checkKey(key);
  return entries.get(key);
}

export function write(key: string, value: string): void {
  entries.set(key, value);
}
