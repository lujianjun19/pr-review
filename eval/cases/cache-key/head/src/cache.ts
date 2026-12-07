interface Entry<V> {
  value: V;
  expires: number;
}

const store = new Map<string, Entry<unknown>>();

/** Returns the cached value for key, loading it when absent or older than ttlSeconds. */
export function cached<V>(key: string, load: () => V, ttlSeconds = 60): V {
  const hit = store.get(key) as Entry<V> | undefined;
  if (hit && hit.expires > Date.now()) return hit.value;
  const value = load();
  store.set(key, {
    value,
    expires: Date.now() + ttlSeconds,
  });
  return value;
}
