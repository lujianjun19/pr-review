import { cached } from "./cache";

export interface User {
  id: string;
  deleted: boolean;
}

export function getUser(
  id: string,
  includeDeleted: boolean,
  load: (id: string, includeDeleted: boolean) => User | undefined,
): User | undefined {
  const key = `user:${id}`;
  return cached(key, () => load(id, includeDeleted), 300);
}
