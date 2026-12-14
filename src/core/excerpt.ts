/**
 * Bounded views of long source lines.
 *
 * A line cap alone does not bound what a reviewer sees: one line of minified
 * or generated code can be megabytes long. Cutting such a line at its start
 * hides whatever made it interesting, such as the search match, so these views
 * are placed around a position instead, and say how much was left out.
 *
 * Positions and lengths are JavaScript string indices (UTF-16 code units),
 * reported to the reader as 1-based columns. A view never splits a surrogate
 * pair, so no character is shown as half of itself.
 */

export interface Span {
  index: number;
  length: number;
}

function isHigh(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLow(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Moves a start index forward so it does not begin inside a surrogate pair. */
function safeStart(text: string, index: number): number {
  if (index > 0 && index < text.length && isLow(text.charCodeAt(index)) && isHigh(text.charCodeAt(index - 1))) {
    return index + 1;
  }
  return index;
}

/** Moves an end index (exclusive) back so it does not end inside a surrogate pair. */
function safeEnd(text: string, index: number): number {
  if (index > 0 && index < text.length && isLow(text.charCodeAt(index)) && isHigh(text.charCodeAt(index - 1))) {
    return index - 1;
  }
  return index;
}

const POSIX_CLASSES: Record<string, string> = {
  alnum: "A-Za-z0-9",
  alpha: "A-Za-z",
  blank: " \\t",
  digit: "0-9",
  lower: "a-z",
  punct: "!-\\/:-@\\[-`{-~",
  space: " \\t\\r\\n\\v\\f",
  upper: "A-Z",
  xdigit: "0-9A-Fa-f",
};

/**
 * Finds the first match of a search pattern in one line.
 *
 * `git grep` has already decided that the line matches; this only finds where,
 * so the view can be placed on it. A literal is found exactly. A POSIX
 * extended expression is approximated with a JavaScript one, translating the
 * common bracket classes; when that fails, the position is unknown and the
 * caller falls back to the start of the line.
 */
export function firstMatch(line: string, pattern: string, regex: boolean): Span | undefined {
  if (!regex) {
    const index = line.indexOf(pattern);
    return index < 0 ? undefined : { index, length: pattern.length };
  }
  let expression: RegExp;
  try {
    const translated = pattern.replace(/\[:(\w+):\]/g, (whole, name: string) => POSIX_CLASSES[name] ?? whole);
    expression = new RegExp(translated);
  } catch {
    return undefined;
  }
  const hit = expression.exec(line);
  return hit ? { index: hit.index, length: hit[0].length } : undefined;
}

export interface Excerpt {
  text: string;
  /** 1-based column of the first character shown. */
  startColumn: number;
  /** Characters left out before and after the shown part. */
  before: number;
  after: number;
}

/**
 * Shows at most `width` characters of a line, around a span within it.
 *
 * The span gets priority; what is left of the width is split evenly before and
 * after it. A span wider than the view shows its start. Without a span, the
 * view starts at the beginning of the line.
 */
export function excerptAround(line: string, width: number, span?: Span): Excerpt {
  if (line.length <= width) return { text: line, startColumn: 1, before: 0, after: 0 };
  let start = 0;
  if (span) {
    if (span.length >= width) {
      start = span.index;
    } else {
      const spare = width - span.length;
      start = span.index - Math.floor(spare / 2);
    }
    start = Math.max(0, Math.min(start, line.length - width));
  }
  start = safeStart(line, start);
  const end = safeEnd(line, Math.min(line.length, start + width));
  return { text: line.slice(start, end), startColumn: start + 1, before: start, after: line.length - end };
}

/** Renders an excerpt with markers for the parts left out. */
export function renderExcerpt(excerpt: Excerpt): string {
  const head = excerpt.before > 0 ? `[… ${excerpt.before} chars] ` : "";
  const tail = excerpt.after > 0 ? ` [… ${excerpt.after} chars]` : "";
  return `${head}${excerpt.text}${tail}`;
}

/**
 * Reads up to `width` characters of a line from a 1-based column.
 *
 * Lets a reviewer continue a line that a context read or a search shortened,
 * in bounded steps, instead of reading the whole line at once.
 */
export function sliceFromColumn(line: string, column: number, width: number): Excerpt {
  const start = safeStart(line, Math.min(Math.max(0, column - 1), line.length));
  const end = safeEnd(line, Math.min(line.length, start + width));
  return { text: line.slice(start, end), startColumn: start + 1, before: start, after: line.length - end };
}
