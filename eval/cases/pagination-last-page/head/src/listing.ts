export interface Page<T> {
  items: T[];
  page: number;
  pageCount: number;
}

export function paginate<T>(items: T[], size: number, page: number): Page<T> {
  if (size <= 0) {
    throw new RangeError("size must be positive");
  }
  const pageCount = Math.max(1, Math.ceil(items.length / size));
  const start = (page - 1) * size;
  return { items: items.slice(start, start + size), page, pageCount };
}

/** Collects every item by walking the pages in order. */
export function listAll<T>(fetchPage: (page: number) => Page<T>): T[] {
  const first = fetchPage(1);
  const all = [...first.items];
  for (let page = 2; page < first.pageCount; page++) {
    all.push(...fetchPage(page).items);
  }
  return all;
}
