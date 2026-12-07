/**
 * Summaries of pull request status checks.
 *
 * Azure DevOps keeps every status a service ever posted on a pull request: a
 * build that was queued, ran, failed, and was later re-run successfully leaves
 * all of those records behind. Counting them all reports failures that no
 * longer apply. What a reviewer needs is the current state of each check, so
 * statuses are reduced to the latest one per check context.
 */

export interface StatusRecord {
  id?: number;
  state: string;
  description?: string;
  context?: { name?: string; genre?: string };
  creationDate?: string;
  updatedDate?: string;
}

function checkKey(status: StatusRecord): string {
  const genre = status.context?.genre ?? "";
  const name = status.context?.name ?? "";
  return genre || name ? `${genre}/${name}` : "(unnamed)";
}

function checkLabel(status: StatusRecord): string {
  const genre = status.context?.genre;
  const name = status.context?.name ?? "(unnamed)";
  return genre ? `${genre}/${name}` : name;
}

function timeOf(status: StatusRecord): number {
  const stamp = Date.parse(status.updatedDate ?? status.creationDate ?? "");
  return Number.isFinite(stamp) ? stamp : Number.NEGATIVE_INFINITY;
}

/** The most recent status of every check, newest timestamp first, then highest id. */
export function latestStatuses<T extends StatusRecord>(statuses: T[]): T[] {
  const latest = new Map<string, T>();
  for (const status of statuses) {
    const key = checkKey(status);
    const current = latest.get(key);
    if (
      !current ||
      timeOf(status) > timeOf(current) ||
      (timeOf(status) === timeOf(current) && (status.id ?? 0) > (current.id ?? 0))
    ) {
      latest.set(key, status);
    }
  }
  return [...latest.values()];
}

/** One line: the current state of each check, naming any that did not succeed. */
export function summarizeStatuses(statuses: StatusRecord[]): string {
  if (statuses.length === 0) return "none reported";
  const latest = latestStatuses(statuses);
  const counts = new Map<string, number>();
  for (const status of latest) {
    const state = (status.state || "unknown").toLowerCase();
    counts.set(state, (counts.get(state) ?? 0) + 1);
  }
  const states = [...counts].map(([state, count]) => `${state} x${count}`).join(", ");
  const history =
    statuses.length > latest.length ? ` (latest of ${statuses.length} status updates)` : "";
  const open = latest
    .filter((status) => status.state.toLowerCase() !== "succeeded")
    .map((status) => `${checkLabel(status)} ${status.state.toLowerCase()}`);
  return `${states} across ${latest.length} check(s)${history}` + (open.length > 0 ? ` · ${open.slice(0, 5).join("; ")}` : "");
}
