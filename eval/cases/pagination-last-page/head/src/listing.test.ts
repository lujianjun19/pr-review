import { listAll, paginate } from "./listing";

const items = Array.from({ length: 8 }, (_, i) => i);

test("listAll returns a single page unchanged", () => {
  expect(listAll((page) => paginate(items, 10, page))).toEqual(items);
});

test("paginate rejects a zero page size", () => {
  expect(() => paginate(items, 0, 1)).toThrow(RangeError);
});
