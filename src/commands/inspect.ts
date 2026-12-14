import { RunStore } from "../core/store.ts";
import { fileDiff, grepAtRev, grepFilesAtRev, pathKind, showFile } from "../core/git.ts";
import type { GrepMatch } from "../core/git.ts";
import { excerptAround, firstMatch, renderExcerpt, sliceFromColumn } from "../core/excerpt.ts";
import { annotateDiff } from "../core/payload.ts";
import type { RunMeta } from "../types.ts";

/** Lines returned by `prr context` when no explicit range is given. */
export const DEFAULT_CONTEXT_LINES = 120;

/** Hard ceiling for a single context read, however wide the request. */
export const MAX_CONTEXT_LINES = 500;

/**
 * Most characters of one source line `prr context` prints.
 *
 * A line cap alone does not bound a read: one line of minified or generated
 * code can be megabytes long.
 */
export const MAX_LINE_CHARS = 400;

/** Most characters one `prr context` read prints, however the lines are shaped. */
export const MAX_CONTEXT_CHARS = 40_000;

/** Characters of one line a `prr context --column` read prints. */
export const COLUMN_READ_CHARS = 4_000;

/** Characters of a matching line `prr grep` prints, placed around the first match. */
export const GREP_EXCERPT_CHARS = 200;

/** Most annotated lines `prr diff` prints before pointing at `prr context`. */
export const MAX_DIFF_LINES = 1000;

/** Which side of the comparison a read targets. */
export type RevisionSide = "source" | "base";

export function parseSide(value: string | undefined): RevisionSide {
  if (value === undefined || value === "source") return "source";
  if (value === "base") return "base";
  throw new Error(`--rev must be "source" or "base", not "${value}".`);
}

function revisionOf(meta: RunMeta, side: RevisionSide): string {
  return side === "base" ? meta.baseSHA : meta.sourceSHA;
}

/** Labels a base read so its line numbers are never mistaken for comment anchors. */
function sideLabel(meta: RunMeta, side: RevisionSide): string {
  const sha = revisionOf(meta, side).slice(0, 10);
  return side === "base"
    ? `base ${sha} (pre-change; not an anchor)`
    : sha;
}

export interface ContextArgs {
  path: string;
  start?: number;
  end?: number;
  /** Reads line `start` only, from this 1-based column. */
  column?: number;
  side?: RevisionSide;
  dir?: string;
}

/**
 * Reads a window of one file at the source or base revision.
 *
 * The base side answers "what did this do before", which a diff only shows
 * around the changed lines. A renamed file is looked up under its old name on
 * the base side, since that is the name it had there.
 */
export async function readContext(args: ContextArgs): Promise<string> {
  const store = await RunStore.open(args.dir);
  const meta = await store.meta();
  const side = args.side ?? "source";
  let path = args.path.replace(/^\//, "");
  const rev = revisionOf(meta, side);
  if ((await pathKind(meta.repoRoot, rev, path)) === "directory") {
    throw new Error(
      `${path} is a directory at ${side} ${rev.slice(0, 10)}; pass a file path ` +
        "(prr grep <symbol> --path <dir> --files-only lists files that mention a symbol).",
    );
  }
  let content = await showFile(meta.repoRoot, rev, path);
  if (!content && side === "base") {
    const renamed = (await store.readFiles()).find((f) => f.path === path && f.oldPath);
    if (renamed?.oldPath) {
      content = await showFile(meta.repoRoot, rev, renamed.oldPath);
      if (content) path = renamed.oldPath;
    }
  }
  if (!content) {
    if ((await pathKind(meta.repoRoot, rev, path)) === "file") return `${path} @ ${sideLabel(meta, side)} is empty`;
    throw new Error(`${path} does not exist at ${side} ${rev.slice(0, 10)}.`);
  }

  const lines = content.split("\n");
  if (args.column !== undefined) return readColumns(path, sideLabel(meta, side), lines, args);
  const start = Math.max(1, args.start ?? 1);
  // A default window that answers "what does this function do" without pulling a
  // whole file into the conversation. An explicit --end may widen it up to the
  // hard cap, so one read cannot flood the context either way.
  const requestedEnd = args.end ?? start + DEFAULT_CONTEXT_LINES - 1;
  let end = Math.min(lines.length, requestedEnd, start + MAX_CONTEXT_LINES - 1);
  const slice: string[] = [];
  let chars = 0;
  let clipped = 0;
  for (let n = start; n <= end; n++) {
    let line = lines[n - 1];
    if (line.length > MAX_LINE_CHARS) {
      line = `${line.slice(0, MAX_LINE_CHARS)} … [${line.length - MAX_LINE_CHARS} more chars]`;
      clipped++;
    }
    const rendered = `${String(n).padStart(5, " ")} ${line}`;
    if (slice.length > 0 && chars + rendered.length > MAX_CONTEXT_CHARS) {
      // Stop on a whole line so the next read can start exactly where this ended.
      end = n - 1;
      break;
    }
    slice.push(rendered);
    chars += rendered.length + 1;
  }
  const notes: string[] = [];
  if (end < lines.length) notes.push(`... ${lines.length - end} more line(s); continue with --start ${end + 1}`);
  if (clipped > 0) {
    notes.push(
      `(${clipped} long line(s) shortened; quote evidence from the shown part only, or read on with ` +
        `--start <line> --column ${MAX_LINE_CHARS + 1})`,
    );
  }
  const suffix = notes.length > 0 ? `\n${notes.join("\n")}` : "";
  return `${path} @ ${sideLabel(meta, side)} lines ${start}-${end} of ${lines.length}\n${slice.join("\n")}${suffix}`;
}

/**
 * Reads part of one long line, from a column.
 *
 * A normal read shortens long lines and a search shows only the part around
 * its match, so the rest of a minified or generated line would otherwise be
 * out of reach. This continues it in bounded steps.
 */
function readColumns(path: string, at: string, lines: string[], args: ContextArgs): string {
  if (args.start === undefined) throw new Error("--column needs --start <line>: it reads one line.");
  if (args.end !== undefined) throw new Error("--column reads one line; omit --end.");
  const column = args.column!;
  if (!Number.isInteger(column) || column < 1) throw new Error("--column must be a positive integer.");
  const lineNumber = args.start;
  if (lineNumber < 1 || lineNumber > lines.length) {
    throw new Error(`${path} has ${lines.length} line(s); --start ${lineNumber} is outside it.`);
  }
  const line = lines[lineNumber - 1];
  if (column > line.length + 1) {
    throw new Error(`line ${lineNumber} of ${path} has ${line.length} characters; --column ${column} is past its end.`);
  }
  const part = sliceFromColumn(line, column, COLUMN_READ_CHARS);
  const last = part.startColumn + part.text.length - 1;
  const header =
    `${path} @ ${at} line ${lineNumber} columns ${part.startColumn}-${last} of ${line.length}`;
  const more =
    part.after > 0
      ? `\n... ${part.after} more char(s); continue with --start ${lineNumber} --column ${last + 1}`
      : "";
  return `${header}\n${String(lineNumber).padStart(5, " ")} ${part.text}${more}`;
}

export interface GrepArgs {
  pattern: string;
  path?: string;
  regex?: boolean;
  filesOnly?: boolean;
  max?: number;
  side?: RevisionSide;
  dir?: string;
}

/**
 * Searches the source or base revision for a symbol or literal.
 *
 * The repository often holds only the two fetched commits with no checkout, so
 * an ordinary grep over the working tree finds nothing. This searches the tree
 * the review is actually about; the base side finds callers the change removed
 * or a definition as it was before.
 */
export async function searchRevision(args: GrepArgs): Promise<string> {
  const store = await RunStore.open(args.dir);
  const meta = await store.meta();
  const side = args.side ?? "source";
  const rev = revisionOf(meta, side);
  const max = args.max ?? 100;
  const opts = {
    regex: args.regex === true,
    ...(args.path ? { pathspec: [args.path] } : {}),
    max,
  };
  const at = sideLabel(meta, side);
  const mode = args.regex ? "regex" : "literal";
  const scope = args.path ? ` in ${args.path}` : "";

  if (args.filesOnly) {
    const { files, truncated } = await grepFilesAtRev(meta.repoRoot, rev, args.pattern, opts);
    if (files.length === 0) return noMatch(args.pattern, mode, scope, at);
    const header = `${files.length} file(s) match ${JSON.stringify(args.pattern)} (${mode})${scope} at ${at}`;
    return truncated
      ? `${header} (capped at ${max}; narrow with --path)\n${files.join("\n")}`
      : `${header}\n${files.join("\n")}`;
  }

  const { matches, truncated } = await grepAtRev(meta.repoRoot, rev, args.pattern, opts);
  if (matches.length === 0) return noMatch(args.pattern, mode, scope, at);

  const lines = matches.map((m) => renderMatch(m, args.pattern, args.regex === true));
  const header = `${matches.length} match(es) for ${JSON.stringify(args.pattern)} (${mode})${scope} at ${at}`;
  const long = matches.some((m) => m.text.length > GREP_EXCERPT_CHARS);
  const hint = long
    ? "\n(long lines show the part around the first match; read more with " +
      "prr context --path <p> --start <line> --column <n>)"
    : "";
  return truncated
    ? `${header} (capped at ${max}; narrow with --path or --files-only)\n${lines.join("\n")}${hint}`
    : `${header}\n${lines.join("\n")}${hint}`;
}

/**
 * One search hit, bounded around the match.
 *
 * Cutting a long line at its start would report a match the reader cannot see,
 * so the view is placed on the first match, and its column is given for a
 * follow-up read.
 */
function renderMatch(match: GrepMatch, pattern: string, regex: boolean): string {
  if (match.text.length <= GREP_EXCERPT_CHARS) return `${match.path}:${match.line}: ${match.text}`;
  const span = firstMatch(match.text, pattern, regex);
  const excerpt = excerptAround(match.text, GREP_EXCERPT_CHARS, span);
  const where = span
    ? `match at column ${match.indent + span.index + 1}`
    : "match position unknown";
  const length = match.indent + match.text.length;
  return `${match.path}:${match.line}: ${renderExcerpt(excerpt)} (${where} of ${length})`;
}

/**
 * Reports an empty search with what was searched.
 *
 * "No match" is only evidence about this exact search: a literal search for a
 * regular expression, or one path, says nothing about the rest of the code.
 */
function noMatch(pattern: string, mode: string, scope: string, at: string): string {
  const hint =
    mode === "literal" && /[\\^$.|?*+()[\]{}]/.test(pattern)
      ? "; the pattern was matched literally, pass --regex to use it as a regular expression"
      : "";
  return `no ${mode} match for ${JSON.stringify(pattern)}${scope} at ${at}${hint}`;
}

/**
 * Prints the annotated diff of another changed file in the run.
 *
 * A batch payload holds only its own files. When a change there depends on a
 * file reviewed in another batch, or not reviewed at all, this shows what that
 * file's change actually is, numbered exactly like a payload. Files withheld
 * from review for privacy or because they are binary stay withheld.
 */
export async function changedFileDiff(args: { path: string; dir?: string }): Promise<string> {
  const store = await RunStore.open(args.dir);
  const meta = await store.meta();
  const path = args.path.replace(/^\//, "");
  const files = await store.readFiles();
  const file = files.find((f) => f.path === path || f.oldPath === path);
  if (!file) {
    throw new Error(
      `${path} is not a changed file in this review. Use \`prr context --path ${path}\` to read ` +
        "unchanged code.",
    );
  }
  if (file.reason === "secret-path" || file.binary) {
    throw new Error(`${file.path} was withheld from review (${file.reason}); its diff is not shown.`);
  }

  const batch = (await store.readBatches()).find((b) => b.files.includes(file.path));
  const where = batch ? `batch ${batch.id}` : `not reviewed (${file.reason})`;
  const renamed = file.oldPath && file.oldPath !== file.path ? ` from ${file.oldPath}` : "";
  const annotated = annotateDiff(
    await fileDiff(meta.repoRoot, meta.baseSHA, meta.sourceSHA, file.path),
  ).split("\n");
  const shown = annotated.slice(0, MAX_DIFF_LINES);
  const header =
    `${file.path} · ${file.status}${renamed} +${file.adds} -${file.dels} · ${where} · ` +
    `source ${meta.sourceSHA.slice(0, 10)}`;
  const suffix =
    annotated.length > shown.length
      ? `\n... ${annotated.length - shown.length} more diff line(s); read the rest with prr context`
      : "";
  return `${header}\n${shown.join("\n")}${suffix}`;
}
