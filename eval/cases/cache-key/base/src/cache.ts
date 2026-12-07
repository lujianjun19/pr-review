interface Entry<V> {
  value: V;
}

const store = new Map<string, Entry<unknown>>();

export function cached<V>(key: string, load: () => V): V {
  const hit = store.get(key) as Entry<V> | undefined;
  if (hit) return hit.value;
  const value = load();
  store.set(key, { value });
  return value;
}
