#!/usr/bin/env node

// src/commands/prepare.ts
import { readFile as readFile4 } from "node:fs/promises";
import { existsSync as existsSync4 } from "node:fs";
import { basename, join as join6, resolve as resolve3 } from "node:path";

// src/util/proc.ts
import { execFile } from "node:child_process";
import { promisify } from "node:util";
var execFileAsync = promisify(execFile);
var ProcError = class extends Error {
  stderr;
  code;
  constructor(message, stderr, code) {
    super(message);
    this.stderr = stderr;
    this.code = code;
  }
};
var REDACTED = "***";
function redact(text, secrets = []) {
  let out = text;
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join(REDACTED);
  }
  return out.replace(/(Authorization:\s*(?:[A-Za-z]+\s+)?)(?!\*\*\*)\S+/gi, `$1${REDACTED}`);
}
function procError(cmd, args, stderr, fallback, code, secrets) {
  const safeStderr = redact(stderr, secrets);
  return new ProcError(
    redact(`${cmd} ${args.join(" ")} failed: ${safeStderr || fallback}`, secrets),
    safeStderr,
    code
  );
}
async function run(cmd, args, opts = {}) {
  try {
    const { stdout } = await execFileAsync(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ? { ...process.env, ...opts.env } : process.env,
      maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024,
      encoding: "utf8"
    });
    return stdout.trimEnd();
  } catch (err) {
    const e = err;
    const code = typeof e.code === "number" ? e.code : null;
    if (code !== null && opts.okExitCodes?.includes(code)) {
      return (e.stdout ?? "").toString().trimEnd();
    }
    if (opts.allowFailure) return "";
    const stderr = (e.stderr ?? "").toString().trim();
    throw procError(cmd, args, stderr, e.message, code, opts.secrets);
  }
}
async function runBytes(cmd, args, opts = {}) {
  try {
    const { stdout } = await execFileAsync(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ? { ...process.env, ...opts.env } : process.env,
      maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024,
      encoding: "buffer"
    });
    return stdout;
  } catch (err) {
    if (opts.allowFailure) return Buffer.alloc(0);
    const e = err;
    const stderr = (e.stderr ?? "").toString().trim();
    throw procError(
      cmd,
      args,
      stderr,
      e.message,
      typeof e.code === "number" ? e.code : null,
      opts.secrets
    );
  }
}

// src/ado/auth.ts
var ADO_RESOURCE = "499b84ac-1321-427f-aa17-267ca6975798";
var cached;
async function getCredential() {
  if (cached) return cached;
  const pat = process.env.AZURE_DEVOPS_EXT_PAT || process.env.AZURE_DEVOPS_PAT || process.env.SYSTEM_ACCESSTOKEN;
  if (pat && pat.trim()) {
    const basic = Buffer.from(`:${pat.trim()}`).toString("base64");
    cached = { header: `Basic ${basic}`, source: "pat-env" };
    return cached;
  }
  let token;
  try {
    token = await run("az", [
      "account",
      "get-access-token",
      "--resource",
      ADO_RESOURCE,
      "--query",
      "accessToken",
      "-o",
      "tsv"
    ]);
  } catch {
    throw new Error(
      "No Azure DevOps credential. Set AZURE_DEVOPS_EXT_PAT, or run `az login` so `az account get-access-token` can issue a token."
    );
  }
  token = token.replace(/[\r\n]/g, "").trim();
  if (!token) throw new Error("az returned an empty access token; run `az login` again.");
  cached = { header: `Bearer ${token}`, source: "az-cli" };
  return cached;
}

// src/ado/client.ts
var API_VERSION = "7.1";
var WORK_ITEM_FIELDS = [
  "System.Title",
  "System.WorkItemType",
  "System.State",
  "System.Description",
  "Microsoft.VSTS.Common.AcceptanceCriteria",
  "Microsoft.VSTS.TCM.ReproSteps"
];
var AdoClient = class {
  target;
  constructor(target) {
    this.target = target;
  }
  base() {
    const { org, project, repo } = this.target;
    return `https://dev.azure.com/${encodeURIComponent(org)}/${encodeURIComponent(project)}/_apis/git/repositories/${encodeURIComponent(repo)}`;
  }
  async request(path, init) {
    const url = `${this.base()}${path}${path.includes("?") ? "&" : "?"}api-version=${API_VERSION}`;
    return this.requestUrl(url, init);
  }
  async requestUrl(url, init) {
    const cred = await getCredential();
    const res = await fetch(url, {
      ...init,
      headers: {
        Authorization: cred.header,
        Accept: "application/json",
        ...init?.body ? { "Content-Type": "application/json" } : {},
        ...init?.headers
      }
    });
    if (!res.ok) {
      const body = (await res.text()).slice(0, 400);
      throw new Error(`Azure DevOps ${res.status} ${res.statusText} for ${url}
${body}`);
    }
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(
        `Azure DevOps returned a non-JSON response for ${url}. The credential is probably not valid for this organization.`
      );
    }
  }
  getPullRequest(prId) {
    return this.request(`/pullRequests/${prId}`);
  }
  async listIterations(prId) {
    const res = await this.request(`/pullRequests/${prId}/iterations`);
    return res.value ?? [];
  }
  async listIterationChanges(prId, iterationId, compareTo) {
    const query = new URLSearchParams({ $top: "2000" });
    if (compareTo !== void 0) query.set("$compareTo", String(compareTo));
    const res = await this.request(
      `/pullRequests/${prId}/iterations/${iterationId}/changes?${query.toString()}`
    );
    return res.changeEntries ?? [];
  }
  async listThreads(prId) {
    const res = await this.request(`/pullRequests/${prId}/threads`);
    return (res.value ?? []).map(normalizeThread);
  }
  async listPullRequestStatuses(prId) {
    const res = await this.request(`/pullRequests/${prId}/statuses`);
    return res.value ?? [];
  }
  async listPolicyEvaluations(prId, projectId) {
    const { org, project } = this.target;
    const artifactId = `vstfs:///CodeReview/CodeReviewId/${projectId}/${prId}`;
    const query = new URLSearchParams({ artifactId, "api-version": "7.1-preview.1" });
    const url = `https://dev.azure.com/${encodeURIComponent(org)}/${encodeURIComponent(project)}/_apis/policy/evaluations?${query.toString()}`;
    const res = await this.requestUrl(url);
    return res.value ?? [];
  }
  /** Ids of the work items linked to a pull request. */
  async listPullRequestWorkItemIds(prId) {
    const res = await this.request(
      `/pullRequests/${prId}/workitems`
    );
    return (res.value ?? []).map((ref) => Number(ref.id)).filter((id) => Number.isInteger(id) && id > 0);
  }
  /**
   * Reads the fields that state what a work item asks for.
   *
   * `errorPolicy=Omit` keeps one deleted or inaccessible item from failing the
   * whole request; it comes back as null and is dropped.
   */
  async getWorkItems(ids) {
    if (ids.length === 0) return [];
    const { org, project } = this.target;
    const query = new URLSearchParams({
      ids: ids.join(","),
      fields: WORK_ITEM_FIELDS.join(","),
      errorPolicy: "Omit",
      "api-version": API_VERSION
    });
    const url = `https://dev.azure.com/${encodeURIComponent(org)}/${encodeURIComponent(project)}/_apis/wit/workitems?${query.toString()}`;
    const res = await this.requestUrl(url);
    return (res.value ?? []).filter((item) => item !== null);
  }
  /** Creates a comment thread. The body is sent as JSON, so emoji survive intact. */
  createThread(prId, body) {
    return this.request(`/pullRequests/${prId}/threads`, {
      method: "POST",
      body: JSON.stringify(body)
    });
  }
  /**
   * Appends a comment to an existing thread.
   *
   * Corrections are replies rather than edits: the original comment stays
   * visible so a reader can see what was claimed and what it was replaced by.
   */
  replyToThread(prId, threadId, content) {
    return this.request(`/pullRequests/${prId}/threads/${threadId}/comments`, {
      method: "POST",
      body: JSON.stringify({ content, commentType: 1 })
    });
  }
  /** Changes a thread's status, e.g. to close a retracted finding. */
  setThreadStatus(prId, threadId, status2) {
    return this.request(
      `/pullRequests/${prId}/threads/${threadId}`,
      { method: "PATCH", body: JSON.stringify({ status: status2 }) }
    );
  }
};
var COMMENT_TYPES = ["unknown", "text", "codeChange", "system"];
var THREAD_STATUSES = [
  "unknown",
  "active",
  "fixed",
  "wontFix",
  "closed",
  "byDesign",
  "pending"
];
function enumName(value, names, fallback) {
  if (typeof value === "number") return names[value] ?? fallback;
  if (typeof value === "string" && value) return value;
  return fallback;
}
var BOT_HINT = /\b(bot|service|build|pipeline|automation|copilot|sonar)\b/i;
function normalizeThread(raw) {
  const comments = (raw.comments ?? []).filter((c) => !c.isDeleted).map((c) => ({
    author: c.author?.displayName ?? "unknown",
    type: enumName(c.commentType, COMMENT_TYPES, "text"),
    body: (c.content ?? "").trim()
  }));
  const ctx = raw.threadContext;
  const isSystem = comments.length > 0 && comments.every((c) => c.type === "system");
  const isBot = isSystem || comments.length > 0 && comments.every((c) => BOT_HINT.test(c.author));
  return {
    id: raw.id,
    path: ctx?.filePath ? ctx.filePath.replace(/^\//, "") : void 0,
    line: ctx?.rightFileStart?.line ?? ctx?.leftFileStart?.line,
    status: enumName(raw.status, THREAD_STATUSES, "unknown"),
    isDeleted: raw.isDeleted === true,
    isBot,
    comments
  };
}

// src/ado/url.ts
function decode(part) {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}
function parsePrUrl(input) {
  let url;
  try {
    url = new URL(input);
  } catch {
    return void 0;
  }
  const segments = url.pathname.split("/").filter(Boolean).map(decode);
  const host = url.hostname.toLowerCase();
  let org;
  let rest = segments;
  if (host === "dev.azure.com" || host.endsWith(".dev.azure.com")) {
    org = segments[0];
    rest = segments.slice(1);
  } else if (host.endsWith(".visualstudio.com")) {
    org = host.slice(0, -".visualstudio.com".length);
  } else {
    return void 0;
  }
  if (!org) return void 0;
  const gitIndex = rest.findIndex((s) => s === "_git");
  if (gitIndex < 1) return void 0;
  let projectSegments = rest.slice(0, gitIndex).filter((s) => s !== "_apis");
  if (projectSegments.length > 1 && projectSegments[0].toLowerCase() === "defaultcollection") {
    projectSegments = projectSegments.slice(1);
  }
  const project = projectSegments.join("/");
  const repo = rest[gitIndex + 1];
  if (!project || !repo) return void 0;
  let prId;
  const prIndex = rest.findIndex((s) => s.toLowerCase() === "pullrequest");
  if (prIndex >= 0) {
    const raw = rest[prIndex + 1];
    const parsed = Number.parseInt(raw ?? "", 10);
    if (Number.isFinite(parsed)) prId = parsed;
  }
  return { org, project, repo, prId };
}
function parseRemoteUrl(remote) {
  const trimmed = remote.trim().replace(/\.git$/, "");
  const ssh = /^(?:ssh:\/\/)?git@ssh\.dev\.azure\.com[:/]v3\/(.+)$/.exec(trimmed);
  if (ssh) {
    const parts = ssh[1].split("/").map(decode).filter(Boolean);
    if (parts.length >= 3) {
      return { org: parts[0], project: parts.slice(1, -1).join("/"), repo: parts[parts.length - 1] };
    }
    return void 0;
  }
  const parsed = parsePrUrl(trimmed);
  if (parsed) return { org: parsed.org, project: parsed.project, repo: parsed.repo };
  return void 0;
}
function remoteUrlFor(target) {
  return `https://dev.azure.com/${encodeURIComponent(target.org)}/${encodeURIComponent(
    target.project
  )}/_git/${encodeURIComponent(target.repo)}`;
}
function webUrlFor(target, prId) {
  return `${remoteUrlFor(target)}/pullrequest/${prId}`;
}

// src/core/git.ts
import { mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
var objectOverlays = /* @__PURE__ */ new Map();
async function objectStoreOf(cwd) {
  const common = await run("git", ["rev-parse", "--git-common-dir"], { cwd });
  return join(isAbsolute(common) ? common : resolve(cwd, common), "objects");
}
function objectEnv(objects, alternates) {
  return {
    GIT_OBJECT_DIRECTORY: objects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates.join(delimiter)
  };
}
async function useSnapshotObjects(repo, objects) {
  objectOverlays.set(resolve(repo), objectEnv(objects, [await objectStoreOf(repo)]));
}
function withOverlay(opts) {
  const overlay = opts.cwd ? objectOverlays.get(resolve(opts.cwd)) : void 0;
  return overlay ? { ...opts, env: { ...overlay, ...opts.env } } : opts;
}
function run2(cmd, args, opts = {}) {
  return run(cmd, args, withOverlay(opts));
}
function runBytes2(cmd, args, opts = {}) {
  return runBytes(cmd, args, withOverlay(opts));
}
var WORKTREE = "WORKTREE";
function isWorktree(rev) {
  return rev === WORKTREE;
}
var PLAIN = ["-c", "core.quotepath=false", "-c", "color.ui=never"];
var PLAIN_DIFF = ["--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/"];
function diffArgs(...rest) {
  return [...PLAIN, "diff", ...PLAIN_DIFF, ...rest];
}
var SNIFF_BYTES = 8e3;
function looksBinary(content) {
  return content.subarray(0, SNIFF_BYTES).includes(0);
}
async function repoRoot(cwd) {
  return run2("git", ["rev-parse", "--show-toplevel"], { cwd });
}
async function remoteUrl(cwd, name = "origin") {
  return run2("git", ["remote", "get-url", name], { cwd, allowFailure: true });
}
async function revParse(cwd, ref) {
  const sha = await run2("git", ["rev-parse", ref], { cwd, allowFailure: true });
  if (!sha) throw new Error(`Cannot resolve "${ref}" in ${cwd}.`);
  return sha;
}
async function currentBranch(cwd) {
  const name = await run2("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
    cwd,
    allowFailure: true
  });
  return name === "HEAD" ? "" : name;
}
async function mergeBase(cwd, base, head) {
  const sha = await run2("git", ["merge-base", base, head], { cwd, allowFailure: true });
  if (!sha) {
    throw new Error(
      `No common ancestor between "${base}" and "${head}". Fetch the base branch first, or pass a ref that exists locally.`
    );
  }
  return sha;
}
async function hasCommit(cwd, sha) {
  const type = await run2("git", ["cat-file", "-t", sha], { cwd, allowFailure: true });
  return type === "commit";
}
async function fetchCommits(cwd, url, shas, authHeader) {
  const missing = [];
  for (const sha of shas) {
    if (!await hasCommit(cwd, sha)) missing.push(sha);
  }
  if (missing.length === 0) return;
  const shallow = await run2("git", ["rev-parse", "--is-shallow-repository"], { cwd });
  await run2(
    "git",
    [
      "-c",
      `http.extraHeader=Authorization: ${authHeader}`,
      "fetch",
      ...shallow === "true" ? ["--depth=1"] : [],
      "--no-tags",
      "--quiet",
      url,
      ...missing
    ],
    { cwd, secrets: [authHeader] }
  );
}
function splitZ(out) {
  return out.split("\0").filter((s) => s.length > 0);
}
var STATUS_MAP = {
  A: "add",
  M: "edit",
  D: "delete",
  R: "rename",
  C: "add",
  T: "edit"
};
async function listChanges(cwd, base, head) {
  const range2 = isWorktree(head) ? [base] : [base, head];
  const numstatOut = await run2("git", diffArgs("-M", "--numstat", "-z", ...range2), { cwd });
  const nameStatusOut = await run2("git", diffArgs("-M", "--name-status", "-z", ...range2), {
    cwd
  });
  const statusByPath = /* @__PURE__ */ new Map();
  const nsFields = splitZ(nameStatusOut);
  for (let i = 0; i < nsFields.length; ) {
    const code = nsFields[i++];
    const letter = code[0];
    if (letter === "R" || letter === "C") {
      const oldPath = nsFields[i++];
      const newPath = nsFields[i++];
      statusByPath.set(newPath, { status: STATUS_MAP[letter] ?? "edit", oldPath });
    } else {
      const path = nsFields[i++];
      statusByPath.set(path, { status: STATUS_MAP[letter] ?? "edit" });
    }
  }
  const changes = [];
  const nsNumstat = splitZ(numstatOut);
  for (let i = 0; i < nsNumstat.length; ) {
    const head3 = nsNumstat[i++];
    const parts = head3.split("	");
    const adds = parts[0];
    const dels = parts[1];
    let path = parts[2] ?? "";
    let oldPath;
    if (path === "") {
      oldPath = nsNumstat[i++];
      path = nsNumstat[i++];
    }
    const meta = statusByPath.get(path);
    const binary = adds === "-" || dels === "-";
    changes.push({
      path,
      oldPath: oldPath ?? meta?.oldPath,
      status: meta?.status ?? "edit",
      adds: binary ? 0 : Number.parseInt(adds, 10) || 0,
      dels: binary ? 0 : Number.parseInt(dels, 10) || 0,
      binary
    });
  }
  if (isWorktree(head)) {
    const deleted = new Map(
      changes.flatMap((c, i) => c.status === "delete" ? [[c.path, i]] : [])
    );
    const drop = /* @__PURE__ */ new Set();
    for (const untracked of await listUntracked(cwd)) {
      const index = deleted.get(untracked.path);
      if (index === void 0) {
        changes.push(untracked);
        continue;
      }
      const recreated = await recreatedNumstat(cwd, base, untracked.path);
      if (recreated) changes[index] = recreated;
      else drop.add(index);
    }
    return measureForcedBinaries(
      cwd,
      base,
      head,
      changes.filter((_, i) => !drop.has(i))
    );
  }
  return measureForcedBinaries(cwd, base, head, changes);
}
async function contentAt(cwd, rev, path) {
  if (isWorktree(rev)) {
    try {
      const handle = await open(join(cwd, path), "r");
      try {
        const buffer = Buffer.alloc(SNIFF_BYTES);
        const { bytesRead } = await handle.read(buffer, 0, SNIFF_BYTES, 0);
        return buffer.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    } catch {
      return void 0;
    }
  }
  const type = await run2("git", ["cat-file", "-t", `${rev}:${path}`], { cwd, allowFailure: true });
  if (type !== "blob") return void 0;
  try {
    return await runBytes2("git", ["cat-file", "blob", `${rev}:${path}`], { cwd });
  } catch {
    return Buffer.from([0]);
  }
}
async function sideContent(cwd, rev, path) {
  if (isWorktree(rev)) {
    try {
      return await readFile(join(cwd, path));
    } catch {
      return Buffer.alloc(0);
    }
  }
  return runBytes2("git", ["cat-file", "blob", `${rev}:${path}`], { cwd, allowFailure: true });
}
async function measureForcedBinaries(cwd, base, head, changes) {
  const out = [];
  for (const change of changes) {
    if (!change.binary) {
      out.push(change);
      continue;
    }
    const before = await contentAt(cwd, base, change.oldPath ?? change.path);
    const after = await contentAt(cwd, head, change.path);
    if (before && looksBinary(before) || after && looksBinary(after)) {
      out.push(change);
      continue;
    }
    const counts = await textNumstat(cwd, base, head, change);
    out.push({ ...change, binary: false, adds: counts.adds, dels: counts.dels });
  }
  return out;
}
async function textNumstat(cwd, base, head, change) {
  const dir = await mkdtemp(join(tmpdir(), "prr-text-"));
  try {
    const before = join(dir, "before");
    const after = join(dir, "after");
    await writeFile(before, await sideContent(cwd, base, change.oldPath ?? change.path));
    await writeFile(after, await sideContent(cwd, head, change.path));
    const numstat = await run2("git", diffArgs("--no-index", "--text", "--numstat", "--", before, after), {
      cwd,
      allowFailure: true,
      okExitCodes: [1]
    });
    const [adds, dels] = (numstat.split("\n")[0] ?? "").split("	");
    return { adds: Number.parseInt(adds ?? "", 10) || 0, dels: Number.parseInt(dels ?? "", 10) || 0 };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
async function listUntracked(cwd) {
  const out = await run2("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
    cwd,
    allowFailure: true
  });
  const paths = splitZ(out);
  const changes = [];
  for (const path of paths) {
    const numstat = await run2(
      "git",
      diffArgs("--no-index", "--numstat", "--", "/dev/null", path),
      { cwd, allowFailure: true, okExitCodes: [1] }
    );
    const [adds, dels] = (numstat.split("\n")[0] ?? "").split("	");
    const binary = adds === "-" || dels === "-";
    changes.push({
      path,
      status: "add",
      adds: binary ? 0 : Number.parseInt(adds ?? "", 10) || 0,
      dels: 0,
      binary
    });
  }
  return changes;
}
async function withBaseCopy(cwd, base, path, fn) {
  const dir = await mkdtemp(join(tmpdir(), "prr-base-"));
  const copy = join(dir, "base");
  try {
    await writeFile(copy, await runBytes2("git", ["cat-file", "blob", `${base}:${path}`], { cwd }));
    return await fn(copy);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
async function recreatedNumstat(cwd, base, path) {
  const numstat = await withBaseCopy(
    cwd,
    base,
    path,
    (copy) => run2("git", diffArgs("--no-index", "--numstat", "--", copy, path), {
      cwd,
      allowFailure: true,
      okExitCodes: [1]
    })
  );
  if (!numstat) return void 0;
  const [adds, dels] = (numstat.split("\n")[0] ?? "").split("	");
  const binary = adds === "-" || dels === "-";
  return {
    path,
    status: "edit",
    adds: binary ? 0 : Number.parseInt(adds ?? "", 10) || 0,
    dels: binary ? 0 : Number.parseInt(dels ?? "", 10) || 0,
    binary
  };
}
async function recreatedDiff(cwd, base, path, context) {
  const raw = await withBaseCopy(
    cwd,
    base,
    path,
    (copy) => run2("git", diffArgs("--no-index", "--text", `--unified=${context}`, "--", copy, path), {
      cwd,
      allowFailure: true,
      okExitCodes: [1]
    })
  );
  const body = raw.search(/^(@@|Binary files )/m);
  if (body < 0) return "";
  return [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, raw.slice(body)].join(
    "\n"
  );
}
async function isUntracked(cwd, path) {
  const out = await run2("git", ["ls-files", "--others", "--exclude-standard", "-z", "--", path], {
    cwd,
    allowFailure: true
  });
  return splitZ(out).includes(path);
}
async function fileDiff(cwd, base, head, path, context = 3) {
  if (isWorktree(head)) {
    const tracked = await run2(
      "git",
      diffArgs("-M", "--text", `--unified=${context}`, base, "--", path),
      { cwd, allowFailure: true }
    );
    if (tracked) {
      if (/^deleted file mode /m.test(tracked) && await isUntracked(cwd, path)) {
        return recreatedDiff(cwd, base, path, context);
      }
      return tracked;
    }
    return run2(
      "git",
      diffArgs("--no-index", "--text", `--unified=${context}`, "--", "/dev/null", path),
      { cwd, allowFailure: true, okExitCodes: [1] }
    );
  }
  return run2(
    "git",
    diffArgs("-M", "--text", `--unified=${context}`, base, head, "--", path),
    { cwd, allowFailure: true }
  );
}
function diffIdentity(diff) {
  const body = diff.search(/^(@@|Binary files )/m);
  return createHash("sha256").update(body < 0 ? diff : diff.slice(body)).digest("hex").slice(0, 16);
}
async function worktreeDrift(cwd, base, files) {
  const now = await listChanges(cwd, base, WORKTREE);
  const nowPaths = new Set(now.map((c) => c.path));
  const thenPaths = new Set(files.map((f) => f.path));
  const changed = [];
  for (const file of files) {
    if (file.decision !== "review" || file.diffHash === void 0 || !nowPaths.has(file.path)) {
      continue;
    }
    const diff = await fileDiff(cwd, base, WORKTREE, file.path);
    if (diffIdentity(diff) !== file.diffHash) changed.push(file.path);
  }
  return {
    added: [...nowPaths].filter((path) => !thenPaths.has(path)),
    removed: [...thenPaths].filter((path) => !nowPaths.has(path)),
    changed
  };
}
async function pathKind(cwd, rev, path) {
  if (isWorktree(rev)) {
    try {
      return (await stat(join(cwd, path))).isDirectory() ? "directory" : "file";
    } catch {
      return "missing";
    }
  }
  const type = await run2("git", ["cat-file", "-t", `${rev}:${path}`], { cwd, allowFailure: true });
  return type === "tree" ? "directory" : type === "blob" ? "file" : "missing";
}
async function showFile(cwd, sha, path) {
  if (isWorktree(sha)) {
    try {
      return await readFile(join(cwd, path), "utf8");
    } catch {
      return "";
    }
  }
  return run2("git", [...PLAIN, "show", "--no-textconv", `${sha}:${path}`], { cwd, allowFailure: true });
}
function parseGrepOutput(sha, out) {
  if (!out) return [];
  const prefix = sha ? `${sha}:` : "";
  const matches = [];
  for (const raw of out.split("\n")) {
    if (!raw) continue;
    const line = prefix && raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
    const first = line.indexOf(":");
    if (first < 0) continue;
    const second = line.indexOf(":", first + 1);
    if (second < 0) continue;
    const lineNumber = Number.parseInt(line.slice(first + 1, second), 10);
    if (!Number.isFinite(lineNumber)) continue;
    const body = line.slice(second + 1);
    const text = body.trim();
    matches.push({
      path: line.slice(0, first),
      line: lineNumber,
      text,
      indent: text ? body.length - body.trimStart().length : 0
    });
  }
  return matches;
}
async function grepAtRev(cwd, sha, pattern, opts) {
  const { out, sniff } = await runGrep(cwd, sha, pattern, opts, ["-n"]);
  let matches = parseGrepOutput(isWorktree(sha) ? "" : sha, out);
  if (sniff) {
    const text = await textPaths(cwd, sha, [...new Set(matches.map((m) => m.path))]);
    matches = matches.filter((m) => text.has(m.path));
  }
  return { matches: matches.slice(0, opts.max), truncated: matches.length > opts.max };
}
async function grepFilesAtRev(cwd, sha, pattern, opts) {
  const { out, sniff } = await runGrep(cwd, sha, pattern, opts, ["-l", "-z"]);
  const prefix = isWorktree(sha) ? "" : `${sha}:`;
  let files = splitZ(out).map((p) => prefix && p.startsWith(prefix) ? p.slice(prefix.length) : p);
  if (sniff) {
    const text = await textPaths(cwd, sha, files);
    files = files.filter((path) => text.has(path));
  }
  return { files: files.slice(0, opts.max), truncated: files.length > opts.max };
}
async function textPaths(cwd, rev, paths) {
  const text = /* @__PURE__ */ new Set();
  for (const path of paths) {
    const content = await contentAt(cwd, rev, path);
    if (content && !looksBinary(content)) text.add(path);
  }
  return text;
}
var attributeFree = /* @__PURE__ */ new Map();
function withoutTreeAttributes(cwd) {
  let probe = attributeFree.get(cwd);
  if (!probe) {
    probe = (async () => {
      const empty = await run2("git", ["hash-object", "-t", "tree", "/dev/null"], { cwd, allowFailure: true });
      if (!empty) return [];
      const option = `--attr-source=${empty}`;
      const ok = await run2("git", [option, "rev-parse", "--git-dir"], { cwd, allowFailure: true });
      return ok ? [option] : [];
    })();
    attributeFree.set(cwd, probe);
  }
  return probe;
}
async function runGrep(cwd, sha, pattern, opts, mode) {
  const attributes = await withoutTreeAttributes(cwd);
  const sniff = attributes.length === 0;
  const args = [
    ...attributes,
    ...PLAIN,
    "-c",
    "grep.column=false",
    "grep",
    "--no-color",
    sniff ? "-a" : "-I",
    ...mode
  ];
  args.push(opts.regex ? "-E" : "-F", "-e", pattern);
  if (!isWorktree(sha)) args.push(sha);
  if (opts.pathspec && opts.pathspec.length > 0) args.push("--", ...opts.pathspec);
  try {
    return { out: await run2("git", args, { cwd, okExitCodes: [1] }), sniff };
  } catch (err) {
    const detail = err instanceof ProcError && err.stderr ? err.stderr.split("\n")[0] : err.message;
    throw new Error(
      `search failed, so nothing can be concluded from it: ${detail}` + (opts.regex ? " (the pattern is an extended regular expression)" : "")
    );
  }
}
async function listTree(cwd, rev) {
  const out = await run2("git", ["ls-tree", "-r", "--name-only", "-z", rev], {
    cwd,
    allowFailure: true
  });
  return splitZ(out);
}
async function commitMessages(cwd, base, head, max = 30) {
  const out = await run2(
    "git",
    // --no-show-signature: log.showSignature prints the signature check on
    // stdout, which would otherwise become part of the stated intent.
    [...PLAIN, "log", "--no-show-signature", `--max-count=${max}`, "--format=%B%x00", `${base}..${head}`],
    { cwd, allowFailure: true }
  );
  return splitZ(out).map((message) => message.trim()).filter((message) => message.length > 0);
}

// src/core/rules.ts
import { readFile as readFile2 } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join as join2 } from "node:path";

// src/core/glob.ts
var SPECIAL = /[.+^$()|\\]/g;
function segmentToRegex(glob) {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i];
    if (char === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
      continue;
    }
    if (char === "?") {
      out += "[^/]";
      continue;
    }
    if (char === "[") {
      const close = glob.indexOf("]", i + 1);
      if (close > i) {
        const body = glob.slice(i + 1, close).replace(/^!/, "^");
        out += `[${body}]`;
        i = close;
        continue;
      }
      out += "\\[";
      continue;
    }
    if (char === "{") {
      const close = glob.indexOf("}", i + 1);
      if (close > i) {
        const options = glob.slice(i + 1, close).split(",");
        out += `(?:${options.map(segmentToRegex).join("|")})`;
        i = close;
        continue;
      }
      out += "\\{";
      continue;
    }
    out += char.replace(SPECIAL, "\\$&");
  }
  return out;
}
function globToRegExp(glob) {
  let pattern = glob.trim();
  if (pattern.startsWith("/")) pattern = pattern.slice(1);
  if (pattern.endsWith("/")) pattern += "**";
  const anchored = pattern.includes("/") ? pattern : `**/${pattern}`;
  return new RegExp(`^${segmentToRegex(anchored)}$`);
}
var cache = /* @__PURE__ */ new Map();
function matchesGlob(path, glob) {
  let regex = cache.get(glob);
  if (!regex) {
    regex = globToRegExp(glob);
    cache.set(glob, regex);
  }
  return regex.test(path.replace(/^\//, ""));
}
function matchesAny(path, globs) {
  return globs.some((glob) => matchesGlob(path, glob));
}

// src/core/rules.ts
var SEVERITIES = ["critical", "high", "medium", "low"];
var PROJECT_RULE_PATH = ".pr-review/rules.json";
var BUILTIN_RULES = [
  {
    path: "**/migrations/**",
    rule: "Check reversibility, locking on large tables, and behaviour against rows written by the previous version."
  },
  {
    path: "**/*.{test,spec}.{ts,tsx,js,jsx}",
    rule: "Check that assertions were strengthened, not removed or loosened, and that new behaviour is covered."
  },
  {
    path: "**/{Dockerfile,*.tf,*.tfvars,*.yaml,*.yml}",
    rule: "Check for credentials, over-broad permissions, and image or module sources that are not pinned."
  }
];
function globalRulePath() {
  if (platform() === "win32" && process.env.APPDATA) {
    return join2(process.env.APPDATA, "pr-review", "rules.json");
  }
  const xdg = process.env.XDG_CONFIG_HOME;
  return join2(xdg || join2(homedir(), ".config"), "pr-review", "rules.json");
}
function parseRuleFile(text, source) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`${source} is not valid JSON: ${err.message}`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${source} must contain a JSON object.`);
  }
  const file = raw;
  const out = {};
  if (file.rules !== void 0) {
    if (!Array.isArray(file.rules)) throw new Error(`${source}: "rules" must be an array.`);
    out.rules = file.rules.map((entry, i) => {
      const e = entry;
      const where = `${source}: rules[${i}]`;
      if (typeof e?.path !== "string" || !e.path) throw new Error(`${where}.path must be a non-empty string.`);
      if (e.rule !== void 0 && typeof e.rule !== "string") throw new Error(`${where}.rule must be a string.`);
      if (e.minSeverity !== void 0 && !SEVERITIES.includes(e.minSeverity)) {
        throw new Error(`${where}.minSeverity must be one of ${SEVERITIES.join(", ")}.`);
      }
      if (e.rule === void 0 && e.minSeverity === void 0) {
        throw new Error(`${where} needs "rule", "minSeverity", or both.`);
      }
      return {
        path: e.path,
        ...typeof e.rule === "string" ? { rule: e.rule } : {},
        ...e.mergeBuiltin === true ? { mergeBuiltin: true } : {},
        ...e.minSeverity !== void 0 ? { minSeverity: e.minSeverity } : {}
      };
    });
  }
  for (const key of ["exclude", "alwaysHuman"]) {
    const value = file[key];
    if (value === void 0) continue;
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
      throw new Error(`${source}: "${key}" must be an array of glob strings.`);
    }
    out[key] = value;
  }
  if (file.riskPaths !== void 0) {
    if (!Array.isArray(file.riskPaths)) throw new Error(`${source}: "riskPaths" must be an array.`);
    out.riskPaths = file.riskPaths.map((entry, i) => {
      const e = entry;
      const where = `${source}: riskPaths[${i}]`;
      if (typeof e?.path !== "string" || !e.path) throw new Error(`${where}.path must be a non-empty string.`);
      if (typeof e.weight !== "number" || !Number.isFinite(e.weight) || e.weight < 1 || e.weight > 10) {
        throw new Error(`${where}.weight must be a number from 1 to 10.`);
      }
      if (e.label !== void 0 && (typeof e.label !== "string" || !e.label)) {
        throw new Error(`${where}.label must be a non-empty string.`);
      }
      return { path: e.path, weight: e.weight, ...typeof e.label === "string" ? { label: e.label } : {} };
    });
  }
  if (file.maxLowFindings !== void 0) {
    const n = file.maxLowFindings;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0) {
      throw new Error(`${source}: "maxLowFindings" must be a non-negative integer.`);
    }
    out.maxLowFindings = n;
  }
  return out;
}
async function loadRuleFile(path) {
  if (!existsSync(path)) return void 0;
  return parseRuleFile(await readFile2(path, "utf8"), path);
}
async function loadRules(repoRoot2, explicitPath, opts = {}) {
  const layers = [];
  if (explicitPath) {
    const file = await loadRuleFile(explicitPath);
    if (!file) throw new Error(`Rule file not found: ${explicitPath}`);
    layers.push({ path: explicitPath, file });
  }
  if (opts.rev) {
    const text = await showFile(repoRoot2, opts.rev, PROJECT_RULE_PATH);
    const label = `${PROJECT_RULE_PATH}@${opts.rev.slice(0, 10)}`;
    layers.push({ path: label, file: text ? parseRuleFile(text, label) : void 0 });
  } else {
    const projectPath = join2(repoRoot2, PROJECT_RULE_PATH);
    layers.push({ path: projectPath, file: await loadRuleFile(projectPath) });
  }
  const userPath = globalRulePath();
  layers.push({ path: userPath, file: await loadRuleFile(userPath) });
  const entries = [];
  const exclude = [];
  const alwaysHuman = [];
  const riskPaths = [];
  const sources = [];
  let maxLowFindings;
  for (const layer of layers) {
    if (!layer.file) continue;
    sources.push(layer.path);
    entries.push(...layer.file.rules ?? []);
    exclude.push(...layer.file.exclude ?? []);
    alwaysHuman.push(...layer.file.alwaysHuman ?? []);
    riskPaths.push(...layer.file.riskPaths ?? []);
    if (maxLowFindings === void 0 && layer.file.maxLowFindings !== void 0) {
      maxLowFindings = layer.file.maxLowFindings;
    }
  }
  return {
    entries,
    exclude,
    sources,
    alwaysHuman,
    riskPaths,
    ...maxLowFindings !== void 0 ? { maxLowFindings } : {}
  };
}
function backslashGlobs(resolved) {
  const fields = [
    ["rules", resolved.entries.map((entry) => entry.path)],
    ["exclude", resolved.exclude],
    ["alwaysHuman", resolved.alwaysHuman],
    ["riskPaths", resolved.riskPaths.map((entry) => entry.path)]
  ];
  return fields.flatMap(
    ([field, globs]) => globs.filter((glob) => glob.includes("\\")).map((glob) => `${field}: ${glob}`)
  );
}
function rulesForPath(path, resolved) {
  const userRule = resolved.entries.find((entry) => matchesGlob(path, entry.path));
  const builtin = BUILTIN_RULES.find((entry) => matchesGlob(path, entry.path));
  if (!userRule) return builtin?.rule ? [builtin.rule] : [];
  const own = userRule.rule ? [userRule.rule] : [];
  if ((userRule.mergeBuiltin || !userRule.rule) && builtin?.rule) return [...own, builtin.rule];
  return own;
}
function minSeverityForPath(path, resolved) {
  return resolved.entries.find((entry) => matchesGlob(path, entry.path))?.minSeverity;
}
function isExcludedByRules(path, resolved) {
  return matchesAny(path, resolved.exclude);
}
function riskPathsFor(path, resolved) {
  const byKey = /* @__PURE__ */ new Map();
  for (const entry of resolved.riskPaths) {
    if (!matchesGlob(path, entry.path)) continue;
    const key = entry.label ?? entry.path;
    const known = byKey.get(key);
    if (!known || entry.weight > known.weight) byKey.set(key, entry);
  }
  return [...byKey.values()];
}

// src/core/triage.ts
function estimateTokens(text) {
  return Math.ceil(text.length / 4);
}
function estimateDiffTokens(change) {
  if (change.binary) return 0;
  const lines = change.adds + change.dels;
  return Math.ceil(lines * 55 * 1.6 / 4) + 40;
}
var SECRET_PATTERNS = [
  /(^|\/)\.ssh\//,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/,
  /(^|\/)\.(netrc|npmrc|pypirc|dockercfg|pgpass)$/,
  /(^|\/)_netrc$/,
  /\.(pem|pfx|p12|keystore|jks)$/i
];
var LOCK_PATTERNS = [
  /(^|\/)package-lock\.json$/,
  /(^|\/)npm-shrinkwrap\.json$/,
  /(^|\/)yarn\.lock$/,
  /(^|\/)pnpm-lock\.yaml$/,
  /(^|\/)Cargo\.lock$/,
  /(^|\/)poetry\.lock$/,
  /(^|\/)Gemfile\.lock$/,
  /(^|\/)composer\.lock$/,
  /(^|\/)go\.sum$/,
  /(^|\/)packages\.lock\.json$/,
  /\.lock$/
];
var GENERATED_PATTERNS = [
  /(^|\/)(dist|coverage|node_modules|vendor|__snapshots__)\//,
  /\.(generated|gen)\.[^/]+$/,
  /(^|\/)[^/]*\.pb\.[^/]+$/,
  /\.min\.(js|css)$/,
  /\.map$/,
  /\.snap$/,
  /(^|\/)[^/]*\.designer\.cs$/i,
  /\.g\.[^/]+$/i,
  /(^|\/)migrations?\/.*\.(designer\.cs|resx)$/i
];
var TEST_PATTERNS = [
  /(^|\/)(__tests__|__test__|tests?|spec)\//i,
  /\.(test|spec)\.[jt]sx?$/,
  /(^|\/)[^/]*_test\.(go|py|rs|zig)$/,
  /(^|\/)[^/]*Tests?\.(cs|java|kt|swift)$/,
  /(^|\/)[^/]*\.Tests?\//i,
  /(^|\/)testdata\//,
  /(^|\/)fixtures?\//
];
var DOC_EXTENSIONS = /* @__PURE__ */ new Set(["md", "mdx", "txt", "rst", "adoc"]);
var CONFIG_EXTENSIONS = /* @__PURE__ */ new Set([
  "json",
  "yaml",
  "yml",
  "toml",
  "ini",
  "cfg",
  "conf",
  "env",
  "properties",
  "xml",
  "csproj",
  "props",
  "targets",
  "tf",
  "tfvars"
]);
var RISK_SIGNALS = [
  { pattern: /auth|login|token|secret|credential|password|crypt|cert|permission|role|acl/i, weight: 5, label: "security" },
  { pattern: /migration|schema|entity|dto|contract|\bapi\b|controller|endpoint|proto/i, weight: 4, label: "contract" },
  { pattern: /concurren|thread|lock|queue|worker|scheduler|retry|timeout/i, weight: 3, label: "concurrency" },
  { pattern: /cache|session|state|store|repository|persist/i, weight: 2, label: "state" }
];
function riskSignals(path) {
  return RISK_SIGNALS.filter((signal) => signal.pattern.test(path)).map((signal) => signal.label);
}
function extensionOf(path) {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}
function classify(change) {
  const path = change.path;
  if (SECRET_PATTERNS.some((p) => p.test(path))) return "secret";
  if (change.binary) return "binary";
  if (LOCK_PATTERNS.some((p) => p.test(path))) return "lock";
  if (GENERATED_PATTERNS.some((p) => p.test(path))) return "generated";
  if (TEST_PATTERNS.some((p) => p.test(path))) return "test";
  const ext = extensionOf(path);
  if (DOC_EXTENSIONS.has(ext)) return "docs";
  if (CONFIG_EXTENSIONS.has(ext)) return "config";
  if (ext) return "source";
  return "unknown";
}
var BASE_RISK = {
  source: 6,
  config: 4,
  test: 2,
  docs: 1,
  generated: 0,
  lock: 0,
  binary: 0,
  secret: 0,
  unknown: 3
};
function riskScore(change, category, rules) {
  let score = BASE_RISK[category];
  for (const signal of RISK_SIGNALS) {
    if (signal.pattern.test(change.path)) score += signal.weight;
  }
  if (rules) {
    for (const entry of riskPathsFor(change.path, rules)) score += entry.weight;
  }
  const churn = change.adds + change.dels;
  score += Math.min(6, Math.log2(churn + 1));
  if (change.status === "delete") score += 1;
  if (category === "test" || category === "docs") score = Math.min(score, 6);
  return Math.round(score * 10) / 10;
}
var DEFAULT_TRIAGE = { maxFileTokens: 6e4 };
function triage(changes, trackingIds, opts = DEFAULT_TRIAGE) {
  return changes.map((change) => {
    const category = classify(change);
    const tokens = estimateDiffTokens(change);
    let decision = "review";
    let reason = "in-scope";
    if (category === "secret") {
      decision = "skip";
      reason = "secret-path";
    } else if (category === "binary") {
      decision = "skip";
      reason = "binary";
    } else if (opts.rules && isExcludedByRules(change.path, opts.rules)) {
      decision = "skip";
      reason = "excluded-by-rule";
    } else if (change.status === "delete") {
      decision = "stat-only";
      reason = "deleted";
    } else if (category === "lock") {
      decision = "stat-only";
      reason = "lock-file";
    } else if (category === "generated") {
      decision = "stat-only";
      reason = "generated";
    } else if (tokens > opts.maxFileTokens) {
      decision = "stat-only";
      reason = "diff-too-large";
    }
    const rules = decision === "review" && opts.rules ? rulesForPath(change.path, opts.rules) : [];
    const minSeverity = decision === "review" && opts.rules ? minSeverityForPath(change.path, opts.rules) : void 0;
    const signals = [
      ...riskSignals(change.path),
      ...opts.rules ? riskPathsFor(change.path, opts.rules).map((entry) => entry.label ?? "project") : []
    ].filter((label, index, all) => all.indexOf(label) === index);
    return {
      path: change.path,
      oldPath: change.oldPath,
      status: change.status,
      adds: change.adds,
      dels: change.dels,
      binary: change.binary,
      category,
      decision,
      reason,
      risk: riskScore(change, category, opts.rules),
      tokens,
      changeTrackingId: trackingIds.get(change.path),
      ...rules.length > 0 ? { rules } : {},
      ...minSeverity ? { minSeverity } : {},
      ...signals.length > 0 ? { signals } : {}
    };
  });
}

// src/core/checks.ts
function checkKey(status2) {
  const genre = status2.context?.genre ?? "";
  const name = status2.context?.name ?? "";
  return genre || name ? `${genre}/${name}` : "(unnamed)";
}
function checkLabel(status2) {
  const genre = status2.context?.genre;
  const name = status2.context?.name ?? "(unnamed)";
  return genre ? `${genre}/${name}` : name;
}
function timeOf(status2) {
  const stamp = Date.parse(status2.updatedDate ?? status2.creationDate ?? "");
  return Number.isFinite(stamp) ? stamp : Number.NEGATIVE_INFINITY;
}
function latestStatuses(statuses) {
  const latest = /* @__PURE__ */ new Map();
  for (const status2 of statuses) {
    const key = checkKey(status2);
    const current = latest.get(key);
    if (!current || timeOf(status2) > timeOf(current) || timeOf(status2) === timeOf(current) && (status2.id ?? 0) > (current.id ?? 0)) {
      latest.set(key, status2);
    }
  }
  return [...latest.values()];
}
function summarizeStatuses(statuses) {
  if (statuses.length === 0) return "none reported";
  const latest = latestStatuses(statuses);
  const counts = /* @__PURE__ */ new Map();
  for (const status2 of latest) {
    const state = (status2.state || "unknown").toLowerCase();
    counts.set(state, (counts.get(state) ?? 0) + 1);
  }
  const states = [...counts].map(([state, count]) => `${state} x${count}`).join(", ");
  const history = statuses.length > latest.length ? ` (latest of ${statuses.length} status updates)` : "";
  const open2 = latest.filter((status2) => status2.state.toLowerCase() !== "succeeded").map((status2) => `${checkLabel(status2)} ${status2.state.toLowerCase()}`);
  return `${states} across ${latest.length} check(s)${history}` + (open2.length > 0 ? ` \xB7 ${open2.slice(0, 5).join("; ")}` : "");
}

// src/core/batch.ts
var DEFAULT_BATCH = {
  maxFiles: 10,
  maxTokens: 25e3,
  planFileLines: 50,
  planGroupLines: 100
};
function batchOptionsFor(depth) {
  switch (depth) {
    case "quick":
      return { maxFiles: 15, maxTokens: 4e4, planFileLines: 200, planGroupLines: 400 };
    case "deep":
      return { maxFiles: 6, maxTokens: 15e3, planFileLines: 1, planGroupLines: 1 };
    default:
      return { ...DEFAULT_BATCH };
  }
}
var MIN_AFFINITY = 4;
function dirOf(path) {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}
function stemOf(path) {
  let base = path.slice(path.lastIndexOf("/") + 1);
  base = base.replace(/\.(test|spec)\b/i, "").replace(/^test_/i, "");
  const dot = base.indexOf(".");
  if (dot > 0) base = base.slice(0, dot);
  return base.replace(/_?(Tests?|Spec)$/i, "").toLowerCase();
}
function commonDir(paths) {
  if (paths.length === 0) return "";
  const split = paths.map((p) => dirOf(p).split("/"));
  const first = split[0];
  let i = 0;
  for (; i < first.length; i++) {
    if (!split.every((parts) => parts[i] === first[i])) break;
  }
  return first.slice(0, i).join("/");
}
function affinity(a, b, rel) {
  let score = 0;
  if (stemOf(a.path) === stemOf(b.path)) score += 6;
  const da = dirOf(rel(a.path));
  const db = dirOf(rel(b.path));
  if (da === db) score += 4;
  else if (da.startsWith(`${db}/`) || db.startsWith(`${da}/`)) score += 2;
  else {
    const shared = commonDir([rel(a.path), rel(b.path)]).split("/").filter(Boolean).length;
    score += Math.min(2, shared);
  }
  if (a.category === b.category) score += 1;
  return score;
}
function buildBatches(files, opts = DEFAULT_BATCH) {
  const pool = files.filter((f) => f.decision === "review").slice().sort((a, b) => b.risk - a.risk || a.path.localeCompare(b.path));
  const remaining = new Set(pool.map((f) => f.path));
  const byPath = new Map(pool.map((f) => [f.path, f]));
  const batches = [];
  const globalPrefix = commonDir(pool.map((f) => f.path));
  const rel = (path) => globalPrefix && path.startsWith(`${globalPrefix}/`) ? path.slice(globalPrefix.length + 1) : path;
  while (remaining.size > 0) {
    const seed = pool.find((f) => remaining.has(f.path));
    if (!seed) break;
    remaining.delete(seed.path);
    const members = [seed];
    let tokens = seed.tokens;
    while (members.length < opts.maxFiles) {
      let best;
      for (const path of remaining) {
        const candidate = byPath.get(path);
        if (tokens + candidate.tokens > opts.maxTokens) continue;
        const related = Math.max(...members.map((m) => affinity(m, candidate, rel)));
        if (related < MIN_AFFINITY) continue;
        const score = related + candidate.risk / 100;
        if (!best || score > best.score) best = { file: candidate, score };
      }
      if (!best) break;
      members.push(best.file);
      tokens += best.file.tokens;
      remaining.delete(best.file.path);
    }
    const maxFileLines = Math.max(...members.map((m) => m.adds + m.dels));
    const totalLines = members.reduce((sum, m) => sum + m.adds + m.dels, 0);
    batches.push({
      id: 0,
      label: commonDir(members.map((m) => m.path)) || members[0].path,
      files: members.map((m) => m.path),
      estTokens: tokens,
      risk: Math.max(...members.map((m) => m.risk)),
      needsPlan: maxFileLines >= opts.planFileLines || members.length >= 2 && totalLines >= opts.planGroupLines,
      payload: ""
    });
  }
  batches.sort((a, b) => b.risk - a.risk || a.label.localeCompare(b.label));
  const merged = mergeSiblings(batches, opts, rel);
  merged.forEach((batch, index) => {
    batch.id = index + 1;
    batch.payload = `payload/b${String(batch.id).padStart(2, "0")}.md`;
    if (globalPrefix && batch.label.startsWith(globalPrefix)) {
      batch.label = batch.label.slice(globalPrefix.length).replace(/^\//, "") || "(root)";
    }
    if (batch.files.length === 1) {
      const only = batch.files[0];
      batch.label = `${batch.label}/${only.slice(only.lastIndexOf("/") + 1)}`.replace(/^\//, "");
    }
  });
  return merged;
}
function mergeSiblings(batches, opts, rel) {
  const result = batches.slice();
  let changed = true;
  while (changed) {
    changed = false;
    outer: for (let i = 0; i < result.length; i++) {
      for (let j = i + 1; j < result.length; j++) {
        const a = result[i];
        const b = result[j];
        if (a.files.length + b.files.length > opts.maxFiles) continue;
        if (a.estTokens + b.estTokens > opts.maxTokens) continue;
        const da = dirOf(rel(a.files[0]));
        const db = dirOf(rel(b.files[0]));
        const nested = da === db || da.startsWith(`${db}/`) || db.startsWith(`${da}/`);
        if (!nested) continue;
        const files = [...a.files, ...b.files];
        result[i] = {
          ...a,
          label: commonDir(files) || a.label,
          files,
          estTokens: a.estTokens + b.estTokens,
          risk: Math.max(a.risk, b.risk),
          needsPlan: a.needsPlan || b.needsPlan
        };
        result.splice(j, 1);
        changed = true;
        break outer;
      }
    }
  }
  return result;
}

// src/core/jsonDiff.ts
var VALUE_CAP = 80;
var SUMMARY_LINE_CAP = 300;
function parseJson(text) {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return void 0;
  }
}
function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function same(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => same(item, b[i]));
  }
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((k) => k in b && same(a[k], b[k]));
  }
  return false;
}
function show(value) {
  if (isObject(value)) return `{${Object.keys(value).length} keys}`;
  if (Array.isArray(value) && JSON.stringify(value).length > VALUE_CAP) return `[${value.length} items]`;
  const text = JSON.stringify(value) ?? "undefined";
  return text.length > VALUE_CAP ? `${text.slice(0, VALUE_CAP)}\u2026` : text;
}
function stable(value) {
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}`;
  }
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  return JSON.stringify(value) ?? "null";
}
function clip(text) {
  return text.length > VALUE_CAP ? `${text.slice(0, VALUE_CAP)}\u2026` : text;
}
function join3(path, key) {
  if (typeof key === "number") return `${path}[${key}]`;
  return /^[A-Za-z_$][\w$-]*$/.test(key) ? path ? `${path}.${key}` : key : `${path}[${JSON.stringify(key)}]`;
}
function diffJson(a, b, path = "", out = []) {
  if (same(a, b)) return out;
  if (isObject(a) && isObject(b)) {
    for (const key of [.../* @__PURE__ */ new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      if (!(key in a)) out.push(`+ ${join3(path, key)} = ${show(b[key])}`);
      else if (!(key in b)) out.push(`- ${join3(path, key)} (was ${show(a[key])})`);
      else diffJson(a[key], b[key], join3(path, key), out);
    }
    return out;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const before = a.map(stable);
    const after = b.map(stable);
    const pending = [...after];
    const removed = [];
    for (const item of before) {
      const at = pending.indexOf(item);
      if (at >= 0) pending.splice(at, 1);
      else removed.push(item);
    }
    const added = pending;
    const scalars = [...a, ...b].every((item) => !isObject(item) && !Array.isArray(item));
    if (scalars || added.length + removed.length < Math.max(a.length, b.length)) {
      const where = path || "(root)";
      if (added.length === 0 && removed.length === 0) out.push(`~ ${where}: order changed`);
      for (const item of added) out.push(`+ ${where} gains ${clip(item)}`);
      for (const item of removed) out.push(`- ${where} loses ${clip(item)}`);
      return out;
    }
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if (i >= a.length) out.push(`+ ${join3(path, i)} = ${show(b[i])}`);
      else if (i >= b.length) out.push(`- ${join3(path, i)} (was ${show(a[i])})`);
      else diffJson(a[i], b[i], join3(path, i), out);
    }
    return out;
  }
  out.push(`~ ${path || "(root)"}: ${show(a)} \u2192 ${show(b)}`);
  return out;
}
var METHODS = ["get", "put", "post", "delete", "patch", "head", "options", "trace"];
function isOpenApi(doc) {
  return isObject(doc) && (typeof doc.openapi === "string" || typeof doc.swagger === "string");
}
function obj(value) {
  return isObject(value) ? value : {};
}
function typeOf(schema) {
  const s = obj(schema);
  if (typeof s.$ref === "string") return s.$ref.slice(s.$ref.lastIndexOf("/") + 1);
  if (s.type === "array" || Array.isArray(s.type) && s.type.includes("array")) {
    return `array<${typeOf(s.items)}>`;
  }
  const type = Array.isArray(s.type) ? s.type.join("|") : typeof s.type === "string" ? s.type : void 0;
  const format = typeof s.format === "string" ? s.format : void 0;
  if (type && format) return `${type}(${format})`;
  if (type) return type;
  for (const combinator of ["oneOf", "anyOf", "allOf"]) {
    if (Array.isArray(s[combinator])) return `${combinator}<${s[combinator].map(typeOf).join(",")}>`;
  }
  return "object";
}
function paramKey(param) {
  const p = obj(param);
  if (typeof p.$ref === "string") return p.$ref;
  return `${String(p.in ?? "?")}:${String(p.name ?? "?")}`;
}
function describeParam(param) {
  const p = obj(param);
  if (typeof p.$ref === "string") return typeOf(p);
  return `${String(p.name)} in ${String(p.in)}: ${typeOf(p.schema)}${p.required === true ? " (required)" : ""}`;
}
function responseSchemas(op) {
  return Object.entries(obj(op.responses)).map(([code, response]) => {
    const content = obj(obj(response).content);
    const media = content["application/json"] ?? Object.values(content)[0];
    const schema = obj(media).schema;
    return schema ? `${code}: ${typeOf(schema)}` : code;
  }).join(", ");
}
function describeOperation(op) {
  const params = (Array.isArray(op.parameters) ? op.parameters : []).map(describeParam);
  const body = obj(obj(obj(op.requestBody).content)["application/json"]).schema;
  return [
    params.length > 0 ? `params: ${params.join("; ")}` : "no params",
    ...body ? [`body: ${typeOf(body)}`] : [],
    `responses: ${responseSchemas(op)}`
  ].join(" \xB7 ");
}
function describeSchema(schema) {
  const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
  const props = Object.entries(obj(schema.properties)).map(
    ([name, prop]) => `${name}${required.has(name) ? "" : "?"}: ${typeOf(prop)}`
  );
  if (props.length === 0) return [`    ${typeOf(schema)}`];
  return [`    ${props.join(", ")}`];
}
function diffOperation(prefix, a, b, out) {
  const before = new Map((Array.isArray(a.parameters) ? a.parameters : []).map((p) => [paramKey(p), p]));
  const after = new Map((Array.isArray(b.parameters) ? b.parameters : []).map((p) => [paramKey(p), p]));
  for (const [key, param] of after) {
    if (!before.has(key)) out.push(`${prefix} + param ${describeParam(param)}`);
    else if (!same(before.get(key), param)) {
      out.push(`${prefix} ~ param ${describeParam(before.get(key))} \u2192 ${describeParam(param)}`);
    }
  }
  for (const [key, param] of before) {
    if (!after.has(key)) out.push(`${prefix} - param ${describeParam(param)}`);
  }
  const ra = obj(a.responses);
  const rb = obj(b.responses);
  for (const code of Object.keys(rb)) {
    if (!(code in ra)) out.push(`${prefix} + response ${code}`);
    else if (!same(ra[code], rb[code])) out.push(`${prefix} ~ response ${code}: ${responseSchemas({ responses: { [code]: rb[code] } })}`);
  }
  for (const code of Object.keys(ra)) if (!(code in rb)) out.push(`${prefix} - response ${code}`);
  const rest = diffJson(
    Object.fromEntries(Object.entries(a).filter(([k]) => k !== "parameters" && k !== "responses")),
    Object.fromEntries(Object.entries(b).filter(([k]) => k !== "parameters" && k !== "responses"))
  );
  for (const line of rest) out.push(`${prefix} ${line}`);
}
function diffSchema(name, a, b, out) {
  const pa = obj(a.properties);
  const pb = obj(b.properties);
  const ra = new Set(Array.isArray(a.required) ? a.required.map(String) : []);
  const rb = new Set(Array.isArray(b.required) ? b.required.map(String) : []);
  for (const prop of Object.keys(pb)) {
    if (!(prop in pa)) out.push(`  ~ ${name} + ${prop}${rb.has(prop) ? "" : "?"}: ${typeOf(pb[prop])}`);
    else if (!same(pa[prop], pb[prop])) out.push(`  ~ ${name} ~ ${prop}: ${typeOf(pa[prop])} \u2192 ${typeOf(pb[prop])}`);
  }
  for (const prop of Object.keys(pa)) if (!(prop in pb)) out.push(`  ~ ${name} - ${prop}`);
  for (const prop of rb) if (!ra.has(prop) && prop in pa) out.push(`  ~ ${name} now requires ${prop}`);
  for (const prop of ra) if (!rb.has(prop) && prop in pb) out.push(`  ~ ${name} no longer requires ${prop}`);
  const rest = diffJson(
    Object.fromEntries(Object.entries(a).filter(([k]) => k !== "properties" && k !== "required")),
    Object.fromEntries(Object.entries(b).filter(([k]) => k !== "properties" && k !== "required"))
  );
  for (const line of rest) out.push(`  ~ ${name} ${line}`);
}
function openApiSummary(a, b, lineOf) {
  const out = [];
  const at = (key) => {
    const line = lineOf(key);
    return line ? ` (line ${line})` : "";
  };
  const pathsA = obj(a.paths);
  const pathsB = obj(b.paths);
  const pathLines = [];
  for (const path of [.../* @__PURE__ */ new Set([...Object.keys(pathsA), ...Object.keys(pathsB)])].sort()) {
    const ia = obj(pathsA[path]);
    const ib = obj(pathsB[path]);
    if (!(path in pathsA)) {
      for (const method of METHODS.filter((m) => m in ib)) {
        pathLines.push(`+ ${method.toUpperCase()} ${path}${at(path)} \xB7 ${describeOperation(obj(ib[method]))}`);
      }
      continue;
    }
    if (!(path in pathsB)) {
      pathLines.push(`- ${path} (${METHODS.filter((m) => m in ia).map((m) => m.toUpperCase()).join(", ")})`);
      continue;
    }
    for (const method of METHODS) {
      const prefix = `~ ${method.toUpperCase()} ${path}`;
      if (!(method in ia) && method in ib) pathLines.push(`+ ${method.toUpperCase()} ${path} \xB7 ${describeOperation(obj(ib[method]))}`);
      else if (method in ia && !(method in ib)) pathLines.push(`- ${method.toUpperCase()} ${path}`);
      else if (method in ia && !same(ia[method], ib[method])) diffOperation(prefix, obj(ia[method]), obj(ib[method]), pathLines);
    }
    const rest = diffJson(
      Object.fromEntries(Object.entries(ia).filter(([k]) => !METHODS.includes(k))),
      Object.fromEntries(Object.entries(ib).filter(([k]) => !METHODS.includes(k)))
    );
    for (const line of rest) pathLines.push(`~ ${path} ${line}`);
  }
  out.push(`Operations: ${pathLines.length === 0 ? "unchanged" : ""}`.trimEnd(), ...pathLines.map((l) => `  ${l}`));
  const schemasA = obj(obj(a.components).schemas);
  const schemasB = obj(obj(b.components).schemas);
  const schemaLines = [];
  for (const name of [.../* @__PURE__ */ new Set([...Object.keys(schemasA), ...Object.keys(schemasB)])].sort()) {
    if (!(name in schemasA)) {
      const schema = obj(schemasB[name]);
      const required = Array.isArray(schema.required) ? ` \xB7 required: ${schema.required.join(", ")}` : "";
      schemaLines.push(`  + ${name}${at(name)}${required}`, ...describeSchema(schema));
    } else if (!(name in schemasB)) {
      schemaLines.push(`  - ${name}`);
    } else if (!same(schemasA[name], schemasB[name])) {
      diffSchema(name, obj(schemasA[name]), obj(schemasB[name]), schemaLines);
    }
  }
  out.push(`Schemas: ${schemaLines.length === 0 ? "unchanged" : ""}`.trimEnd(), ...schemaLines);
  const other = diffJson(
    { ...Object.fromEntries(Object.entries(a).filter(([k]) => k !== "paths" && k !== "components")), components: { ...obj(a.components), schemas: null } },
    { ...Object.fromEntries(Object.entries(b).filter(([k]) => k !== "paths" && k !== "components")), components: { ...obj(b.components), schemas: null } }
  );
  out.push(`Other: ${other.length === 0 ? "unchanged" : ""}`.trimEnd(), ...other.map((l) => `  ${l}`));
  return out;
}
function summarizeJsonChange(baseText, headText, cap2 = SUMMARY_LINE_CAP) {
  const head = parseJson(headText);
  if (head === void 0) return void 0;
  const base = baseText === void 0 || baseText === "" ? void 0 : parseJson(baseText);
  if (baseText && base === void 0) return void 0;
  const headLines = headText.split("\n");
  const lineOf = (key) => {
    const needle = `${JSON.stringify(key)}:`;
    let found;
    for (let i = 0; i < headLines.length; i++) {
      if (headLines[i].trimStart().startsWith(needle)) {
        if (found !== void 0) return void 0;
        found = i + 1;
      }
    }
    return found;
  };
  const lines = isOpenApi(head) && (base === void 0 || isOpenApi(base)) ? ["OpenAPI document; key order ignored.", ...openApiSummary(obj(base), head, lineOf)] : ["JSON document; key order ignored.", ...diffJson(base ?? {}, head)];
  if (lines.length <= cap2) return lines;
  return [...lines.slice(0, cap2), `\u2026 ${lines.length - cap2} more line(s); read the rest with prr diff --path`];
}

// src/core/guidance.ts
var SCOPED_NAMES = ["AGENTS.md", "CLAUDE.md", "REVIEW.md"];
var COPILOT_FILE = /^(?:(.*)\/)?\.github\/copilot-instructions\.md$/;
var INSTRUCTIONS_FILE = /^(?:(.*)\/)?\.github\/instructions\/[^/]+\.instructions\.md$/;
function instructionFiles(tree) {
  return tree.filter((path) => INSTRUCTIONS_FILE.test(path));
}
function parseApplyTo(content) {
  const front = /^---\r?\n([^]*?)\r?\n---/.exec(content);
  if (!front) return void 0;
  const line = /^applyTo:\s*(.+)$/m.exec(front[1]);
  if (!line) return void 0;
  const value = line[1].trim().replace(/^["']|["']$/g, "");
  const globs = [];
  let depth = 0;
  let current = "";
  for (const ch of value) {
    if (ch === "{") depth++;
    if (ch === "}") depth = Math.max(0, depth - 1);
    if (ch === "," && depth === 0) {
      globs.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  globs.push(current);
  const cleaned = globs.map((glob) => glob.trim()).filter(Boolean);
  return cleaned.length > 0 ? cleaned : void 0;
}
function relativeTo(scope, path) {
  return scope ? path.slice(scope.length + 1) : path;
}
function underScope(scope, path) {
  return scope === "" || path.startsWith(`${scope}/`);
}
function dirOf2(path) {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}
function baseName(path) {
  return path.slice(path.lastIndexOf("/") + 1);
}
function ancestors(path) {
  const dirs = [""];
  const parts = dirOf2(path).split("/").filter(Boolean);
  for (let i = 1; i <= parts.length; i++) dirs.push(parts.slice(0, i).join("/"));
  return dirs;
}
function selectGuidance(tree, changedPaths, instructionContents = /* @__PURE__ */ new Map()) {
  const present = new Set(tree);
  const selected = /* @__PURE__ */ new Map();
  for (const path of tree) {
    const copilot = COPILOT_FILE.exec(path);
    if (copilot) {
      const scope = copilot[1] ?? "";
      if (changedPaths.some((changed) => underScope(scope, changed))) {
        selected.set(path, { path, kind: "project", scope });
      }
      continue;
    }
    const scoped = INSTRUCTIONS_FILE.exec(path);
    if (scoped) {
      const scope = scoped[1] ?? "";
      const applyTo = parseApplyTo(instructionContents.get(path) ?? "");
      if (!applyTo) continue;
      const ref = { path, kind: "project", scope, applyTo };
      if (changedPaths.some((changed) => appliesTo(ref, changed))) selected.set(path, ref);
    }
  }
  const dirs = /* @__PURE__ */ new Set();
  for (const path of changedPaths) for (const dir of ancestors(path)) dirs.add(dir);
  for (const dir of dirs) {
    for (const name of SCOPED_NAMES) {
      const candidate = dir ? `${dir}/${name}` : name;
      if (!present.has(candidate)) continue;
      selected.set(candidate, {
        path: candidate,
        kind: name === "REVIEW.md" ? "review" : "project",
        scope: dir
      });
    }
  }
  return [...selected.values()].sort(
    (a, b) => a.scope.split("/").length - b.scope.split("/").length || a.path.localeCompare(b.path)
  );
}
function appliesTo(ref, path) {
  if (!underScope(ref.scope, path)) return false;
  return ref.applyTo ? matchesAny(relativeTo(ref.scope, path), ref.applyTo) : true;
}
function guidanceForPath(path, refs) {
  return refs.filter((ref) => appliesTo(ref, path));
}
var GIT_FILTER_NAMES = [".gitattributes", ".gitignore", ".gitmodules"];
function isReviewConfiguration(path) {
  if (path === ".pr-review/rules.json") return true;
  if (GIT_FILTER_NAMES.includes(baseName(path))) return true;
  if (COPILOT_FILE.test(path) || INSTRUCTIONS_FILE.test(path)) return true;
  return SCOPED_NAMES.includes(baseName(path));
}
var GUIDANCE_FILE_CAP = 12e3;
function renderGuidance(refs, contents) {
  const parts = [
    "# Repository guidance",
    "",
    "Read from the base revision. A violation of a stated rule is a finding at whatever severity",
    "the consequence warrants; guidance about style or tone is not a reason to report anything.",
    ""
  ];
  for (const ref of refs) {
    const text = (contents.get(ref.path) ?? "").trim();
    if (!text) continue;
    const capped = text.length > GUIDANCE_FILE_CAP ? `${text.slice(0, GUIDANCE_FILE_CAP)}

[truncated at ${GUIDANCE_FILE_CAP} characters]` : text;
    const governs = ref.scope ? `${ref.scope}/` : "the whole repository";
    parts.push(
      `## ${ref.path} (${ref.kind}, governs ${governs}${ref.applyTo ? `, applyTo ${ref.applyTo.join(", ")}` : ""})`
    );
    parts.push("");
    parts.push(capped);
    parts.push("");
  }
  return parts.join("\n");
}

// src/core/locate.ts
function normalize(line) {
  return line.replace(/\s+/g, " ").trim();
}
function locate(content, evidence) {
  const needle = evidence.split("\n").map(normalize).filter((l) => l.length > 0);
  if (needle.length === 0) return void 0;
  const lines = content.split("\n");
  const normalized = lines.map(normalize);
  const text = normalized.flatMap((line, i) => line.length > 0 ? [{ line: i + 1, value: line }] : []);
  const matches = [];
  for (let i = 0; i + needle.length <= text.length; i++) {
    let ok = true;
    for (let j = 0; j < needle.length; j++) {
      if (text[i + j].value !== needle[j]) {
        ok = false;
        break;
      }
    }
    if (ok) matches.push({ startLine: text[i].line, endLine: text[i + needle.length - 1].line });
  }
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    return "ambiguous";
  }
  if (needle.length === 1) {
    const hits2 = [];
    for (let i = 0; i < normalized.length; i++) {
      if (normalized[i].includes(needle[0])) hits2.push({ startLine: i + 1, endLine: i + 1 });
    }
    if (hits2.length === 1) return hits2[0];
    if (hits2.length > 1) return "ambiguous";
  }
  return void 0;
}
async function resolveEvidence(repoRoot2, sourceSHA, declaredPath, evidence, otherPaths) {
  const own = await showFile(repoRoot2, sourceSHA, declaredPath);
  const hit = own ? locate(own, evidence) : void 0;
  if (hit && hit !== "ambiguous") return { location: hit, outcome: "resolved" };
  if (hit === "ambiguous") return { outcome: "ambiguous" };
  const relocations = [];
  const ambiguousIn = [];
  for (const path of otherPaths) {
    if (path === declaredPath) continue;
    const content = await showFile(repoRoot2, sourceSHA, path);
    if (!content) continue;
    const found = locate(content, evidence);
    if (found === "ambiguous") ambiguousIn.push(path);
    else if (found) relocations.push({ path, location: found });
  }
  if (relocations.length === 1 && ambiguousIn.length === 0) {
    return {
      location: relocations[0].location,
      relocatedTo: relocations[0].path,
      outcome: "relocated"
    };
  }
  if (relocations.length + ambiguousIn.length > 1) {
    return {
      outcome: "ambiguous-elsewhere",
      candidates: [...relocations.map((r) => r.path), ...ambiguousIn]
    };
  }
  return { outcome: "not-found" };
}

// src/core/priorFindings.ts
var MARKER = /prr finding `([0-9a-f]{6,40})`/;
var SEVERITY_WORDS = [
  [/\*\*Critical\*\*/, "critical"],
  [/\*\*High\*\*/, "high"],
  [/\*\*Medium\*\*/, "medium"],
  [/\*\*Low\*\*/, "low"]
];
function findingMarker(finding) {
  return `_prr finding \`${finding.id}\`_`;
}
function fenceFor(text) {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  return "`".repeat(Math.max(3, longest + 1));
}
function readEvidenceBlock(body) {
  const lines = body.split("\n");
  const heading = lines.findIndex((line) => line.trim() === "**Evidence**");
  if (heading < 0) return void 0;
  const open2 = lines[heading + 1]?.trim() ?? "";
  if (!/^`{3,}$/.test(open2)) return void 0;
  const close = lines.findIndex((line, i) => i > heading + 1 && line.trim() === open2);
  if (close < 0) return void 0;
  return lines.slice(heading + 2, close).join("\n");
}
function parseFindingMarker(body) {
  const match = MARKER.exec(body);
  if (!match) return void 0;
  const firstLine3 = body.split("\n")[0] ?? "";
  const severity = SEVERITY_WORDS.find(([pattern]) => pattern.test(firstLine3))?.[1];
  const evidence = readEvidenceBlock(body);
  return {
    id: match[1],
    ...severity ? { severity } : {},
    ...evidence !== void 0 ? { evidence } : {}
  };
}
function stripMarkers(body) {
  return body.replace(/<!--[^]*?-->/g, "").replace(/_?prr finding `[0-9a-f]+`_?/g, "").trim();
}
async function collectPriorFindings(threads, readFile9, opts = {}) {
  const out = [];
  const cache2 = /* @__PURE__ */ new Map();
  const read = async (path) => {
    if (!cache2.has(path)) cache2.set(path, await readFile9(path));
    return cache2.get(path);
  };
  for (const thread of threads) {
    if (thread.isDeleted || thread.comments.length === 0) continue;
    const marker = parseFindingMarker(thread.comments[0].body);
    if (!marker) continue;
    let evidenceStillPresent = null;
    let currentPath;
    if (thread.path && marker.evidence) {
      const mapped = opts.renames?.get(thread.path) ?? thread.path;
      const content = await read(mapped);
      if (content) {
        evidenceStillPresent = locate(content, marker.evidence) !== void 0;
        if (mapped !== thread.path) currentPath = mapped;
      } else {
        const holders = [];
        for (const path of opts.changedPaths ?? []) {
          if (path === mapped) continue;
          const other = await read(path);
          if (other && locate(other, marker.evidence) !== void 0) holders.push(path);
        }
        evidenceStillPresent = holders.length > 0;
        if (holders.length === 1) currentPath = holders[0];
      }
    }
    out.push({
      threadId: thread.id,
      findingId: marker.id,
      ...thread.path ? { path: thread.path } : {},
      ...currentPath ? { currentPath } : {},
      ...thread.line !== void 0 ? { line: thread.line } : {},
      status: thread.status,
      ...marker.severity ? { severity: marker.severity } : {},
      ...marker.evidence ? { evidence: marker.evidence } : {},
      evidenceStillPresent,
      replies: thread.comments.slice(1).filter((comment) => comment.type !== "system").map((comment) => ({ author: comment.author, body: stripMarkers(comment.body) }))
    });
  }
  return out;
}
function isOpenThreadStatus(status2) {
  return status2 === "active" || status2 === "pending" || status2 === "unknown";
}

// src/core/payload.ts
var INLINE_REVIEW_GUIDANCE_CAP = 3e3;
var LARGE_JSON_DIFF_TOKENS = 6e3;
var OTHER_FILES_CAP = 40;
function dirOf3(path) {
  return path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
}
function stemOf2(path) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return name.split(".")[0].toLowerCase();
}
function otherChangedFiles(batch, files, batches, cap2 = OTHER_FILES_CAP) {
  const inBatch = new Set(batch.files);
  const others = files.filter((f) => !inBatch.has(f.path));
  if (others.length === 0) return [];
  const dirs = new Set(batch.files.map(dirOf3));
  const stems = new Set(batch.files.map(stemOf2));
  const batchOf = new Map(batches.flatMap((b) => b.files.map((path) => [path, b.id])));
  const related = (f) => (stems.has(stemOf2(f.path)) ? 2 : 0) + (dirs.has(dirOf3(f.path)) ? 1 : 0);
  const ordered = others.map((f) => ({ f, score: related(f) })).sort((a, b) => b.score - a.score || b.f.risk - a.f.risk || a.f.path.localeCompare(b.f.path));
  const out = [
    "## Other changed files in this review",
    "",
    "Not in this batch, related ones first. When a change here depends on one of them, read its diff with `prr diff --path <path>` instead of assuming it is unchanged.",
    ""
  ];
  for (const { f } of ordered.slice(0, cap2)) {
    const where = batchOf.has(f.path) ? `batch ${batchOf.get(f.path)}` : `not reviewed (${f.reason})`;
    const renamed = f.oldPath && f.oldPath !== f.path ? ` (from \`${f.oldPath}\`)` : "";
    out.push(`- \`${f.path}\`${renamed} ${f.status} +${f.adds} -${f.dels} \xB7 ${where}`);
  }
  if (ordered.length > cap2) out.push(`- \u2026 and ${ordered.length - cap2} more (files.json)`);
  out.push("");
  return out;
}
function annotateDiff(diff) {
  const out = [];
  let newLine = 0;
  let inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@")) {
      const match = /@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      newLine = match ? Number.parseInt(match[1], 10) : 0;
      inHunk = true;
      out.push(`      ${line}`);
      continue;
    }
    if (!inHunk) {
      continue;
    }
    if (line.startsWith("+")) {
      out.push(`${String(newLine).padStart(5, " ")}+${line.slice(1)}`);
      newLine++;
    } else if (line.startsWith("-")) {
      out.push(`    -|${line.slice(1)}`);
    } else if (line.startsWith("\\")) {
      out.push(`     |${line}`);
    } else {
      out.push(`${String(newLine).padStart(5, " ")} ${line.slice(1)}`);
      newLine++;
    }
  }
  return out.join("\n");
}
function excerpt(body, limit) {
  const flat = stripMarkers(body).replace(/\s+/g, " ");
  return flat.length > limit ? `${flat.slice(0, limit)}\u2026` : flat;
}
function threadSummary(threads, path, prior) {
  const priorById = new Map(prior.map((p) => [p.threadId, p]));
  const relevant = threads.filter(
    (t) => (t.path === path || priorById.get(t.id)?.currentPath === path) && !t.isDeleted && t.comments.length > 0
  );
  if (relevant.length === 0) return "";
  const lines = [];
  for (const t of relevant) {
    const first = t.comments[0];
    const who = t.isBot ? `${first.author} (bot)` : first.author;
    const mine = priorById.get(t.id);
    const tag = mine ? ` [prr finding ${mine.findingId}; evidence ${mine.evidenceStillPresent === null ? "unknown" : mine.evidenceStillPresent ? "still present" : "no longer present"}]` : "";
    lines.push(`- thread ${t.id} [${t.status}]${tag} line ${t.line ?? "?"} \u2014 ${who}: ${excerpt(first.body, 220)}`);
    const replies = t.comments.slice(1).filter((c) => c.type !== "system");
    const shown = replies.slice(-3);
    if (replies.length > shown.length) lines.push(`    \u21B3 (${replies.length - shown.length} earlier repl(ies) omitted)`);
    for (const reply of shown) lines.push(`    \u21B3 ${reply.author}: ${excerpt(reply.body, 160)}`);
  }
  return `
Existing threads on this file (do not repeat these findings; read the replies):
${lines.join("\n")}
`;
}
function guidanceSection(batch, ctx) {
  if (!ctx.guidance || ctx.guidance.refs.length === 0) return [];
  const applicable = /* @__PURE__ */ new Map();
  for (const path of batch.files) {
    for (const ref of guidanceForPath(path, ctx.guidance.refs)) applicable.set(ref.path, ref);
  }
  if (applicable.size === 0) return [];
  const out = ["## Repository guidance for these files", ""];
  const project = [...applicable.values()].filter((ref) => ref.kind === "project");
  if (project.length > 0) {
    out.push(
      `Project guidance (base revision, full text in guidance.md): ${project.map((r) => r.path).join(", ")}. A change that violates a rule stated there is a finding.`,
      ""
    );
  }
  for (const ref of [...applicable.values()].filter((r) => r.kind === "review")) {
    const text = (ctx.guidance.contents.get(ref.path) ?? "").trim();
    if (!text) continue;
    out.push(`Review instructions from ${ref.path}:`, "");
    out.push(
      text.length > INLINE_REVIEW_GUIDANCE_CAP ? `${text.slice(0, INLINE_REVIEW_GUIDANCE_CAP)}
\u2026[truncated; full text in guidance.md]` : text
    );
    out.push("");
  }
  return out;
}
async function renderPayload(batch, ctx) {
  const parts = [];
  parts.push(`# Review batch ${batch.id} \u2014 ${batch.label}`);
  parts.push("");
  const sizeLine = parts.push("") - 1;
  parts.push(`Source revision: ${ctx.sourceSHA}`);
  parts.push(`Base revision: ${ctx.baseSHA}`);
  if (ctx.depth) parts.push(`Review depth: ${ctx.depth}`);
  parts.push("");
  parts.push(
    "Line numbers on the left are real line numbers in the source revision. Report them as-is; lines marked `-|` were removed and cannot be commented on."
  );
  parts.push("");
  if (ctx.intent) {
    parts.push("## Stated intent", "");
    parts.push(
      "Check each change against this: does it do what was asked, completely, without doing something else? Where the author states something specific about the change (a value is guarded, a module is the single source, behaviour is unchanged, a case is covered), test that statement against the code on its own and record it as a claim; a statement the code keeps only in part is a finding.",
      ""
    );
    parts.push(ctx.intent, "");
  }
  parts.push(...guidanceSection(batch, ctx));
  for (const path of batch.files) {
    const meta = ctx.files.get(path);
    const raw = ctx.diffs?.get(path) ?? await fileDiff(ctx.repoRoot, ctx.baseSHA, ctx.sourceSHA, path);
    parts.push(
      `<file path="${path}" status="${meta?.status ?? "edit"}" category="${meta?.category ?? "unknown"}" adds="${meta?.adds ?? 0}" dels="${meta?.dels ?? 0}" risk="${meta?.risk ?? 0}">`
    );
    if (meta?.rules && meta.rules.length > 0) {
      parts.push("");
      parts.push("Project rules for this path:");
      parts.push(...meta.rules.map((rule) => `- ${rule}`));
    }
    if (meta?.minSeverity) {
      parts.push("");
      parts.push(
        `Reporting threshold for this path: ${meta.minSeverity} and above. Lower findings are suppressed at finalize; record them only if they might be more severe than they look.`
      );
    }
    const threadNote = threadSummary(ctx.threads, path, ctx.priorFindings ?? []);
    if (threadNote) parts.push(threadNote.trimEnd());
    const summary = path.toLowerCase().endsWith(".json") && meta?.status !== "delete" && estimateTokens(raw) > LARGE_JSON_DIFF_TOKENS ? summarizeJsonChange(
      meta?.status === "add" ? void 0 : await showFile(ctx.repoRoot, ctx.baseSHA, meta?.oldPath ?? path),
      await showFile(ctx.repoRoot, ctx.sourceSHA, path)
    ) : void 0;
    if (summary) {
      parts.push(
        "",
        `Structural summary instead of the ${raw.split("\n").length}-line diff (key order ignored). Read exact lines with \`prr diff --path\`, \`prr context --path\` or \`prr grep\`; quote evidence from the file itself.`,
        "```text",
        ...summary,
        "```"
      );
    } else {
      parts.push("```diff");
      parts.push(annotateDiff(raw));
      parts.push("```");
    }
    parts.push("</file>");
    parts.push("");
  }
  if (ctx.batches) {
    parts.push(...otherChangedFiles(batch, [...ctx.files.values()], ctx.batches));
  }
  parts[sizeLine] = `Files: ${batch.files.length} \xB7 payload tokens: ~${estimateTokens(parts.join("\n"))} \xB7 risk: ${batch.risk} \xB7 plan first: ${batch.needsPlan ? "yes" : "no"}`;
  return parts.join("\n");
}

// src/core/generated.ts
import { createHash as createHash2 } from "node:crypto";
function normalizeGeneratedContent(content) {
  return content.replace(/^#if NET\d+_\d+\s*$/gm, "#if NET_TARGET").replace(/\r\n/g, "\n").trim();
}
function contentHash(content) {
  return createHash2("sha256").update(normalizeGeneratedContent(content)).digest("hex");
}
function collapseGeneratedDuplicates(files, contents) {
  const groups = /* @__PURE__ */ new Map();
  for (const file of files) {
    if (file.category !== "generated" || file.status === "delete") continue;
    const content = contents.get(file.path);
    if (!content) continue;
    const hash = contentHash(content);
    const group = groups.get(hash) ?? [];
    group.push(file.path);
    groups.set(hash, group);
  }
  const representativeByPath = /* @__PURE__ */ new Map();
  for (const paths of groups.values()) {
    if (paths.length < 2) continue;
    paths.sort((a, b) => a.localeCompare(b));
    const representative = paths[0];
    for (const path of paths) representativeByPath.set(path, representative);
  }
  return files.map((file) => {
    const representative = representativeByPath.get(file.path);
    if (!representative) return file;
    if (file.path === representative) {
      return {
        ...file,
        decision: "review",
        reason: "generated-representative",
        // Generated contracts are reviewed after handwritten source, but no
        // longer disappear entirely from semantic coverage.
        risk: Math.max(1, file.risk)
      };
    }
    return {
      ...file,
      decision: "stat-only",
      reason: `duplicate-of:${representative}`
    };
  });
}

// src/core/store.ts
import { mkdir, readFile as readFile3, writeFile as writeFile2, appendFile, readdir } from "node:fs/promises";
import { existsSync as existsSync2 } from "node:fs";
import { homedir as homedir2, platform as platform2 } from "node:os";
import { join as join4 } from "node:path";
function cacheRoot() {
  const override = process.env.PR_REVIEW_HOME;
  if (override) return override;
  if (platform2() === "win32") {
    const local = process.env.LOCALAPPDATA;
    if (local) return join4(local, "pr-review");
  }
  const xdg = process.env.XDG_CACHE_HOME;
  return join4(xdg || join4(homedir2(), ".cache"), "pr-review");
}
function runDirFor(meta) {
  const revision = meta.scope === "working-tree" || meta.sourceSHA === "WORKTREE" ? meta.targetSHA : meta.sourceSHA;
  const subject = meta.scope === "ado-pr" ? `${meta.org}-${meta.repo}-pr${meta.prId}` : `${meta.repo}-${meta.scope}`;
  const slug = `${subject}-${revision.slice(0, 12)}`.replace(/[^\w.-]/g, "_");
  return join4(cacheRoot(), slug);
}
async function findLatestRun(cwd) {
  const root = cacheRoot();
  if (!existsSync2(root)) throw new Error("No prepared run found. Run `prr prepare <pr>` first.");
  const here = (await run("git", ["rev-parse", "--show-toplevel"], {
    cwd: cwd ?? process.cwd(),
    allowFailure: true
  })).trim();
  const entries = await readdir(root, { withFileTypes: true });
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const metaPath = join4(root, entry.name, "run.json");
    if (!existsSync2(metaPath)) continue;
    const meta = JSON.parse(await readFile3(metaPath, "utf8"));
    candidates.push({
      dir: join4(root, entry.name),
      at: Date.parse(meta.createdAt) || 0,
      repoRoot: meta.repoRoot ?? ""
    });
  }
  if (candidates.length === 0) {
    throw new Error("No prepared run found. Run `prr prepare <pr>` first.");
  }
  if (!here) {
    throw new Error(
      "Cannot infer a review run outside a git repository. Pass --dir <run-directory> explicitly."
    );
  }
  const local = candidates.filter((c) => c.repoRoot === here);
  if (local.length === 0) {
    throw new Error(
      `No prepared run matches the current repository (${here}). Run \`prr prepare\` here, or pass --dir <run-directory> explicitly.`
    );
  }
  local.sort((a, b) => b.at - a.at);
  return local[0].dir;
}
async function writeJson(path, value) {
  await writeFile2(path, `${JSON.stringify(value, null, 2)}
`, "utf8");
}
async function readJson(path, fallback) {
  if (!existsSync2(path)) return fallback;
  return JSON.parse(await readFile3(path, "utf8"));
}
async function readJsonl(path) {
  if (!existsSync2(path)) return [];
  const text = await readFile3(path, "utf8");
  return text.split("\n").filter((line) => line.trim().length > 0).map((line) => JSON.parse(line));
}
function currentVerdicts(files, verdicts) {
  const hashOf = new Map(files.map((f) => [f.path, f.diffHash]));
  const latest = /* @__PURE__ */ new Map();
  for (const verdict of verdicts) {
    const expected = hashOf.get(verdict.path);
    if (expected !== void 0 && verdict.diffHash !== expected) continue;
    latest.set(verdict.path, verdict);
  }
  return latest;
}
var RunStore = class _RunStore {
  dir;
  constructor(dir) {
    this.dir = dir;
  }
  static async create(meta) {
    await mkdir(join4(meta.runDir, "payload"), { recursive: true });
    const store = new _RunStore(meta.runDir);
    await writeJson(store.path("run.json"), meta);
    return store;
  }
  static async open(dir) {
    const resolved = dir ?? await findLatestRun();
    if (!existsSync2(join4(resolved, "run.json"))) {
      throw new Error(`Not a prepared run directory: ${resolved}`);
    }
    return new _RunStore(resolved);
  }
  path(...parts) {
    return join4(this.dir, ...parts);
  }
  /**
   * Reads run.json.
   *
   * A working-tree review reads its snapshot, whose objects live outside the
   * repository, so every command on such a run makes them visible here.
   */
  async meta() {
    const meta = await readJson(this.path("run.json"), void 0);
    if (meta?.snapshot) {
      if (!existsSync2(meta.snapshot.objects)) {
        throw new Error(
          "The working-tree snapshot of this run is missing; re-run `prr prepare --working-tree`."
        );
      }
      await useSnapshotObjects(meta.repoRoot, meta.snapshot.objects);
    }
    return meta;
  }
  writePullRequest(value) {
    return writeJson(this.path("pr.json"), value);
  }
  writeThreads(threads) {
    return writeJson(this.path("threads.json"), threads);
  }
  writePolicies(value) {
    return writeJson(this.path("policies.json"), value);
  }
  writeBuilds(value) {
    return writeJson(this.path("builds.json"), value);
  }
  /** Writes a markdown document such as intent.md or guidance.md. */
  writeText(relative, content) {
    return writeFile2(this.path(relative), content, "utf8");
  }
  writePriorFindings(value) {
    return writeJson(this.path("prior-findings.json"), value);
  }
  readPriorFindings() {
    return readJson(this.path("prior-findings.json"), []);
  }
  writeResult(value) {
    return writeJson(this.path("result.json"), value);
  }
  readResult() {
    return readJson(this.path("result.json"), void 0);
  }
  readThreads() {
    return readJson(this.path("threads.json"), []);
  }
  writeFiles(files) {
    return writeJson(this.path("files.json"), files);
  }
  readFiles() {
    return readJson(this.path("files.json"), []);
  }
  writeBatches(batches) {
    return writeJson(this.path("batches.json"), batches);
  }
  readBatches() {
    return readJson(this.path("batches.json"), []);
  }
  writePayload(relative, content) {
    return writeFile2(this.path(relative), content, "utf8");
  }
  readVerdicts() {
    return readJsonl(this.path("verdicts.jsonl"));
  }
  async appendValidation(record) {
    await appendFile(this.path("validations.jsonl"), `${JSON.stringify(record)}
`, "utf8");
  }
  readValidations() {
    return readJsonl(this.path("validations.jsonl"));
  }
  async appendVerdicts(verdicts) {
    if (verdicts.length === 0) return;
    const lines = verdicts.map((v) => JSON.stringify(v)).join("\n");
    await appendFile(this.path("verdicts.jsonl"), `${lines}
`, "utf8");
  }
  readFindings() {
    return readJsonl(this.path("findings.jsonl"));
  }
  async appendFindings(findings) {
    if (findings.length === 0) return;
    const lines = findings.map((f) => JSON.stringify(f)).join("\n");
    await appendFile(this.path("findings.jsonl"), `${lines}
`, "utf8");
  }
  async replaceFindings(findings) {
    const lines = findings.map((f) => JSON.stringify(f)).join("\n");
    await writeFile2(this.path("findings.jsonl"), findings.length ? `${lines}
` : "", "utf8");
  }
  readClaims() {
    return readJson(this.path("claims.json"), { claims: [] });
  }
  writeClaims(ledger) {
    return writeJson(this.path("claims.json"), ledger);
  }
  /**
   * Keeps recorded verdicts only where they still describe the prepared review.
   *
   * Re-running `prepare` on the same run directory is normally a resume, but
   * the run is keyed by the source revision alone: the base can move, the scope
   * can narrow with --since, a working tree changes without any revision
   * changing at all, and the intent, rules, guidance or depth can differ. A
   * file's verdict vouches for more than its own diff, so when the review input
   * changed (`inputChanged`) every verdict is discarded. `keepUnchanged` asks to
   * keep verdicts whose own diff is unchanged anyway. Either way, a verdict
   * carries over only when its file is still reviewable and its diff identity
   * is unchanged. Findings are kept: finalize re-verifies them against the
   * revision. Checked claims are cleared with `resetClaims`.
   */
  async reconcileProgress(files, batches, opts = {}) {
    let claimsCleared = 0;
    if (opts.resetClaims) {
      const ledger = await this.readClaims();
      claimsCleared = ledger.claims.length + (ledger.none !== void 0 ? 1 : 0);
      if (claimsCleared > 0) await this.writeClaims({ claims: [] });
    }
    const verdicts = await this.readVerdicts();
    if (verdicts.length === 0) return { kept: 0, dropped: 0, claimsCleared };
    const discardAll = opts.inputChanged === true && opts.keepUnchanged !== true;
    const byPath = new Map(files.map((f) => [f.path, f]));
    const batchOf = new Map(batches.flatMap((b) => b.files.map((path) => [path, b.id])));
    const keptPaths = /* @__PURE__ */ new Set();
    const allPaths = /* @__PURE__ */ new Set();
    const kept = [];
    for (const verdict of verdicts) {
      allPaths.add(verdict.path);
      const file = byPath.get(verdict.path);
      if (discardAll || file?.decision !== "review" || file.diffHash === void 0 || verdict.diffHash !== file.diffHash) {
        continue;
      }
      keptPaths.add(verdict.path);
      kept.push({ ...verdict, batch: batchOf.get(verdict.path) ?? verdict.batch });
    }
    const lines = kept.map((v) => JSON.stringify(v)).join("\n");
    await writeFile2(this.path("verdicts.jsonl"), kept.length ? `${lines}
` : "", "utf8");
    return { kept: keptPaths.size, dropped: allPaths.size - keptPaths.size, claimsCleared };
  }
  /**
   * Clears recorded progress while keeping the pinned evidence.
   *
   * Re-running `prepare` on the same revision is normally a resume, so
   * verdicts and findings survive by default; discarding them has to be asked
   * for explicitly.
   */
  async resetProgress() {
    await writeFile2(this.path("verdicts.jsonl"), "", "utf8");
    await writeFile2(this.path("findings.jsonl"), "", "utf8");
    await writeJson(this.path("claims.json"), { claims: [] });
  }
};

// src/core/snapshot.ts
import { copyFile, lstat, mkdir as mkdir2, mkdtemp as mkdtemp2, rm as rm2, stat as stat2, utimes } from "node:fs/promises";
import { existsSync as existsSync3 } from "node:fs";
import { tmpdir as tmpdir2 } from "node:os";
import { isAbsolute as isAbsolute2, join as join5, resolve as resolve2 } from "node:path";
var SNAPSHOT_FILE_LIMIT = 8 * 1024 * 1024;
function splitZ2(out) {
  return out.split("\0").filter((part) => part.length > 0);
}
async function gitPath(repo, name) {
  const path = await run("git", ["rev-parse", "--git-path", name], { cwd: repo });
  return isAbsolute2(path) ? path : resolve2(repo, path);
}
async function captureWorktree(repo, head, objects, opts = {}) {
  const unmerged = await run("git", ["ls-files", "-u", "-z"], { cwd: repo });
  if (unmerged) {
    throw new Error(
      "Cannot capture the working tree: it has unresolved merge conflicts. Resolve them first; nothing was reviewed."
    );
  }
  const limit = opts.limit ?? SNAPSHOT_FILE_LIMIT;
  const omitted = [];
  const untracked = splitZ2(
    await run("git", ["-c", "core.quotepath=false", "ls-files", "--others", "--exclude-standard", "-z"], {
      cwd: repo
    })
  );
  for (const path of untracked) {
    try {
      if ((await lstat(join5(repo, path))).size > limit) omitted.push(path);
    } catch {
    }
  }
  const repoObjects = await objectStoreOf(repo);
  await rm2(objects, { recursive: true, force: true });
  await mkdir2(objects, { recursive: true });
  const scratch = await mkdtemp2(join5(tmpdir2(), "prr-snapshot-"));
  try {
    const index = join5(scratch, "index");
    const env = { GIT_INDEX_FILE: index, ...objectEnv(objects, [repoObjects]) };
    const userIndex = await gitPath(repo, "index");
    const split = await run("git", ["config", "--bool", "core.splitIndex"], { cwd: repo, allowFailure: true });
    if (existsSync3(userIndex) && split !== "true") {
      await copyFile(userIndex, index);
      const { atime, mtime } = await stat2(userIndex);
      await utimes(index, atime, mtime);
    } else {
      const sparse = await run("git", ["ls-files", "-t", "-z"], { cwd: repo });
      if (splitZ2(sparse).some((entry) => entry.startsWith("S "))) {
        throw new Error(
          "Cannot capture the working tree: it is a sparse checkout with a split index. Nothing was reviewed."
        );
      }
      await run("git", ["read-tree", head], { cwd: repo, env });
    }
    const exclude = omitted.map((path) => `:(exclude,literal)${path}`);
    await run(
      "git",
      ["-c", "advice.addEmbeddedRepo=false", "add", "-A", "--", ".", ...exclude],
      { cwd: repo, env }
    );
    const tree = await run("git", ["write-tree"], { cwd: repo, env });
    return { tree, omitted };
  } catch (err) {
    if (err instanceof ProcError) {
      throw new Error(
        `Cannot capture the working tree: ${err.stderr.split("\n")[0] || err.message}. Nothing was reviewed.`
      );
    }
    throw err;
  } finally {
    await rm2(scratch, { recursive: true, force: true });
  }
}
async function snapshotDrift(repo, base, snapshot, files) {
  const scratch = await mkdtemp2(join5(tmpdir2(), "prr-drift-"));
  try {
    const objects = join5(scratch, "objects");
    const live = await captureWorktree(repo, base, objects, { limit: Number.MAX_SAFE_INTEGER });
    const env = objectEnv(objects, [await objectStoreOf(repo), snapshot.objects]);
    const names = (a, b) => run(
      "git",
      ["-c", "core.quotepath=false", "diff", "--no-ext-diff", "--no-textconv", "--name-only", "-z", "--no-renames", a, b],
      { cwd: repo, env }
    ).then(splitZ2);
    const moved = new Set(await names(snapshot.tree, live.tree));
    const nowChanged = new Set(await names(base, live.tree));
    const prepared = new Set(files.flatMap((f) => f.oldPath ? [f.path, f.oldPath] : [f.path]));
    const omitted = new Set(snapshot.omitted);
    const drift = { added: [], removed: [], changed: [] };
    for (const path of [...moved].sort()) {
      if (omitted.has(path)) continue;
      if (!prepared.has(path)) drift.added.push(path);
      else if (!nowChanged.has(path)) drift.removed.push(path);
      else drift.changed.push(path);
    }
    return drift;
  } finally {
    await rm2(scratch, { recursive: true, force: true });
  }
}
async function matchesSnapshot(repo, base, snapshot) {
  const drift = await snapshotDrift(repo, base, snapshot, []);
  return drift.added.length + drift.removed.length + drift.changed.length === 0;
}

// src/core/intent.ts
var DESCRIPTION_CAP = 4e3;
var WORK_ITEM_FIELD_CAP = 1500;
var COMMIT_CAP = 400;
var REQUIREMENTS_CAP = 16e3;
var PAYLOAD_INTENT_CAP = 2500;
var ENTITIES = {
  "&nbsp;": " ",
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'"
};
function htmlToText(html) {
  return html.replace(/<\s*br\s*\/?>/gi, "\n").replace(/<\s*li[^>]*>/gi, "\n- ").replace(/<\/\s*(p|div|h[1-6]|tr|ul|ol)\s*>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&[a-z#0-9]+;/gi, (entity) => ENTITIES[entity.toLowerCase()] ?? entity).replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
function demoteHeadings(text) {
  let fence;
  return text.split("\n").map((line) => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = void 0;
      return line;
    }
    return fence ? line : line.replace(/^(#{1,4})(\s)/, "###$1$2");
  }).join("\n");
}
function authoredText(description) {
  return description.replace(/<!--[\s\S]*?-->/g, "").split("\n").filter((line) => {
    const t = line.trim();
    if (!t) return false;
    if (/^#{1,6}(\s|$)/.test(t)) return false;
    if (/^[-*+]\s+\[\s\]/.test(t)) return false;
    if (/^([-*+]|\d+[.)])\s*$/.test(t)) return false;
    if (/^([-*_]\s*){3,}$/.test(t)) return false;
    return true;
  }).join("\n").trim();
}
function descriptionState(description) {
  if (description === void 0) return "absent";
  if (!description.trim()) return "empty";
  return authoredText(description) ? "text" : "template";
}
function hasAuthoredClaims(intent) {
  return descriptionState(intent.description) === "text" || (intent.commits?.length ?? 0) > 0;
}
function cap(text, limit) {
  const trimmed = text.trim();
  return trimmed.length > limit ? `${trimmed.slice(0, limit)} \u2026[truncated]` : trimmed;
}
function renderIntent(intent) {
  const parts = ["# Change intent", "", `**Title:** ${intent.title}`, ""];
  if (intent.description !== void 0) {
    parts.push("## Description", "");
    const state = descriptionState(intent.description);
    parts.push(
      state === "text" ? demoteHeadings(cap(intent.description, DESCRIPTION_CAP)) : state === "template" ? "_(unfilled template: only headings, comments and unchecked boxes; the author wrote nothing)_" : "_(empty)_"
    );
    parts.push("");
  }
  if (intent.workItems && intent.workItems.length > 0) {
    parts.push("## Linked work items", "");
    for (const item of intent.workItems) {
      const label = [item.type, item.state].filter(Boolean).join(", ");
      parts.push(`### #${item.id} ${item.title ?? ""}${label ? ` (${label})` : ""}`.trimEnd());
      if (item.description) {
        parts.push("", cap(htmlToText(item.description), WORK_ITEM_FIELD_CAP));
      }
      if (item.acceptanceCriteria) {
        parts.push("", "**Acceptance criteria**", "", cap(htmlToText(item.acceptanceCriteria), WORK_ITEM_FIELD_CAP));
      }
      parts.push("");
    }
  } else if (intent.workItemsError) {
    parts.push(`_Linked work items unavailable: ${intent.workItemsError}_`, "");
  } else if (intent.workItems) {
    parts.push("_No linked work items._", "");
  }
  if (intent.requirements) {
    parts.push(
      `## Requirements supplied by the reviewer (${intent.requirements.source})`,
      "",
      demoteHeadings(intent.requirements.text.trim()),
      ""
    );
  }
  if (intent.commits && intent.commits.length > 0) {
    parts.push("## Commit messages (newest first)", "");
    for (const message of intent.commits) {
      parts.push(`- ${cap(message, COMMIT_CAP).replace(/\n+/g, "\n  ")}`);
    }
    parts.push("");
  }
  return parts.join("\n");
}
function intentExcerpt(rendered) {
  const body = rendered.replace(/^# Change intent\s*/, "").trim();
  if (body.length <= PAYLOAD_INTENT_CAP) return body;
  return `${body.slice(0, PAYLOAD_INTENT_CAP)}

\u2026[excerpt; the full text is in intent.md]`;
}

// src/core/claims.ts
import { createHash as createHash3 } from "node:crypto";
var CLAIM_STATUSES = ["holds", "partial", "contradicted", "unverifiable"];
function claimsCheckRequired(meta) {
  return meta.intentClaims === true && meta.depth !== "quick" && meta.compareTo === void 0;
}
function normalizeQuote(text) {
  return text.replace(/\s+/g, " ").trim();
}
function claimId(quote) {
  return createHash3("sha1").update(normalizeQuote(quote).toLowerCase()).digest("hex").slice(0, 12);
}
function claimCounts(ledger) {
  const counts = { holds: 0, partial: 0, contradicted: 0, unverifiable: 0 };
  for (const claim of ledger.claims) counts[claim.status]++;
  return counts;
}
function firstLine(text) {
  return text.trim().split("\n")[0].trim().slice(0, 160);
}
function renderClaim(claim) {
  const parts = [`- **${claim.status}** \u2014 \u201C${normalizeQuote(claim.quote)}\u201D \u2014 ${claim.detail}`];
  if (claim.evidence) parts.push(` (\`${claim.evidence.path}\`: \`${firstLine(claim.evidence.text)}\`)`);
  if (claim.finding) parts.push(` \u2192 finding ${claim.finding}`);
  if (claim.question) parts.push(` \u2192 open question`);
  return parts.join("");
}
function renderClaims(ledger) {
  const sections = [];
  if (ledger.claims.length > 0) {
    const order = ["contradicted", "partial", "unverifiable", "holds"];
    const sorted = [...ledger.claims].sort(
      (a, b) => order.indexOf(a.status) - order.indexOf(b.status) || a.quote.localeCompare(b.quote)
    );
    sections.push(
      "#### Description claims checked (summarize in the Summary; unverifiable ones are validation gaps)\n\n" + sorted.map(renderClaim).join("\n")
    );
  } else if (ledger.none) {
    sections.push(`#### Description claims

_No concrete, checkable claim: ${ledger.none.reason}_`);
  }
  const questions = ledger.claims.filter((claim) => claim.question);
  if (questions.length > 0) {
    sections.push(
      "#### For Open Questions (description claims)\n\n" + questions.map((claim) => `- \u201C${normalizeQuote(claim.quote)}\u201D (${claim.status}): ${claim.question}`).join("\n")
    );
  }
  return sections;
}

// src/core/riskTier.ts
var LARGE_CHURN = 1e3;
var SMALL_CHURN = 300;
var LOW_RISK_CATEGORIES = /* @__PURE__ */ new Set(["docs", "test", "generated", "lock"]);
var MIGRATION = /(^|\/)migrations?\//i;
function computeRiskTier(files, alwaysHuman = []) {
  const high = [];
  const humans = [];
  const security = files.filter((f) => f.decision !== "skip" && f.signals?.includes("security"));
  if (security.length > 0) {
    high.push(`security-sensitive path: ${listPaths(security)}`);
  }
  const migrations = files.filter((f) => MIGRATION.test(f.path) && f.category !== "generated");
  if (migrations.length > 0) {
    high.push(`schema migration: ${listPaths(migrations)}`);
  }
  const secrets = files.filter((f) => f.reason === "secret-path");
  if (secrets.length > 0) {
    high.push(`credential-like file changed: ${listPaths(secrets)}`);
  }
  const churn = files.filter((f) => f.decision === "review").reduce((sum, f) => sum + f.adds + f.dels, 0);
  if (churn > LARGE_CHURN) {
    high.push(`${churn} reviewable lines changed (> ${LARGE_CHURN})`);
  }
  if (alwaysHuman.length > 0) {
    const pinned = files.filter((f) => matchesAny(f.path, alwaysHuman));
    if (pinned.length > 0) humans.push(`always-human path: ${listPaths(pinned)}`);
  }
  if (high.length > 0) {
    return { tier: "high", approvers: 2, reasons: [...high, ...humans] };
  }
  const behavioural = files.filter((f) => !LOW_RISK_CATEGORIES.has(f.category));
  if (behavioural.length === 0 && churn <= SMALL_CHURN && humans.length === 0) {
    return {
      tier: "low",
      approvers: 0,
      reasons: [`only ${describeCategories(files)} changed, ${churn} lines`]
    };
  }
  const reasons = [...humans];
  if (behavioural.length > 0) {
    reasons.push(`${behavioural.length} behavioural file(s), ${churn} reviewable lines`);
  }
  return { tier: "standard", approvers: 1, reasons };
}
function listPaths(files) {
  const shown = files.slice(0, 3).map((f) => f.path);
  return files.length > 3 ? `${shown.join(", ")} (+${files.length - 3} more)` : shown.join(", ");
}
function describeCategories(files) {
  const categories = [...new Set(files.map((f) => f.category))].sort();
  return categories.length > 0 ? categories.join("/") : "no";
}

// src/core/inputIdentity.ts
import { createHash as createHash4 } from "node:crypto";
var INPUT_PARTS = ["revisions", "changes", "rules", "guidance", "intent", "depth"];
function hashFields(fields) {
  const hash = createHash4("sha256");
  for (const field of fields) {
    const bytes = Buffer.from(field, "utf8");
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(bytes.length));
    hash.update(length);
    hash.update(bytes);
  }
  return hash.digest("hex");
}
function computeInputIdentity(input) {
  const files = [...input.files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const changes = files.flatMap((f) => [
    f.path,
    f.oldPath ?? "",
    f.status,
    f.decision,
    f.reason,
    // Files without a diff identity (not reviewed) still count by their size.
    f.diffHash ?? `${f.adds}+${f.dels}-${f.binary ? "binary" : "text"}`
  ]);
  const rules = JSON.stringify({
    entries: input.rules.entries,
    exclude: input.rules.exclude,
    alwaysHuman: input.rules.alwaysHuman,
    riskPaths: input.rules.riskPaths,
    maxLowFindings: input.rules.maxLowFindings ?? null
  });
  const guidance = [...input.guidance].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0).flatMap((g) => [g.path, g.content]);
  const parts = {
    // A working tree's snapshot changes with its content, which "changes"
    // already names; only HEAD identifies its revision.
    revisions: hashFields([
      input.scope,
      input.baseSHA,
      input.scope === "working-tree" ? "" : input.sourceSHA,
      String(input.compareTo ?? "")
    ]),
    changes: hashFields(changes),
    rules: hashFields([rules]),
    guidance: hashFields(guidance),
    intent: hashFields([input.intent ?? ""]),
    depth: hashFields([input.depth])
  };
  return {
    version: 1,
    digest: hashFields(INPUT_PARTS.flatMap((part) => [part, parts[part]])),
    parts
  };
}
function changedInputParts(previous, current) {
  if (!previous || previous.version !== current.version || !previous.parts) return "unknown";
  if (previous.digest === current.digest) return [];
  return INPUT_PARTS.filter((part) => previous.parts[part] !== current.parts[part]);
}

// src/version.ts
var TOOL_VERSION = "0.4.0";

// src/commands/prepare.ts
var DEPTHS = ["quick", "standard", "deep"];
var MAX_WORK_ITEMS = 10;
async function readRequirements(file) {
  const path = resolve3(process.cwd(), file);
  let text;
  try {
    text = (await readFile4(path, "utf8")).replace(/^\uFEFF/, "").trim();
  } catch (err) {
    throw new Error(`--intent-file: cannot read ${file}: ${err.message}`);
  }
  if (!text) throw new Error(`--intent-file: ${file} is empty.`);
  if (text.length > REQUIREMENTS_CAP) {
    throw new Error(
      `--intent-file: ${file} has ${text.length} characters; keep it to the requirements of this change (at most ${REQUIREMENTS_CAP}).`
    );
  }
  return { source: basename(path), text };
}
async function resolveTarget(target, cwd) {
  const fromUrl = parsePrUrl(target);
  if (fromUrl?.prId) return fromUrl;
  const prId = Number.parseInt(target, 10);
  if (!Number.isFinite(prId)) {
    throw new Error(`Cannot interpret "${target}" as an Azure DevOps pull request URL or id.`);
  }
  const origin = await remoteUrl(cwd);
  const fromRemote = origin ? parseRemoteUrl(origin) : void 0;
  if (!fromRemote) {
    throw new Error(
      `A bare pull request id needs an Azure DevOps "origin" remote to inherit from; origin is "${origin || "unset"}". Pass the full pull request URL instead.`
    );
  }
  return { ...fromRemote, prId };
}
function fieldText(item, name) {
  const value = item.fields?.[name];
  return typeof value === "string" && value.trim() ? value : void 0;
}
async function loadWorkItems(client, prId) {
  try {
    const ids = (await client.listPullRequestWorkItemIds(prId)).slice(0, MAX_WORK_ITEMS);
    const items = await client.getWorkItems(ids);
    return {
      items: items.map((item) => ({
        id: item.id,
        type: fieldText(item, "System.WorkItemType"),
        state: fieldText(item, "System.State"),
        title: fieldText(item, "System.Title"),
        description: fieldText(item, "System.Description") ?? fieldText(item, "Microsoft.VSTS.TCM.ReproSteps"),
        acceptanceCriteria: fieldText(item, "Microsoft.VSTS.Common.AcceptanceCriteria")
      }))
    };
  } catch (err) {
    return { error: err.message.split("\n")[0].slice(0, 200) };
  }
}
async function optionalEvidence(load) {
  try {
    return { available: true, items: await load() };
  } catch (err) {
    return {
      available: false,
      items: [],
      error: err.message.slice(0, 300)
    };
  }
}
async function prepareAdoScope(args, root) {
  const target = await resolveTarget(args.target, root);
  const client = new AdoClient(target);
  const [pr, iterations] = await Promise.all([
    client.getPullRequest(target.prId),
    client.listIterations(target.prId)
  ]);
  if (iterations.length === 0) {
    throw new Error(`Pull request ${target.prId} reports no iterations.`);
  }
  const iteration = args.iteration !== void 0 ? iterations.find((it) => it.id === args.iteration) : iterations[iterations.length - 1];
  if (!iteration) {
    throw new Error(
      `Iteration ${args.iteration} not found; available: ${iterations.map((i) => i.id).join(", ")}.`
    );
  }
  const sourceSHA = iteration.sourceRefCommit.commitId;
  const targetSHA = iteration.targetRefCommit.commitId;
  const baseSHA = iteration.commonRefCommit.commitId;
  const projectId = pr.repository?.project?.id;
  const unavailablePolicies = {
    available: false,
    items: [],
    error: projectId ? void 0 : "Pull request metadata did not include a project id."
  };
  const [threads, changeEntries, builds, policies, workItems] = await Promise.all([
    client.listThreads(target.prId),
    client.listIterationChanges(target.prId, iteration.id, args.since),
    optionalEvidence(() => client.listPullRequestStatuses(target.prId)),
    projectId ? optionalEvidence(() => client.listPolicyEvaluations(target.prId, projectId)) : Promise.resolve(unavailablePolicies),
    loadWorkItems(client, target.prId)
  ]);
  const cred = await getCredential();
  await fetchCommits(root, remoteUrlFor(target), [sourceSHA, baseSHA], cred.header);
  const trackingIds = /* @__PURE__ */ new Map();
  const iterationPaths = /* @__PURE__ */ new Set();
  for (const entry of changeEntries) {
    const path = (entry.item.path ?? "").replace(/^\//, "");
    if (!path || entry.item.isFolder) continue;
    iterationPaths.add(path);
    if (entry.changeTrackingId !== void 0) trackingIds.set(path, entry.changeTrackingId);
  }
  return {
    meta: {
      toolVersion: TOOL_VERSION,
      createdAt: (/* @__PURE__ */ new Date()).toISOString(),
      scope: "ado-pr",
      org: target.org,
      project: target.project,
      ...projectId ? { projectId } : {},
      repo: target.repo,
      repoId: pr.repository?.id ?? "",
      prId: target.prId,
      title: pr.title,
      author: pr.createdBy?.displayName ?? "unknown",
      isDraft: pr.isDraft === true,
      status: pr.status,
      sourceBranch: pr.sourceRefName.replace(/^refs\/heads\//, ""),
      targetBranch: pr.targetRefName.replace(/^refs\/heads\//, ""),
      iterationId: iteration.id,
      ...args.since !== void 0 ? { compareTo: args.since } : {},
      sourceSHA,
      targetSHA,
      baseSHA,
      repoRoot: root,
      webUrl: webUrlFor(target, target.prId)
    },
    threads,
    trackingIds,
    iterationPaths,
    pullRequest: {
      title: pr.title,
      description: pr.description ?? "",
      author: pr.createdBy?.displayName ?? "unknown",
      status: pr.status,
      isDraft: pr.isDraft,
      labels: (pr.labels ?? []).map((l) => l.name),
      iterations: iterations.map((it) => ({
        id: it.id,
        createdDate: it.createdDate,
        description: it.description,
        sourceSHA: it.sourceRefCommit.commitId
      })),
      workItems: workItems.items ?? [],
      ...workItems.error ? { workItemsError: workItems.error } : {}
    },
    policies,
    builds,
    intent: {
      title: pr.title,
      description: pr.description ?? "",
      ...workItems.items ? { workItems: workItems.items } : {},
      ...workItems.error ? { workItemsError: workItems.error } : {}
    },
    credentialSource: cred.source
  };
}
async function prepareLocalScope(args, root) {
  const repoName = root.slice(root.lastIndexOf("/") + 1);
  const branch = await currentBranch(root) || "HEAD";
  if (args.workingTree) {
    const headSHA = await revParse(root, "HEAD");
    return {
      meta: {
        toolVersion: TOOL_VERSION,
        createdAt: (/* @__PURE__ */ new Date()).toISOString(),
        scope: "working-tree",
        repo: repoName,
        title: `Working tree of ${branch}`,
        sourceBranch: branch,
        targetBranch: branch,
        sourceSHA: WORKTREE,
        targetSHA: headSHA,
        baseSHA: headSHA,
        repoRoot: root
      },
      threads: [],
      trackingIds: /* @__PURE__ */ new Map(),
      credentialSource: "none"
    };
  }
  const baseRef = args.branch;
  const base = await mergeBase(root, baseRef, "HEAD");
  const sourceSHA = await revParse(root, "HEAD");
  const commits = await commitMessages(root, base, sourceSHA);
  return {
    intent: { title: commits[0]?.split("\n")[0] ?? `${branch} vs ${baseRef}`, commits },
    meta: {
      toolVersion: TOOL_VERSION,
      createdAt: (/* @__PURE__ */ new Date()).toISOString(),
      scope: "branch",
      repo: repoName,
      title: `${branch} vs ${baseRef}`,
      sourceBranch: branch,
      targetBranch: baseRef,
      sourceSHA,
      targetSHA: await revParse(root, baseRef),
      baseSHA: base,
      repoRoot: root
    },
    threads: [],
    trackingIds: /* @__PURE__ */ new Map(),
    credentialSource: "none"
  };
}
async function prepare(args) {
  const cwd = args.repo ?? process.cwd();
  const root = await repoRoot(cwd);
  const isLocal = args.branch !== void 0 || args.workingTree === true;
  if (!isLocal && !args.target) {
    throw new Error(
      "`prr prepare` needs a pull request URL or id, or --branch <base>, or --working-tree."
    );
  }
  const depth = args.depth ?? "standard";
  if (!DEPTHS.includes(depth)) {
    throw new Error(`--depth must be one of ${DEPTHS.join(", ")}.`);
  }
  const scope = isLocal ? await prepareLocalScope(args, root) : await prepareAdoScope(args, root);
  if (args.intentFile) {
    scope.intent = {
      ...scope.intent ?? { title: scope.meta.title },
      requirements: await readRequirements(args.intentFile)
    };
  }
  let snapshot;
  if (scope.meta.scope === "working-tree") {
    const objects = join6(runDirFor(scope.meta), "snapshot", "objects");
    const captured = await captureWorktree(root, scope.meta.baseSHA, objects);
    await useSnapshotObjects(root, objects);
    snapshot = {
      tree: captured.tree,
      objects,
      capturedAt: (/* @__PURE__ */ new Date()).toISOString(),
      omitted: captured.omitted
    };
    scope.meta.sourceSHA = captured.tree;
  }
  const rules = await loadRules(root, args.rule, { rev: scope.meta.baseSHA });
  let changes = await listChanges(root, scope.meta.baseSHA, scope.meta.sourceSHA);
  if (args.since !== void 0 && scope.iterationPaths) {
    changes = changes.filter((c) => scope.iterationPaths.has(c.path));
  }
  let files = triage(changes, scope.trackingIds, { maxFileTokens: 6e4, rules });
  for (const path of snapshot?.omitted ?? []) {
    files.push({
      path,
      status: "add",
      adds: 0,
      dels: 0,
      binary: false,
      category: "unknown",
      decision: "skip",
      reason: "not-captured-size-limit",
      risk: 0,
      tokens: 0
    });
  }
  const generated = files.filter((file) => file.category === "generated");
  if (generated.length > 1) {
    const contentPairs = await Promise.all(
      generated.map(async (file) => [
        file.path,
        await showFile(root, scope.meta.sourceSHA, file.path)
      ])
    );
    files = collapseGeneratedDuplicates(files, new Map(contentPairs));
  }
  const preset = batchOptionsFor(depth);
  const batches = buildBatches(files, {
    ...preset,
    ...args.maxFiles !== void 0 ? { maxFiles: args.maxFiles } : {},
    ...args.maxTokens !== void 0 ? { maxTokens: args.maxTokens } : {}
  });
  const reviewPaths = files.filter((f) => f.decision === "review").map((f) => f.path);
  const diffs = /* @__PURE__ */ new Map();
  for (const path of reviewPaths) {
    diffs.set(path, await fileDiff(root, scope.meta.baseSHA, scope.meta.sourceSHA, path));
  }
  files = files.map(
    (f) => diffs.has(f.path) ? { ...f, diffHash: diffIdentity(diffs.get(f.path)) } : f
  );
  const baseTree = await listTree(root, scope.meta.baseSHA);
  const guidanceContents = /* @__PURE__ */ new Map();
  for (const path of instructionFiles(baseTree)) {
    guidanceContents.set(path, await showFile(root, scope.meta.baseSHA, path));
  }
  const guidanceRefs = selectGuidance(baseTree, reviewPaths, guidanceContents);
  for (const ref of guidanceRefs) {
    if (!guidanceContents.has(ref.path)) {
      guidanceContents.set(ref.path, await showFile(root, scope.meta.baseSHA, ref.path));
    }
  }
  const configChanges = files.filter((f) => isReviewConfiguration(f.path)).map((f) => f.path);
  const priorFindings = await collectPriorFindings(
    scope.threads,
    (path) => showFile(root, scope.meta.sourceSHA, path),
    {
      renames: new Map(
        files.flatMap((f) => f.oldPath && f.oldPath !== f.path ? [[f.oldPath, f.path]] : [])
      ),
      changedPaths: files.filter((f) => f.status !== "delete" && !f.binary && f.category !== "secret").map((f) => f.path)
    }
  );
  const riskTier = computeRiskTier(files, rules.alwaysHuman);
  const intentDoc = scope.intent ? renderIntent(scope.intent) : void 0;
  const inputIdentity = computeInputIdentity({
    scope: scope.meta.scope,
    baseSHA: scope.meta.baseSHA,
    sourceSHA: scope.meta.sourceSHA,
    ...scope.meta.compareTo !== void 0 ? { compareTo: scope.meta.compareTo } : {},
    files,
    rules,
    guidance: guidanceRefs.map((ref) => ({ path: ref.path, content: guidanceContents.get(ref.path) ?? "" })),
    ...intentDoc ? { intent: intentDoc } : {},
    depth
  });
  const runDir = runDirFor(scope.meta);
  const previous = await readPreviousMeta(runDir);
  const inputChanges = previous ? changedInputParts(previous.inputIdentity, inputIdentity) : [];
  const inputChanged = inputChanges === "unknown" || inputChanges.length > 0;
  const meta = {
    ...scope.meta,
    runDir,
    depth,
    riskTier,
    ...rules.sources.length > 0 ? { ruleSources: rules.sources } : {},
    ...rules.maxLowFindings !== void 0 ? { limits: { maxLowFindings: rules.maxLowFindings } } : {},
    ...guidanceRefs.length > 0 ? { guidanceFiles: guidanceRefs.map((ref) => ref.path) } : {},
    ...scope.intent && hasAuthoredClaims(scope.intent) ? { intentClaims: true } : {},
    inputIdentity,
    ...snapshot ? { snapshot } : {}
  };
  const store = await RunStore.create(meta);
  if (args.reset) await store.resetProgress();
  const keepUnchanged = args.keepUnchanged === true;
  const reconciled = await store.reconcileProgress(files, batches, {
    inputChanged,
    keepUnchanged,
    // Claims quote the intent and are settled against the whole change.
    resetClaims: inputChanges === "unknown" || inputChanges.length > 0 && (!keepUnchanged || inputChanges.includes("intent"))
  });
  const carried = { ...reconciled, inputChanges, keepUnchanged };
  if (scope.pullRequest) await store.writePullRequest(scope.pullRequest);
  if (scope.policies) await store.writePolicies(scope.policies);
  if (scope.builds) await store.writeBuilds(scope.builds);
  await store.writeThreads(scope.threads);
  await store.writeFiles(files);
  await store.writeBatches(batches);
  await store.writePriorFindings(priorFindings);
  if (intentDoc) await store.writeText("intent.md", intentDoc);
  if (guidanceRefs.length > 0) {
    await store.writeText("guidance.md", renderGuidance(guidanceRefs, guidanceContents));
  }
  const fileMap = new Map(files.map((f) => [f.path, f]));
  for (const batch of batches) {
    const content = await renderPayload(batch, {
      repoRoot: root,
      baseSHA: meta.baseSHA,
      sourceSHA: meta.sourceSHA,
      files: fileMap,
      threads: scope.threads,
      depth,
      ...intentDoc ? { intent: intentExcerpt(intentDoc) } : {},
      guidance: { refs: guidanceRefs, contents: guidanceContents },
      priorFindings,
      diffs,
      batches
    });
    await store.writePayload(batch.payload, content);
    batch.estTokens = estimateTokens(content);
  }
  await store.writeBatches(batches);
  return formatSummary({
    meta,
    files,
    batches,
    threadCount: scope.threads.length,
    credSource: scope.credentialSource,
    carried,
    ruleSources: rules.sources,
    unmatchableGlobs: backslashGlobs(rules),
    policies: scope.policies,
    builds: scope.builds,
    intent: scope.intent,
    guidance: guidanceRefs,
    configChanges,
    priorFindings,
    riskTier
  });
}
function evidenceSummary(evidence) {
  if (!evidence) return "not applicable";
  if (!evidence.available) return `unavailable (${evidence.error ?? "request failed"})`;
  if (evidence.items.length === 0) return "none reported";
  const counts = /* @__PURE__ */ new Map();
  for (const item of evidence.items) {
    const state = (item.status ?? item.state ?? "unknown").toLowerCase();
    counts.set(state, (counts.get(state) ?? 0) + 1);
  }
  return [...counts].map(([state, count]) => `${state} x${count}`).join(", ");
}
function formatSummary(input) {
  const { meta, files, batches, threadCount, credSource, carried, ruleSources, policies, builds } = input;
  const counts = { review: 0, "stat-only": 0, skip: 0 };
  for (const f of files) counts[f.decision]++;
  const lines = [];
  if (meta.scope === "ado-pr") {
    lines.push(`PR ${meta.prId} \xB7 ${meta.title}`);
    lines.push(
      `${meta.sourceBranch} -> ${meta.targetBranch} \xB7 ${meta.status}${meta.isDraft ? " (draft)" : ""}`
    );
    lines.push(
      `iteration ${meta.iterationId}${meta.compareTo !== void 0 ? ` (since ${meta.compareTo})` : ""} \xB7 source ${meta.sourceSHA.slice(0, 10)} \xB7 base ${meta.baseSHA.slice(0, 10)} \xB7 auth ${credSource}`
    );
  } else {
    lines.push(`${meta.scope} \xB7 ${meta.title}`);
    lines.push(
      `${meta.snapshot ? "snapshot" : "source"} ${meta.sourceSHA.slice(0, 10)} \xB7 base ${meta.baseSHA.slice(0, 10)} \xB7 ` + meta.repoRoot
    );
    if (meta.snapshot) {
      lines.push(
        "  the working tree was captured now; this review reads that capture, and edits made after it are not part of it"
      );
      if (meta.snapshot.omitted.length > 0) {
        lines.push(
          `  not captured (untracked, over ${SNAPSHOT_FILE_LIMIT / 1024 / 1024} MiB): ` + meta.snapshot.omitted.slice(0, 5).join(", ") + (meta.snapshot.omitted.length > 5 ? `, \u2026 ${meta.snapshot.omitted.length - 5} more` : "")
        );
      }
    }
  }
  lines.push(
    `files ${files.length}: review ${counts.review}, stat-only ${counts["stat-only"]}, skipped ${counts.skip}` + (meta.scope === "ado-pr" ? ` \xB7 existing threads ${threadCount}` : "")
  );
  const notReviewed = files.filter((f) => f.decision !== "review");
  if (notReviewed.length > 0) {
    const grouped = /* @__PURE__ */ new Map();
    for (const f of notReviewed) grouped.set(f.reason, (grouped.get(f.reason) ?? 0) + 1);
    lines.push(
      `  not reviewed: ${[...grouped].map(([reason, n]) => `${reason} x${n}`).join(", ")} (listed in files.json, must be reported in the summary)`
    );
  }
  if (ruleSources.length > 0) {
    lines.push(`  rules: ${ruleSources.join(", ")}`);
  }
  for (const glob of input.unmatchableGlobs) {
    lines.push(`  WARNING: ${glob} contains a backslash and will not match; separate directories with "/"`);
  }
  lines.push(`  depth: ${meta.depth ?? "standard"}`);
  lines.push(
    `  risk tier: ${input.riskTier.tier} (${input.riskTier.approvers} human approver(s) suggested)` + (input.riskTier.reasons.length > 0 ? ` \u2014 ${input.riskTier.reasons.join("; ")}` : "")
  );
  if (input.intent) {
    const items = input.intent.workItems;
    const parts = [
      {
        absent: void 0,
        empty: "empty description",
        template: "unfilled description template",
        text: "description"
      }[descriptionState(input.intent.description)],
      items ? `${items.length} work item(s)` : void 0,
      input.intent.workItemsError ? "work items unavailable" : void 0,
      input.intent.commits ? `${input.intent.commits.length} commit message(s)` : void 0,
      input.intent.requirements ? `requirements from ${input.intent.requirements.source}` : void 0
    ].filter(Boolean);
    lines.push(`  intent: ${parts.join(", ") || "title only"} (intent.md)`);
    if (claimsCheckRequired(meta)) {
      lines.push(
        '  claims: check each concrete claim of the description against the code before finalize ({"claims": [...]} or {"noClaims": "reason"})'
      );
    }
  }
  if (input.guidance.length > 0) {
    lines.push(`  guidance: ${input.guidance.map((ref) => ref.path).join(", ")} (guidance.md, base revision)`);
  }
  if (input.configChanges.length > 0) {
    lines.push(
      `  WARNING: this change edits review configuration (${input.configChanges.join(", ")}); rules and guidance come from the base revision and binary status from file content, so the edit cannot exempt this change from review. Review the edit itself as a finding candidate.`
    );
  }
  if (input.priorFindings.length > 0) {
    const open2 = input.priorFindings.filter((p) => isOpenThreadStatus(p.status));
    const gone = open2.filter((p) => p.evidenceStillPresent === false).length;
    const replied = open2.filter((p) => p.replies.length > 0).length;
    lines.push(
      `  prior prr findings: ${input.priorFindings.length} posted, ${open2.length} open \xB7 ${gone} with evidence gone (fix candidates) \xB7 ${replied} with replies (prior-findings.json)`
    );
  }
  if (meta.scope === "ado-pr") {
    lines.push(`  policies: ${evidenceSummary(policies)}`);
    lines.push(
      `  PR statuses/builds: ${!builds ? "not applicable" : builds.available ? summarizeStatuses(builds.items) : `unavailable (${builds.error ?? "request failed"})`}`
    );
  }
  lines.push("");
  lines.push(`batches ${batches.length} (highest risk first):`);
  for (const batch of batches) {
    lines.push(
      `  b${String(batch.id).padStart(2, "0")} risk ${batch.risk} \xB7 ${batch.files.length} files \xB7 ~${batch.estTokens} tok${batch.needsPlan ? " \xB7 plan" : ""} \xB7 ${batch.label}`
    );
  }
  lines.push("");
  lines.push(`run dir: ${meta.runDir}`);
  const earlier = carried.kept + carried.dropped + carried.claimsCleared > 0;
  const changed = carried.inputChanges;
  if (earlier && (changed === "unknown" || changed.length > 0)) {
    const what = changed === "unknown" ? "the earlier pass did not record its review input" : `the review input changed since the earlier pass (${changed.join(", ")})`;
    lines.push(
      carried.keepUnchanged ? `WARNING: ${what}; --keep-unchanged kept verdicts whose own diff is unchanged. Check that the other changes do not affect those files.` : `${what}: earlier verdicts no longer apply, so review every file again (--keep-unchanged keeps verdicts whose own diff is unchanged)`
    );
  }
  if (carried.kept > 0) {
    lines.push(
      `carried over: ${carried.kept} verdict(s) from an earlier pass whose diff is unchanged (re-run with --reset to start clean)`
    );
  }
  if (carried.dropped > 0) {
    lines.push(
      `discarded: ${carried.dropped} earlier verdict(s); review those files again`
    );
  }
  if (carried.claimsCleared > 0) {
    lines.push(`discarded: ${carried.claimsCleared} checked claim record(s); check the description again`);
  }
  lines.push(`next: read ${meta.runDir}/payload/b01.md`);
  return lines.join("\n");
}
async function readPreviousMeta(runDir) {
  const path = join6(runDir, "run.json");
  if (!existsSync4(path)) return void 0;
  try {
    return JSON.parse(await readFile4(path, "utf8"));
  } catch {
    return {};
  }
}

// src/commands/note.ts
import { readFile as readFile5 } from "node:fs/promises";
import { createHash as createHash5 } from "node:crypto";

// src/core/protectedSubjects.ts
var PROTECTED_SUBJECTS = [
  {
    subject: "memory safety",
    pattern: /\b(buffer (overflow|overrun|length|size)|overflows?|underflows?|out[- ]of[- ](bounds|range)|off[- ]by[- ]one|use[- ]after[- ]free|double[- ]free|null(ptr)?( pointer)? dereference|dangling|memory leak|allocation size)\b/i
  },
  {
    subject: "concurrency",
    pattern: /\b(race condition|data race|races?|racy|deadlocks?|livelocks?|mutex(es)?|locks?|locking|atomic(ally|ity)?|concurren(t|cy)|thread[- ]safe(ty)?|synchroni[sz](e|ed|ation)|reentran(t|cy))\b/i
  },
  {
    subject: "declaration consistency",
    pattern: /\b(declaration (does not|doesn't) match|mismatched declaration|declaration mismatch|missing extern|linkage)\b/i
  },
  {
    subject: "behaviour or compatibility change",
    pattern: /\b(backwards?[- ]compat\w*|breaking change|(in)?compatib\w*|no longer|wire format|serialized format|public (api|contract)|default (value )?(changed|changes)|changed default|error path)\b/i
  },
  {
    subject: "unused parameter",
    pattern: /\b(unused (parameter|argument)|(parameter|argument) is (never used|ignored))\b/i
  }
];
function protectedSubject(finding) {
  const text = `${finding.category}
${finding.problem}`;
  return PROTECTED_SUBJECTS.find((entry) => entry.pattern.test(text))?.subject;
}

// src/core/findingVerification.ts
var VERIFICATION_METHODS = [
  "runtime",
  "test-run",
  "declaration"
];
var DEPENDENCY_CLAIM_PATTERNS = [
  /\b(does|do|did)\s+not\s+exist\b/i,
  /\b(is|are|was|were)\s+not\s+(a\s+)?(real|valid|public|available)\b/i,
  /\bno\s+such\s+(method|function|property|member|api|export)\b/i,
  /\b(is|are)\s+not\s+(a\s+)?(method|function|property|member|export)\b/i,
  /\bnot\s+(a\s+)?(method|function|property|member|export)\s+on\b/i,
  /\bundefined\s+(method|function|property|member|export)\b/i,
  /\balways\s+throws?\b/i,
  /\bnever\s+(exists|resolves|returns|fires|runs)\b/i,
  /\bis\s+(a\s+)?typo\s+for\b/i,
  /\bTypeError\b/,
  /\bis\s+not\s+a\s+function\b/i
];
function assertsDependencyApi(problem, fix) {
  const text = `${problem}
${fix}`;
  return DEPENDENCY_CLAIM_PATTERNS.some((pattern) => pattern.test(text));
}
function isValidFindingVerification(verification) {
  return Boolean(
    verification && VERIFICATION_METHODS.includes(verification.method) && verification.detail.trim()
  );
}

// src/commands/note.ts
var SEVERITIES2 = ["critical", "high", "medium", "low"];
var VERDICTS = ["clean", "findings", "cross-batch"];
var CHALLENGE_OUTCOMES = ["confirmed", "refuted", "uncertain"];
function fail(message) {
  throw new Error(message);
}
function fingerprint(path, evidence, problem) {
  const normalized = `${path}|${evidence.replace(/\s+/g, " ").trim()}|${problem.replace(/\s+/g, " ").trim().slice(0, 120)}`;
  return createHash5("sha1").update(normalized).digest("hex").slice(0, 12);
}
function validateVerification(raw, where) {
  if (raw === void 0) return void 0;
  const method = raw.method;
  if (!VERIFICATION_METHODS.includes(method)) {
    fail(`${where}: "verification.method" must be one of ${VERIFICATION_METHODS.join(", ")}.`);
  }
  const detail = (raw.detail ?? "").trim();
  if (!detail) {
    fail(
      `${where}: "verification.detail" is required \u2014 record the command you ran or the declaration you consulted.`
    );
  }
  return { method, detail };
}
function validateFinding(raw, index, knownPaths) {
  const where = `findings[${index}]`;
  const path = (raw.path ?? "").replace(/^\//, "");
  if (!path) fail(`${where}: "path" is required.`);
  if (!knownPaths.has(path)) {
    fail(
      `${where}: "${path}" is not a changed file in this pull request. Use a path exactly as it appears in files.json.`
    );
  }
  const severity = raw.severity;
  if (!SEVERITIES2.includes(severity)) {
    fail(`${where}: "severity" must be one of ${SEVERITIES2.join(", ")}.`);
  }
  for (const field of ["problem", "evidence", "fix"]) {
    if (!raw[field] || !String(raw[field]).trim()) {
      fail(`${where}: "${field}" is required and must be non-empty.`);
    }
  }
  if (raw.preExisting != null && typeof raw.preExisting !== "boolean") {
    fail(`${where}: "preExisting" must be true or false.`);
  }
  const verification = validateVerification(raw.verification, where);
  if (assertsDependencyApi(raw.problem, raw.fix) && verification === void 0) {
    fail(
      `${where}: this finding asserts something about a dependency's API surface, which verbatim evidence cannot prove. Verify it at runtime (e.g. \`node -e "console.log(typeof x.y)"\`) or by running the project's tests, then add "verification": { "method": "runtime" | "test-run" | "declaration", "detail": "..." }. If you cannot verify it here, move the item to Open Questions instead.`
    );
  }
  return {
    id: fingerprint(path, raw.evidence, raw.problem),
    path,
    line: typeof raw.line === "number" ? raw.line : void 0,
    endLine: typeof raw.endLine === "number" ? raw.endLine : void 0,
    severity,
    category: raw.category?.trim() || "bug",
    problem: raw.problem.trim(),
    evidence: raw.evidence,
    fix: raw.fix.trim(),
    fixedCode: raw.fixedCode,
    ...raw.preExisting === true ? { preExisting: true } : {},
    ...typeof raw.rationale === "string" && raw.rationale.trim() ? { rationale: raw.rationale.trim() } : {},
    status: "candidate",
    ...verification ? { verification } : {},
    batch: raw.batch,
    createdAt: (/* @__PURE__ */ new Date()).toISOString()
  };
}
async function noteBatch(args) {
  if (!args.allClean) {
    throw new Error("Batch recording currently requires --all-clean.");
  }
  const store = await RunStore.open(args.dir);
  const batches = await store.readBatches();
  const batch = batches.find((candidate) => candidate.id === args.batch);
  if (!batch) {
    throw new Error(
      `Batch ${args.batch} not found; available: ${batches.map((b) => b.id).join(", ") || "none"}.`
    );
  }
  for (const [path, verdict] of args.exceptions) {
    if (!batch.files.includes(path)) {
      throw new Error(`--except path "${path}" is not in batch ${args.batch}.`);
    }
    if (!VERDICTS.includes(verdict)) {
      throw new Error(`--except verdict must be one of ${VERDICTS.join(", ")}.`);
    }
  }
  const files = await store.readFiles();
  const hashOf = new Map(files.map((f) => [f.path, f.diffHash]));
  const latest = new Map(
    [...currentVerdicts(files, await store.readVerdicts())].map(([path, v]) => [path, v.verdict])
  );
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const additions = [];
  let unchanged = 0;
  for (const path of batch.files) {
    const requested = args.exceptions.get(path) ?? "clean";
    const current = latest.get(path);
    if (current !== void 0) {
      if (current !== requested) {
        throw new Error(
          `Refusing to change ${path} from "${current}" to "${requested}". Record the correction explicitly with \`prr note --file\`.`
        );
      }
      unchanged++;
      continue;
    }
    const diffHash = hashOf.get(path);
    additions.push({
      path,
      batch: batch.id,
      verdict: requested,
      ...diffHash ? { diffHash } : {},
      at: now
    });
  }
  await store.appendVerdicts(additions);
  const meta = await store.meta();
  return [
    `${meta.scope === "ado-pr" ? `PR ${meta.prId}` : meta.scope} \xB7 ${meta.sourceSHA.slice(0, 10)}`,
    `batch ${batch.id}: recorded ${additions.length} verdict(s), ${unchanged} already identical`,
    `  clean ${additions.filter((v) => v.verdict === "clean").length}, findings ${additions.filter((v) => v.verdict === "findings").length}, cross-batch ${additions.filter((v) => v.verdict === "cross-batch").length}`
  ].join("\n");
}
async function note(args) {
  const store = await RunStore.open(args.dir);
  const raw = await readFile5(args.file, "utf8");
  let input;
  try {
    input = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${args.file} is not valid JSON: ${err.message}`);
  }
  const files = await store.readFiles();
  const knownPaths = new Set(files.map((f) => f.path));
  const reviewable = new Set(files.filter((f) => f.decision === "review").map((f) => f.path));
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const verdicts = [];
  for (const [index, entry] of (input.verdicts ?? []).entries()) {
    const path = (entry.path ?? "").replace(/^\//, "");
    if (!reviewable.has(path)) {
      fail(
        `verdicts[${index}]: "${path}" is not a file this run reviews. Reviewable paths are listed in files.json with decision "review".`
      );
    }
    if (!VERDICTS.includes(entry.verdict)) {
      fail(`verdicts[${index}]: "verdict" must be one of ${VERDICTS.join(", ")}.`);
    }
    const diffHash = files.find((f) => f.path === path)?.diffHash;
    verdicts.push({
      path,
      batch: input.batch ?? 0,
      verdict: entry.verdict,
      note: entry.note,
      ...diffHash ? { diffHash } : {},
      at: now
    });
  }
  const incoming = (input.findings ?? []).map(
    (f, i) => validateFinding({ ...f, batch: f.batch ?? input.batch }, i, knownPaths)
  );
  const existing = await store.readFindings();
  const seen = new Set(existing.map((f) => f.id));
  const fresh = incoming.filter((f) => !seen.has(f.id));
  await store.appendVerdicts(verdicts);
  await store.appendFindings(fresh);
  const corrected = await applyCorrections(store, input);
  const challenged = await applyChallenges(store, input, await store.readFindings());
  const claims = await applyClaims(store, input, await store.readFindings());
  const retractIds = input.retract ?? [];
  let retracted = 0;
  if (retractIds.length > 0) {
    const all = await store.readFindings();
    const byId = new Map(all.map((f) => [f.id, f]));
    for (const id of retractIds) {
      if (!byId.has(id)) {
        fail(`retract: "${id}" is not a recorded finding id.`);
      }
    }
    const updated = all.map(
      (f) => retractIds.includes(f.id) ? { ...f, status: "retracted" } : f
    );
    await store.replaceFindings(updated);
    retracted = retractIds.length;
  }
  const duplicates = incoming.length - fresh.length;
  const bySeverity2 = /* @__PURE__ */ new Map();
  for (const f of fresh) bySeverity2.set(f.severity, (bySeverity2.get(f.severity) ?? 0) + 1);
  const lines = [
    `recorded ${verdicts.length} verdict(s), ${fresh.length} finding(s)` + (duplicates > 0 ? ` (${duplicates} already recorded, ignored)` : "") + (retracted > 0 ? `, ${retracted} finding(s) retracted` : "") + (corrected.duplicates > 0 ? `, ${corrected.duplicates} marked duplicate` : "") + (corrected.reclassified > 0 ? `, ${corrected.reclassified} reclassified` : "") + (challenged.total > 0 ? `, ${challenged.total} challenge(s): ${challenged.confirmed} confirmed, ${challenged.refuted} refuted (retracted), ${challenged.uncertain} uncertain` + (challenged.held > 0 ? ` (${challenged.held} refutation(s) of a protected subject held as uncertain)` : "") : "") + (claims.recorded > 0 ? `, ${claims.recorded} description claim(s)` : "") + (claims.none ? ", no checkable description claims" : "")
  ];
  if (fresh.length > 0) {
    lines.push(`  severities: ${[...bySeverity2].map(([s, n]) => `${s} x${n}`).join(", ")}`);
  }
  const done = currentVerdicts(files, await store.readVerdicts());
  const covered = [...reviewable].filter((path) => done.has(path)).length;
  lines.push(`coverage: ${covered}/${reviewable.size} reviewable files have a verdict`);
  return lines.join("\n");
}
async function verifyChallengeEvidence(store, finding, entry, where) {
  const text = typeof entry.evidence === "string" ? entry.evidence : "";
  if (!text.trim()) {
    fail(
      `${where}: a refutation must quote the code that contradicts the claim in "evidence" (with "path" when it is not in ${finding.path}). If no line contradicts it, answer "uncertain".`
    );
  }
  if (normalizeQuote(text) === normalizeQuote(finding.evidence)) {
    fail(
      `${where}: "evidence" repeats the finding's own quote. Quote the code that contradicts the claim: the guard, caller, type or comment you relied on.`
    );
  }
  const path = (typeof entry.path === "string" && entry.path.trim() ? entry.path : finding.path).trim().replace(/^\//, "");
  const meta = await store.meta();
  const content = path === "intent.md" ? await readFile5(store.path("intent.md"), "utf8").catch(() => "") : await showFile(meta.repoRoot, meta.sourceSHA, path);
  if (!content || locate(content, text) === void 0) {
    fail(
      `${where}: the quoted evidence is not in ${path} at ${meta.sourceSHA.slice(0, 10)}. Quote the contradicting code exactly, or answer "uncertain".`
    );
  }
  return { path, text };
}
async function applyChallenges(store, input, all) {
  const entries = input.challenges ?? [];
  const tally = { total: 0, confirmed: 0, refuted: 0, uncertain: 0, held: 0 };
  if (entries.length === 0) return tally;
  const byId = new Map(all.map((f) => [f.id, f]));
  const now = (/* @__PURE__ */ new Date()).toISOString();
  for (const [index, entry] of entries.entries()) {
    const where = `challenges[${index}]`;
    const finding = byId.get(entry?.id);
    if (!finding) fail(`${where}: "${entry?.id}" is not a recorded finding id.`);
    if (!CHALLENGE_OUTCOMES.includes(entry.outcome)) {
      fail(`${where}: "outcome" must be one of ${CHALLENGE_OUTCOMES.join(", ")}.`);
    }
    const detail = (entry.detail ?? "").trim();
    if (!detail) fail(`${where}: "detail" is required \u2014 say what was checked.`);
    if (finding.status === "retracted" || finding.status === "duplicate") {
      fail(`${where}: finding ${finding.id} is ${finding.status}, which is terminal.`);
    }
    const evidence = entry.outcome === "refuted" || typeof entry.evidence === "string" && entry.evidence.trim() ? await verifyChallengeEvidence(store, finding, entry, where) : void 0;
    const challenge = {
      outcome: entry.outcome,
      detail,
      by: entry.by?.trim() || "unspecified",
      at: now,
      ...evidence ? { evidence } : {}
    };
    if (entry.outcome === "refuted") {
      const subject = protectedSubject(finding);
      if (subject) {
        byId.set(finding.id, {
          ...finding,
          challenge: { ...challenge, outcome: "uncertain", heldFrom: "refuted", protectedSubject: subject }
        });
        tally.total++;
        tally.uncertain++;
        tally.held++;
        continue;
      }
      byId.set(finding.id, { ...finding, challenge, status: "retracted", retractReason: detail });
    } else {
      byId.set(finding.id, { ...finding, challenge });
    }
    tally.total++;
    tally[entry.outcome]++;
  }
  await store.replaceFindings(all.map((f) => byId.get(f.id)));
  return tally;
}
async function applyCorrections(store, input) {
  const duplicates = input.duplicates ?? [];
  const reclassify = input.reclassify ?? [];
  if (duplicates.length === 0 && reclassify.length === 0) return { duplicates: 0, reclassified: 0 };
  const all = await store.readFindings();
  const byId = new Map(all.map((f) => [f.id, f]));
  const editable = (id, where) => {
    const finding = byId.get(id);
    if (!finding) fail(`${where}: "${id}" is not a recorded finding id.`);
    if (finding.status === "retracted" || finding.status === "duplicate") {
      fail(`${where}: finding ${id} is ${finding.status}, which is terminal.`);
    }
    return finding;
  };
  for (const [index, entry] of duplicates.entries()) {
    const where = `duplicates[${index}]`;
    const finding = editable(entry?.id, where);
    if (entry.of !== void 0) {
      if (entry.thread !== void 0) fail(`${where}: give "thread" or "of", not both.`);
      if (typeof entry.of !== "string" || entry.of === finding.id) {
        fail(`${where}: "of" must be the id of another finding of this run that is kept.`);
      }
      editable(entry.of, `${where}.of`);
      if (duplicates.some((other) => other?.id === entry.of)) {
        fail(`${where}: finding ${entry.of} is itself marked duplicate in this file; keep one of the two.`);
      }
      byId.set(finding.id, { ...finding, status: "duplicate", dupOfFinding: entry.of });
      continue;
    }
    if (!Number.isInteger(entry.thread) || (entry.thread ?? 0) <= 0) {
      fail(
        `${where}: "thread" must be the id of the existing thread that covers it, or "of" the id of the finding of this run that is kept.`
      );
    }
    byId.set(finding.id, { ...finding, status: "duplicate", dupOfThread: entry.thread });
  }
  for (const [index, entry] of reclassify.entries()) {
    const where = `reclassify[${index}]`;
    const finding = editable(entry?.id, where);
    if (!SEVERITIES2.includes(entry.severity)) {
      fail(`${where}: "severity" must be one of ${SEVERITIES2.join(", ")}.`);
    }
    byId.set(finding.id, { ...byId.get(finding.id), severity: entry.severity });
  }
  await store.replaceFindings(all.map((f) => byId.get(f.id)));
  return { duplicates: duplicates.length, reclassified: reclassify.length };
}
async function applyClaims(store, input, findings) {
  const entries = input.claims ?? [];
  if (input.noClaims !== void 0 && (typeof input.noClaims !== "string" || !input.noClaims.trim())) {
    fail('"noClaims" must say why the description makes no concrete, checkable claim.');
  }
  const noneReason = typeof input.noClaims === "string" ? input.noClaims.trim() : void 0;
  if (entries.length === 0 && noneReason === void 0) return { recorded: 0, none: false };
  const intent = await readFile5(store.path("intent.md"), "utf8").catch(() => "");
  if (!intent) fail("claims: this run has no intent.md, so there is no description to check.");
  const meta = await store.meta();
  const byFinding = new Map(findings.map((f) => [f.id, f]));
  const ledger = await store.readClaims();
  const byId = new Map(ledger.claims.map((claim) => [claim.id, claim]));
  const now = (/* @__PURE__ */ new Date()).toISOString();
  for (const [index, entry] of entries.entries()) {
    const where = `claims[${index}]`;
    const quote = typeof entry?.quote === "string" ? entry.quote.trim() : "";
    if (!quote) fail(`${where}: "quote" is required \u2014 the claim as the author wrote it.`);
    if (locate(intent, quote) === void 0) {
      fail(`${where}: "quote" is not in intent.md. Copy the claim exactly as the author wrote it.`);
    }
    const status2 = entry.status;
    if (!CLAIM_STATUSES.includes(status2)) {
      fail(`${where}: "status" must be one of ${CLAIM_STATUSES.join(", ")}.`);
    }
    const detail = typeof entry.detail === "string" ? entry.detail.trim() : "";
    if (!detail) fail(`${where}: "detail" is required \u2014 say what was checked.`);
    let evidence;
    const text = typeof entry.evidence === "string" ? entry.evidence : "";
    if (text.trim()) {
      const path = (typeof entry.path === "string" ? entry.path : "").trim().replace(/^\//, "");
      if (!path) fail(`${where}: "path" is required with "evidence" \u2014 the file the code is in.`);
      const content = await showFile(meta.repoRoot, meta.sourceSHA, path);
      if (!content || locate(content, text) === void 0) {
        fail(
          `${where}: the quoted evidence is not in ${path} at ${meta.sourceSHA.slice(0, 10)}. Quote the code exactly.`
        );
      }
      evidence = { path, text };
    } else if (status2 === "holds") {
      fail(
        `${where}: a claim that holds must quote the code that keeps it in "evidence", with "path". If it cannot be checked from the code, record it as "unverifiable".`
      );
    }
    const findingId = typeof entry.finding === "string" ? entry.finding.trim() : "";
    const question = typeof entry.question === "string" ? entry.question.trim() : "";
    if (findingId) {
      const finding = byFinding.get(findingId);
      if (!finding) fail(`${where}: "${findingId}" is not a recorded finding id.`);
      if (finding.status === "retracted") {
        fail(`${where}: finding ${findingId} is retracted and cannot support a claim.`);
      }
    }
    if ((status2 === "partial" || status2 === "contradicted") && !findingId && !question) {
      fail(
        `${where}: a ${status2} claim must lead to a recorded "finding" (its id) or an open "question"; the author has to learn where the change falls short of the description.`
      );
    }
    const claim = {
      id: claimId(quote),
      quote,
      status: status2,
      detail,
      ...evidence ? { evidence } : {},
      ...findingId ? { finding: findingId } : {},
      ...question ? { question } : {},
      by: entry.by?.trim() || "unspecified",
      at: now
    };
    byId.set(claim.id, claim);
  }
  await store.writeClaims({
    claims: [...byId.values()],
    ...noneReason !== void 0 ? { none: { reason: noneReason, at: now } } : ledger.none ? { none: ledger.none } : {}
  });
  return { recorded: entries.length, none: noneReason !== void 0 };
}

// src/core/sarif.ts
var SARIF_LEVEL = {
  critical: "error",
  high: "error",
  medium: "warning",
  low: "note"
};
var SEVERITY_SCORE = {
  critical: "9.5",
  high: "8.0",
  medium: "5.0",
  low: "2.0"
};
function renderSarif(findings, meta) {
  const publishable = findings.filter((f) => f.status === "verified" && f.line !== void 0);
  const ruleIds = [...new Set(publishable.map((f) => f.category))].sort();
  const rules = ruleIds.map((id) => ({
    id,
    name: id,
    shortDescription: { text: `${id} finding reported by pr-review` },
    defaultConfiguration: { level: "warning" }
  }));
  const results = publishable.map((finding) => ({
    ruleId: finding.category,
    // A defect the change did not introduce is context, not a gate on this change.
    level: finding.preExisting ? "note" : SARIF_LEVEL[finding.severity],
    message: { text: `${finding.problem}

Fix: ${finding.fix}` },
    properties: {
      severity: finding.severity,
      "security-severity": SEVERITY_SCORE[finding.severity],
      fingerprint: finding.id,
      ...finding.verification ? { verification: finding.verification } : {},
      ...finding.preExisting ? { preExisting: true } : {},
      ...finding.challenge ? { challenge: finding.challenge.outcome } : {}
    },
    partialFingerprints: { prReviewFindingId: finding.id },
    locations: [
      {
        physicalLocation: {
          artifactLocation: { uri: finding.path },
          region: {
            startLine: finding.line,
            endLine: finding.endLine ?? finding.line,
            snippet: { text: finding.evidence }
          }
        }
      }
    ]
  }));
  const sarif = {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "pr-review",
            version: meta.toolVersion,
            informationUri: "https://github.com/",
            rules
          }
        },
        versionControlProvenance: [
          {
            repositoryUri: meta.webUrl ?? meta.repoRoot,
            revisionId: meta.sourceSHA,
            branch: meta.sourceBranch
          }
        ],
        results
      }
    ]
  };
  return JSON.stringify(sarif, null, 2);
}
function renderJson(findings, meta) {
  return JSON.stringify(
    {
      scope: meta.scope,
      repo: meta.repo,
      prId: meta.prId,
      sourceSHA: meta.sourceSHA,
      baseSHA: meta.baseSHA,
      findings
    },
    null,
    2
  );
}

// src/commands/finalize.ts
var SEVERITY_LABEL = {
  critical: "\u{1F534} **Critical**",
  high: "\u{1F7E0} **High**",
  medium: "\u{1F7E1} **Medium**",
  low: "\u{1F535} **Low**"
};
var SEVERITY_NAME = {
  critical: "Critical",
  high: "High",
  medium: "Medium",
  low: "Low"
};
var SEVERITY_ORDER = ["critical", "high", "medium", "low"];
var PRE_EXISTING_LABEL = "\u{1F7E3} **Pre-existing**";
function challengeRequired(depth, finding) {
  if (finding.preExisting) return false;
  if (depth === "quick") return false;
  if (depth === "deep") return true;
  return finding.severity !== "low";
}
function applySuppression(findings, files, meta) {
  const minByPath = new Map(files.map((f) => [f.path, f.minSeverity]));
  const depth = meta.depth ?? "standard";
  const out = findings.map((finding) => {
    if (finding.status !== "verified") return finding;
    const min = minByPath.get(finding.path);
    if (min && SEVERITY_ORDER.indexOf(finding.severity) > SEVERITY_ORDER.indexOf(min)) {
      return { ...finding, status: "suppressed", suppressedReason: `below the ${min} threshold for this path` };
    }
    if (depth === "quick" && finding.severity === "low") {
      return { ...finding, status: "suppressed", suppressedReason: "quick reviews report Medium and above" };
    }
    return finding;
  });
  const cap2 = meta.limits?.maxLowFindings;
  if (cap2 !== void 0) {
    const lows = out.map((finding, index) => ({ finding, index })).filter(({ finding }) => finding.status === "verified" && finding.severity === "low" && !finding.preExisting).sort(
      (a, b) => (a.finding.batch ?? 0) - (b.finding.batch ?? 0) || a.finding.createdAt.localeCompare(b.finding.createdAt)
    );
    for (const { finding, index } of lows.slice(cap2)) {
      out[index] = { ...finding, status: "suppressed", suppressedReason: `over the cap of ${cap2} Low findings` };
    }
  }
  return out;
}
function shingles(text) {
  const words = text.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length > 2);
  const out = /* @__PURE__ */ new Set();
  for (let i = 0; i + 1 < words.length; i++) out.add(`${words[i]} ${words[i + 1]}`);
  return out;
}
function similarity(a, b) {
  const sa = shingles(a);
  const sb = shingles(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let shared = 0;
  for (const s of sa) if (sb.has(s)) shared++;
  return shared / Math.min(sa.size, sb.size);
}
function findDuplicateCandidates(finding, threads) {
  const text = `${finding.problem} ${finding.fix}`;
  const out = [];
  for (const thread of threads) {
    if (thread.isDeleted || thread.isBot || thread.path !== finding.path) continue;
    const body = thread.comments.map((c) => c.body).join(" ");
    let score = similarity(text, body);
    if (finding.line && thread.line && Math.abs(finding.line - thread.line) <= 10) score += 0.25;
    if (score >= 0.3) out.push({ thread, score: Math.round(score * 100) / 100 });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, 3);
}
function findOverlappingFindings(findings) {
  const located = findings.filter((f) => typeof f.line === "number");
  const pairs = [];
  for (let i = 0; i < located.length; i++) {
    for (let j = i + 1; j < located.length; j++) {
      const a = located[i];
      const b = located[j];
      if (a.path !== b.path) continue;
      const aEnd = a.endLine ?? a.line;
      const bEnd = b.endLine ?? b.line;
      const overlap = a.line <= bEnd && b.line <= aEnd;
      const near = Math.abs(a.line - b.line) <= 3;
      if (overlap || near && similarity(`${a.problem} ${a.fix}`, `${b.problem} ${b.fix}`) >= 0.3) {
        pairs.push([a, b]);
      }
    }
  }
  return pairs;
}
async function finalize(args) {
  const store = await RunStore.open(args.dir);
  const meta = await store.meta();
  const files = await store.readFiles();
  const threads = await store.readThreads();
  const findings = await store.readFindings();
  const verdicts = await store.readVerdicts();
  const validations = await store.readValidations();
  const reviewable = files.filter((f) => f.decision === "review");
  const reviewablePaths = reviewable.map((f) => f.path);
  const verified = [];
  const notes = [];
  for (const finding of findings) {
    if (finding.status === "duplicate" || finding.status === "retracted") {
      verified.push(finding);
      continue;
    }
    const updated = { ...finding };
    delete updated.suppressedReason;
    if (assertsDependencyApi(finding.problem, finding.fix) && !isValidFindingVerification(finding.verification)) {
      updated.status = "unverified";
      notes.push(
        `  ${finding.id} (${finding.path}): dependency API claim lacks runtime, test-run, or declaration verification; move it to Open Questions or add verification`
      );
      verified.push(updated);
      continue;
    }
    const result2 = await resolveEvidence(
      meta.repoRoot,
      meta.sourceSHA,
      finding.path,
      finding.evidence,
      reviewablePaths
    );
    switch (result2.outcome) {
      case "resolved":
        updated.status = "verified";
        updated.line = result2.location.startLine;
        updated.endLine = result2.location.endLine;
        break;
      case "relocated":
        updated.status = "verified";
        updated.path = result2.relocatedTo;
        updated.line = result2.location.startLine;
        updated.endLine = result2.location.endLine;
        notes.push(
          `  ${finding.id}: evidence lives in ${result2.relocatedTo}, finding re-filed there`
        );
        break;
      case "ambiguous":
        updated.status = "unlocated";
        notes.push(
          `  ${finding.id} (${finding.path}): evidence matches several places in the file; quote a longer unique span`
        );
        break;
      case "ambiguous-elsewhere":
        updated.status = "unlocated";
        notes.push(
          `  ${finding.id} (${finding.path}): evidence is absent here but present in ${result2.candidates.length} other changed files (${result2.candidates.slice(0, 2).join(", ")}); name the right file or quote a longer span`
        );
        break;
      default:
        updated.status = "unverified";
        notes.push(
          `  ${finding.id} (${finding.path}): evidence not found at ${meta.sourceSHA.slice(0, 10)}; move to Open Questions or quote the code exactly`
        );
    }
    if (updated.status === "verified" && updated.challenge?.outcome === "uncertain") {
      updated.status = "unconfirmed";
      notes.push(
        updated.challenge.heldFrom === "refuted" ? `  ${finding.id} (${finding.path}): a refutation of a protected subject (${updated.challenge.protectedSubject}) was held as uncertain; report it under Open Questions with both arguments` : `  ${finding.id} (${finding.path}): the independent challenge was uncertain; report it under Open Questions, not Findings`
      );
    }
    verified.push(updated);
  }
  const depth = meta.depth ?? "standard";
  const settled = applySuppression(verified, files, meta);
  verified.splice(0, verified.length, ...settled);
  await store.replaceFindings(verified);
  const lastVerdict = /* @__PURE__ */ new Map();
  for (const [path, v] of currentVerdicts(files, verdicts)) lastVerdict.set(path, v.verdict);
  const reviewableSet = new Set(reviewablePaths);
  const covered = reviewablePaths.filter((path) => lastVerdict.has(path)).length;
  const missing = reviewablePaths.filter((p) => !lastVerdict.has(p));
  const crossBatch = [...lastVerdict].filter(([path, verdict]) => reviewableSet.has(path) && verdict === "cross-batch").map(([path]) => path);
  const publishable = verified.filter((f) => f.status === "verified");
  const blocked = verified.filter(
    (f) => f.status === "candidate" || f.status === "unverified" || f.status === "unlocated"
  );
  const unconfirmed = verified.filter((f) => f.status === "unconfirmed");
  const suppressed = verified.filter((f) => f.status === "suppressed");
  const unchallenged = publishable.filter(
    (f) => challengeRequired(depth, f) && f.challenge === void 0
  );
  const ledger = await store.readClaims();
  const findingStatus = new Map(verified.map((f) => [f.id, f.status]));
  const unsupportedClaims = ledger.claims.filter(
    (claim) => claim.finding !== void 0 && (findingStatus.get(claim.finding) ?? "retracted") === "retracted"
  );
  const claimsMissing = claimsCheckRequired(meta) && ledger.claims.length === 0 && ledger.none === void 0;
  if (args.render) {
    if (args.format === "sarif") return { output: renderSarif(verified, meta), ok: true };
    if (args.format === "json") return { output: renderJson(verified, meta), ok: true };
    return { output: renderFindings(verified, threads, ledger), ok: true };
  }
  const lines = [];
  lines.push(
    meta.scope === "ado-pr" ? `PR ${meta.prId} \xB7 iteration ${meta.iterationId} \xB7 ${meta.sourceSHA.slice(0, 10)}` : `${meta.scope} \xB7 ${meta.title} \xB7 ${meta.sourceSHA.slice(0, 10)}`
  );
  const preExisting = publishable.filter((f) => f.preExisting).length;
  const retracted = verified.filter((f) => f.status === "retracted");
  const refuted = retracted.filter((f) => f.challenge?.outcome === "refuted").length;
  lines.push(
    `findings: ${publishable.length} verified` + (preExisting > 0 ? ` (${preExisting} pre-existing)` : "") + `, ${blocked.length} not publishable, ${unconfirmed.length} unconfirmed, ${suppressed.length} suppressed, ${verified.filter((f) => f.status === "duplicate").length} marked duplicate, ${retracted.length} retracted` + (refuted > 0 ? ` (${refuted} refuted by challenge; state the count in the Summary)` : "")
  );
  if (suppressed.length > 0) {
    const reasons = /* @__PURE__ */ new Map();
    for (const f of suppressed) {
      const reason = f.suppressedReason ?? "suppressed";
      reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    }
    lines.push(
      `suppressed: ${[...reasons].map(([reason, n]) => `${n} ${reason}`).join("; ")} (count them in the Summary; do not report them as findings)`
    );
  }
  lines.push(`coverage: ${covered}/${reviewablePaths.length} reviewable files`);
  if (ledger.claims.length > 0) {
    const counts = claimCounts(ledger);
    lines.push(
      `claims: ${ledger.claims.length} checked \xB7 ${counts.holds} holds \xB7 ${counts.partial} partial \xB7 ${counts.contradicted} contradicted \xB7 ${counts.unverifiable} unverifiable` + (counts.unverifiable > 0 ? " (report the unverifiable ones as validation gaps)" : "")
    );
  } else if (ledger.none) {
    lines.push(`claims: none checkable (${ledger.none.reason})`);
  }
  if (validations.length > 0) {
    const passed = validations.filter((record) => record.exitCode === 0).length;
    const failed = validations.length - passed;
    lines.push(`validations: ${validations.length} recorded \xB7 ${passed} passed \xB7 ${failed} failed`);
    for (const record of validations.filter((item) => item.exitCode !== 0).slice(0, 5)) {
      lines.push(`  exit ${record.exitCode}: ${record.command.join(" ")}`);
    }
    const elsewhere = validations.filter((record) => record.checkout && !record.checkout.matchesSource);
    if (elsewhere.length > 0) {
      lines.push(
        `  ${elsewhere.length} ran on other code than the reviewed revision; they are not evidence about the change (re-run with prr exec --record --at source):`
      );
      for (const record of elsewhere.slice(0, 5)) lines.push(`    ${record.command.join(" ")}`);
    }
  }
  if (notes.length > 0) {
    lines.push("verification notes:");
    lines.push(...notes.slice(0, 15));
  }
  const dupHints = [];
  for (const finding of publishable) {
    for (const candidate of findDuplicateCandidates(finding, threads)) {
      dupHints.push(
        `  ${finding.id} (${finding.path}:${finding.line}) ~ thread ${candidate.thread.id} [${candidate.thread.status}] score ${candidate.score}`
      );
    }
  }
  if (dupHints.length > 0) {
    lines.push("possible duplicates of existing threads (decide, then re-note as duplicate):");
    lines.push(...dupHints.slice(0, 10));
  }
  const overlaps = findOverlappingFindings([...publishable, ...unconfirmed]);
  if (overlaps.length > 0) {
    lines.push(
      'possible duplicates within this run (same root cause? keep one and record {"duplicates": [{"id": "<dropped>", "of": "<kept>"}]}):'
    );
    lines.push(
      ...overlaps.slice(0, 10).map(([a, b]) => `  ${a.id} (${a.path}:${a.line}) ~ ${b.id} (${b.path}:${b.line})`)
    );
  }
  let ok = true;
  let changedSinceSnapshot;
  if (meta.scope === "working-tree" && meta.snapshot) {
    const drift = await snapshotDrift(meta.repoRoot, meta.baseSHA, meta.snapshot, files);
    changedSinceSnapshot = [...drift.changed, ...drift.added, ...drift.removed].sort();
    if (changedSinceSnapshot.length > 0) {
      lines.push(
        `NOTE: ${changedSinceSnapshot.length} file(s) changed after the snapshot of ${meta.snapshot.capturedAt}; this review describes the snapshot. Say so in the Summary, or re-run \`prr prepare --working-tree\` to review the current files:`
      );
      lines.push(...changedSinceSnapshot.slice(0, 20).map((p) => `  ${p}`));
      if (changedSinceSnapshot.length > 20) lines.push(`  ... and ${changedSinceSnapshot.length - 20} more`);
    }
  } else if (meta.scope === "working-tree") {
    const drift = await worktreeDrift(meta.repoRoot, meta.baseSHA, files);
    const moved = [
      ...drift.changed.map((p) => `  changed since prepare: ${p}`),
      ...drift.added.map((p) => `  new change since prepare: ${p}`),
      ...drift.removed.map((p) => `  change undone since prepare: ${p}`)
    ];
    if (moved.length > 0) {
      ok = false;
      lines.push(
        `BLOCKED: the working tree changed after prepare; re-run \`prr prepare --working-tree\` and review the changed files again:`
      );
      lines.push(...moved.slice(0, 20));
      if (moved.length > 20) lines.push(`  ... and ${moved.length - 20} more`);
    }
  }
  if (missing.length > 0) {
    ok = false;
    lines.push(`BLOCKED: ${missing.length} reviewable file(s) have no verdict:`);
    lines.push(...missing.slice(0, 20).map((p) => `  ${p}`));
    if (missing.length > 20) lines.push(`  ... and ${missing.length - 20} more`);
  }
  if (crossBatch.length > 0) {
    ok = false;
    lines.push(`BLOCKED: ${crossBatch.length} file(s) still marked cross-batch:`);
    lines.push(...crossBatch.slice(0, 10).map((p) => `  ${p}`));
  }
  if (unchallenged.length > 0) {
    ok = false;
    lines.push(
      `BLOCKED: ${unchallenged.length} finding(s) need an independent challenge at depth ${depth} (record {"challenges": [{"id", "outcome", "detail", "by"}]} with prr note --file):`
    );
    lines.push(
      ...unchallenged.slice(0, 10).map((f) => `  ${f.id} ${f.severity} ${f.path}:${f.line ?? "?"}`)
    );
  }
  if (claimsMissing) {
    ok = false;
    lines.push(
      'BLOCKED: the description makes claims about the change that were not checked. Check each concrete claim against the code and record {"claims": [{"quote", "status", "detail", "evidence", "path", "finding" | "question"}]}, or {"noClaims": "reason"}, with prr note --file.'
    );
  }
  if (unsupportedClaims.length > 0) {
    ok = false;
    lines.push(
      `BLOCKED: ${unsupportedClaims.length} description claim(s) rest on a finding that was retracted or never recorded; check them again and re-record them:`
    );
    lines.push(
      ...unsupportedClaims.slice(0, 10).map((claim) => `  ${claim.status} (finding ${claim.finding}): ${claim.quote.slice(0, 100)}`)
    );
  }
  const result = {
    ...buildResult(
      meta,
      verified,
      ok,
      covered,
      reviewablePaths.length,
      ledger,
      files.length - reviewablePaths.length
    ),
    ...changedSinceSnapshot && changedSinceSnapshot.length > 0 ? { changedSinceSnapshot } : {}
  };
  await store.writeResult(result);
  lines.push(
    `result: ${result.suggestedVerdict} \xB7 blocking ${result.blocking}` + (meta.riskTier ? ` \xB7 risk tier ${meta.riskTier.tier}` : "") + " (result.json)"
  );
  lines.push(
    ok ? "OK: coverage complete. Render the report, then ask before posting." : "Resolve the blockers above before producing a verdict."
  );
  return { output: lines.join("\n"), ok };
}
function buildResult(meta, findings, ok, covered, total, claims, notReviewed) {
  const verified = findings.filter((f) => f.status === "verified");
  const current = verified.filter((f) => !f.preExisting);
  const count = (severity) => current.filter((f) => f.severity === severity).length;
  const blocking = current.filter((f) => f.severity !== "low").length;
  const unconfirmed = findings.filter((f) => f.status === "unconfirmed");
  const doubtfulBlocking = unconfirmed.filter((f) => !f.preExisting && f.severity !== "low").length;
  return {
    tool: "prr",
    version: TOOL_VERSION,
    scope: meta.scope,
    ...meta.prId !== void 0 ? { prId: meta.prId } : {},
    ...meta.iterationId !== void 0 ? { iterationId: meta.iterationId } : {},
    sourceSHA: meta.sourceSHA,
    depth: meta.depth ?? "standard",
    ok,
    coverage: { covered, total },
    ...notReviewed !== void 0 ? { notReviewed } : {},
    counts: {
      critical: count("critical"),
      high: count("high"),
      medium: count("medium"),
      low: count("low"),
      preExisting: verified.length - current.length,
      suppressed: findings.filter((f) => f.status === "suppressed").length,
      unconfirmed: unconfirmed.length,
      notPublishable: findings.filter(
        (f) => f.status === "candidate" || f.status === "unverified" || f.status === "unlocated"
      ).length,
      duplicate: findings.filter((f) => f.status === "duplicate").length,
      retracted: findings.filter((f) => f.status === "retracted").length
    },
    blocking,
    suggestedVerdict: !ok ? "incomplete" : blocking > 0 ? "request-changes" : doubtfulBlocking > 0 ? "needs-clarification" : "approve",
    ...meta.riskTier ? { riskTier: meta.riskTier } : {},
    ...claims && claims.claims.length > 0 ? { claims: claimCounts(claims) } : {}
  };
}
function renderBlock(f) {
  const lines = [];
  const label = f.preExisting ? `${PRE_EXISTING_LABEL} (${SEVERITY_NAME[f.severity]})` : SEVERITY_LABEL[f.severity];
  lines.push(`${label} \u2014 \`${f.path}\` (line ${f.line ?? "?"})`);
  lines.push(`Problem: ${f.problem}`);
  lines.push("Evidence:");
  lines.push("```");
  lines.push(f.evidence.trimEnd());
  lines.push("```");
  lines.push(`Fix: ${f.fix}`);
  if (f.rationale) lines.push(`Why flagged: ${f.rationale}`);
  if (f.verification) {
    lines.push(`Verification (${f.verification.method}): ${f.verification.detail}`);
  }
  if (f.challenge) {
    lines.push(`Challenge (${f.challenge.outcome}): ${f.challenge.detail}`);
    if (f.challenge.evidence) {
      lines.push(`Challenge evidence (\`${f.challenge.evidence.path}\`):`);
      lines.push("```");
      lines.push(f.challenge.evidence.text.trimEnd());
      lines.push("```");
    }
  }
  if (f.fixedCode) {
    lines.push("Fixed code:");
    lines.push("```");
    lines.push(f.fixedCode.trimEnd());
    lines.push("```");
  }
  return lines.join("\n");
}
function firstLine2(text) {
  return text.trim().split("\n")[0].trim().slice(0, 160);
}
function bySeverity(a, b) {
  return SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) || a.path.localeCompare(b.path);
}
function renderFindings(findings, threads, claims) {
  const verified = findings.filter((f) => f.status === "verified");
  const current = verified.filter((f) => !f.preExisting).sort(bySeverity);
  const preExisting = verified.filter((f) => f.preExisting).sort(bySeverity);
  const unconfirmed = findings.filter((f) => f.status === "unconfirmed").sort(bySeverity);
  const refuted = findings.filter((f) => f.status === "retracted" && f.challenge?.outcome === "refuted").sort(bySeverity);
  const suppressed = findings.filter((f) => f.status === "suppressed").length;
  const sections = [];
  if (current.length === 0) {
    sections.push(
      "No verified findings introduced by this change. State this explicitly and describe any validation gaps."
    );
  } else {
    sections.push(current.map(renderBlock).join("\n\n"));
  }
  if (preExisting.length > 0) {
    sections.push(
      "#### Pre-existing issues (not introduced by this change; never block the verdict)\n\n" + preExisting.map(renderBlock).join("\n\n")
    );
  }
  if (unconfirmed.length > 0) {
    sections.push(
      "#### For Open Questions (independent challenge was uncertain)\n\n" + unconfirmed.map((f) => {
        const challenge = f.challenge;
        const held = challenge?.heldFrom === "refuted" ? ` \u2014 refutation held (protected subject: ${challenge.protectedSubject}): ` : " \u2014 challenge: ";
        const where = challenge?.evidence ? ` (evidence: \`${challenge.evidence.path}\`: \`${firstLine2(challenge.evidence.text)}\`)` : "";
        return `- \`${f.path}\` line ${f.line ?? "?"} (${f.severity}): ${f.problem}${held}${challenge?.detail ?? ""}${where}`;
      }).join("\n")
    );
  }
  if (refuted.length > 0) {
    sections.push(
      "#### Retracted by independent challenge (not reported; count them in the Summary)\n\n" + refuted.map((f) => {
        const evidence = f.challenge?.evidence;
        const where = evidence ? ` (evidence: \`${evidence.path}\`: \`${firstLine2(evidence.text)}\`)` : "";
        return `- \`${f.path}\` (${f.severity}): ${f.problem} \u2014 refuted: ${f.challenge?.detail ?? ""}${where}`;
      }).join("\n")
    );
  }
  if (claims) sections.push(...renderClaims(claims));
  const notes = [];
  if (suppressed > 0) {
    notes.push(`_${suppressed} verified finding(s) were suppressed by path thresholds or caps and are not listed._`);
  }
  const covered = threads.filter((t) => !t.isBot && !t.isDeleted && t.path).length;
  if (covered > 0) {
    notes.push(`_${covered} existing inline thread(s) were reconciled; duplicates are omitted above._`);
  }
  return `${sections.join("\n\n")}
${notes.length > 0 ? `
${notes.join("\n")}` : ""}`;
}

// src/commands/post.ts
import { readFile as readFile6, writeFile as writeFile3 } from "node:fs/promises";
import { existsSync as existsSync5 } from "node:fs";
import { createHash as createHash6 } from "node:crypto";
var SEVERITY_LABEL2 = {
  critical: "\u{1F534} **Critical**",
  high: "\u{1F7E0} **High**",
  medium: "\u{1F7E1} **Medium**",
  low: "\u{1F535} **Low**"
};
var SEVERITY_RANK = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3
};
function commentBody(finding) {
  const label = finding.preExisting ? `\u{1F7E3} **Pre-existing** (${SEVERITY_LABEL2[finding.severity]}) \u2014 not introduced by this pull request` : SEVERITY_LABEL2[finding.severity];
  const evidence = finding.evidence.trimEnd();
  const evidenceFence = fenceFor(evidence);
  const parts = [
    `${label} \u2014 ${finding.problem}`,
    "",
    "**Evidence**",
    evidenceFence,
    evidence,
    evidenceFence,
    `**Fix** ${finding.fix}`
  ];
  if (finding.fixedCode) {
    const code = finding.fixedCode.trimEnd();
    const fence = fenceFor(code);
    parts.push("", "**Suggested code**", fence, code, fence);
  }
  const why = [];
  if (finding.rationale) why.push(finding.rationale);
  if (finding.challenge?.outcome === "confirmed") {
    why.push(`Independently challenged and confirmed: ${finding.challenge.detail}`);
  }
  if (finding.verification) {
    why.push(`Verified by ${finding.verification.method}: ${finding.verification.detail}`);
  }
  if (why.length > 0) parts.push("", `**Why this was flagged** ${why.join(" ")}`);
  parts.push("", findingMarker(finding));
  return parts.join("\n");
}
function resultFooter(result) {
  const c = result.counts;
  return `_prr result: ${result.suggestedVerdict} \xB7 critical ${c.critical} \xB7 high ${c.high} \xB7 medium ${c.medium} \xB7 low ${c.low} \xB7 pre-existing ${c.preExisting} \xB7 suppressed ${c.suppressed} \xB7 coverage ${result.coverage.covered}/${result.coverage.total}` + (result.notReviewed !== void 0 ? ` \xB7 not reviewed ${result.notReviewed}` : "") + (result.iterationId !== void 0 ? ` \xB7 iteration ${result.iterationId}` : "") + ` \xB7 ${result.sourceSHA.slice(0, 10)}_`;
}
var SUMMARY_KEY = "__summary__";
async function postWithStatus(args) {
  const modes = [
    args.retract && args.retract.length > 0,
    args.updateSummary,
    args.resolve && args.resolve.length > 0
  ].filter(Boolean).length;
  if (modes > 1) {
    throw new Error(
      "--retract, --update-summary and --resolve are separate write actions; run them separately."
    );
  }
  const store = await RunStore.open(args.dir);
  const meta = await store.meta();
  const org = meta.org;
  const project = meta.project;
  const prId = meta.prId;
  if (meta.scope !== "ado-pr" || !org || !project || prId === void 0) {
    throw new Error(
      `This run has scope "${meta.scope}", which has no pull request to comment on. Use \`prr finalize --render\` to produce the report instead.`
    );
  }
  const findings = await store.readFindings();
  const files = await store.readFiles();
  const threshold = SEVERITY_RANK[args.minSeverity ?? "high"];
  const ledgerPath = store.path("posted.json");
  const ledger = existsSync5(ledgerPath) ? JSON.parse(await readFile6(ledgerPath, "utf8")) : {};
  const saveLedger = () => writeFile3(ledgerPath, `${JSON.stringify(ledger, null, 2)}
`, "utf8");
  if (args.retract && args.retract.length > 0) {
    return await retractFindings({
      args,
      client: new AdoClient({ org, project, repo: meta.repo }),
      findings,
      ledger,
      prId,
      saveLedger
    });
  }
  if (args.resolve && args.resolve.length > 0) {
    return await resolveThreads({
      args,
      client: new AdoClient({ org, project, repo: meta.repo }),
      store,
      findings,
      ledger,
      prId,
      saveLedger
    });
  }
  if (args.updateSummary) {
    return {
      failures: 0,
      output: await updateSummary({
        args,
        client: new AdoClient({ org, project, repo: meta.repo }),
        store,
        ledger,
        prId,
        saveLedger
      })
    };
  }
  const locatable = findings.filter(
    (f) => f.status === "verified" && typeof f.line === "number"
  );
  const terminalExcluded = findings.filter(
    (f) => f.status === "duplicate" || f.status === "retracted"
  ).length;
  const notPublishable = findings.filter(
    (f) => f.status !== "verified" && f.status !== "duplicate" && f.status !== "retracted"
  ).length + findings.filter((f) => f.status === "verified" && typeof f.line !== "number").length;
  const preExistingWithheld = args.includePreExisting ? 0 : locatable.filter((f) => f.preExisting).length;
  const inScope = locatable.filter((f) => args.includePreExisting || !f.preExisting);
  const eligible = inScope.filter((f) => SEVERITY_RANK[f.severity] <= threshold);
  const belowThreshold = inScope.length - eligible.length;
  const priorById = new Map((await store.readPriorFindings()).map((p) => [p.findingId, p.threadId]));
  for (const f of eligible) {
    if (ledger[f.id] === void 0 && priorById.has(f.id)) ledger[f.id] = priorById.get(f.id);
  }
  const pending = eligible.filter((f) => ledger[f.id] === void 0);
  const fileByPath = new Map(files.map((f) => [f.path, f]));
  if (args.dryRun) {
    const lines2 = [
      `dry run: ${pending.length} thread(s) would be posted to PR ${prId} (${eligible.length - pending.length} already posted, ${belowThreshold} below --min-severity, ${preExistingWithheld} pre-existing withheld, ${notPublishable} not publishable, ${terminalExcluded} duplicate/retracted)`
    ];
    for (const f of pending) {
      lines2.push(`  ${f.severity} ${f.path}:${f.line} [${f.id}]`);
    }
    if (args.summaryFile) lines2.push("  + 1 summary comment");
    lines2.push(
      `  (posting first checks that the pull request is still at the reviewed iteration ${meta.iterationId ?? "?"}, and stops if it cannot check)`
    );
    return { output: lines2.join("\n"), failures: 0 };
  }
  const client = new AdoClient({ org, project, repo: meta.repo });
  const freshnessLines = [];
  const needsWrite = pending.length > 0 || args.summaryFile && ledger[SUMMARY_KEY] === void 0;
  if (needsWrite) {
    const freshness = await checkFreshness(client, prId, meta);
    if (freshness.state === "closed") {
      throw new Error(`Nothing was posted: ${freshness.detail}.`);
    }
    if (freshness.state === "stale" && !args.allowStale) {
      throw new Error(
        `Nothing was posted: ${freshness.detail}. The findings describe code the author may already have changed. Re-run \`prr prepare\` on the new iteration (use --since to review only the increment), or pass --allow-stale with the user's approval to post against the reviewed iteration.`
      );
    }
    if (freshness.state === "unverified" && !args.allowStale) {
      throw new Error(
        `Nothing was posted: could not confirm that pull request ${prId} is still at the reviewed iteration ${meta.iterationId ?? "?"} (${freshness.detail}). Re-run the same command when the connection works, or pass --allow-stale with the user's approval to post without the check.`
      );
    }
    if (freshness.state !== "current") freshnessLines.push(`freshness ${freshness.state}: ${freshness.detail}`);
  }
  const posted = [];
  const failed = [];
  for (const finding of pending) {
    try {
      const body = await buildThread(meta, finding, fileByPath.get(finding.path));
      const thread = await client.createThread(prId, body);
      ledger[finding.id] = thread.id;
      posted.push(`  ${finding.severity} ${finding.path}:${finding.line} -> thread ${thread.id}`);
    } catch (err) {
      failed.push(`  ${finding.path}:${finding.line} \u2014 ${err.message.slice(0, 160)}`);
    }
    await saveLedger();
  }
  let summaryLine = "";
  if (args.summaryFile && failed.length > 0 && ledger[SUMMARY_KEY] === void 0) {
    summaryLine = `summary withheld: ${failed.length} finding thread(s) failed to post. Re-run the same \`prr post\` command to retry them; posted threads are not repeated, and the summary follows.`;
  } else if (args.summaryFile) {
    const content = await summaryContent(args.summaryFile, store);
    if (ledger[SUMMARY_KEY] !== void 0) {
      summaryLine = `summary comment already posted as thread ${ledger[SUMMARY_KEY]} (use --update-summary to append a correction)`;
    } else {
      const thread = await client.createThread(prId, {
        comments: [{ content, commentType: 1 }],
        status: 1
      });
      ledger[SUMMARY_KEY] = thread.id;
      ledger[`summary:${summaryHash(content)}`] = thread.id;
      await saveLedger();
      summaryLine = `summary comment posted as thread ${thread.id}`;
    }
  }
  const lines = [`posted ${posted.length} thread(s) to PR ${prId}`];
  lines.push(...freshnessLines);
  lines.push(...posted);
  if (summaryLine) lines.push(summaryLine);
  if (failed.length > 0) {
    lines.push(`failed ${failed.length}:`);
    lines.push(...failed);
  }
  if (belowThreshold > 0) {
    lines.push(
      `${belowThreshold} finding(s) are below --min-severity ${args.minSeverity ?? "high"} (already excluded for no other reason; rerun with a lower threshold to include them).`
    );
  }
  if (preExistingWithheld > 0) {
    lines.push(
      `${preExistingWithheld} pre-existing finding(s) were withheld (rerun with --include-pre-existing to post them).`
    );
  }
  if (notPublishable > 0) {
    lines.push(
      `${notPublishable} finding(s) were not publishable (unverified, unlocated, unconfirmed or suppressed).`
    );
  }
  if (terminalExcluded > 0) {
    lines.push(`${terminalExcluded} finding(s) were terminally excluded (duplicate or retracted).`);
  }
  return { output: lines.join("\n"), failures: failed.length };
}
async function checkFreshness(client, prId, meta) {
  let last = { state: "unverified", detail: "the check did not run" };
  for (let attempt = 0; attempt < FRESHNESS_ATTEMPTS; attempt++) {
    if (attempt > 0) await new Promise((resolve6) => setTimeout(resolve6, FRESHNESS_RETRY_MS * attempt));
    last = await checkFreshnessOnce(client, prId, meta);
    if (!last.transient) return last;
  }
  return last;
}
var FRESHNESS_ATTEMPTS = 3;
var FRESHNESS_RETRY_MS = 250;
async function checkFreshnessOnce(client, prId, meta) {
  try {
    const [pr, iterations] = await Promise.all([client.getPullRequest(prId), client.listIterations(prId)]);
    if (pr.status && pr.status !== "active") {
      return { state: "closed", detail: `pull request ${prId} is ${pr.status}` };
    }
    const ids = iterations.map((it) => it.id).filter((id) => Number.isInteger(id));
    if (ids.length === 0 || meta.iterationId === void 0) {
      return { state: "unverified", detail: "the pull request reported no iterations to compare" };
    }
    const latest = Math.max(...ids);
    if (latest > meta.iterationId) {
      const head = iterations.find((it) => it.id === latest)?.sourceRefCommit?.commitId;
      return {
        state: "stale",
        detail: `pull request ${prId} is at iteration ${latest}${head ? ` (${head.slice(0, 10)})` : ""}, but this review covers iteration ${meta.iterationId} (${meta.sourceSHA.slice(0, 10)})`
      };
    }
    return { state: "current", detail: `iteration ${latest}` };
  } catch (err) {
    return { state: "unverified", detail: err.message.split("\n")[0].slice(0, 160), transient: true };
  }
}
async function buildThread(meta, finding, file) {
  const line = finding.line;
  const endLine = finding.endLine ?? line;
  const content = await showFile(meta.repoRoot, meta.sourceSHA, finding.path);
  const lines = content.split("\n");
  const endOffset = Math.max(1, (lines[endLine - 1] ?? "").length + 1);
  const thread = {
    comments: [{ content: commentBody(finding), commentType: 1 }],
    status: 1,
    threadContext: {
      filePath: `/${finding.path}`,
      rightFileStart: { line, offset: 1 },
      rightFileEnd: { line: endLine, offset: endOffset }
    }
  };
  if (file?.changeTrackingId !== void 0 && meta.iterationId !== void 0) {
    thread.pullRequestThreadContext = {
      changeTrackingId: file.changeTrackingId,
      iterationContext: {
        firstComparingIteration: meta.iterationId,
        secondComparingIteration: meta.iterationId
      }
    };
  }
  return thread;
}
async function retractFindings(ctx) {
  const { args, client, findings, ledger, prId, saveLedger } = ctx;
  const byId = new Map(findings.map((f) => [f.id, f]));
  const planned = [];
  const skipped = [];
  for (const id of args.retract ?? []) {
    const finding = byId.get(id);
    if (!finding) {
      throw new Error(`--retract: "${id}" is not a recorded finding id.`);
    }
    if (finding.status !== "retracted") {
      throw new Error(
        `--retract: finding ${id} has status "${finding.status}". Mark it retracted first with \`prr note --file\` and {"retract": ["${id}"]}, then re-run this command.`
      );
    }
    const threadId = ledger[id];
    if (threadId === void 0) {
      skipped.push(`  ${id} (${finding.path}) \u2014 never posted, nothing to correct`);
      continue;
    }
    if (ledger[`retracted:${id}`] !== void 0) {
      skipped.push(`  ${id} (${finding.path}) \u2014 thread ${threadId} already corrected and closed`);
      continue;
    }
    planned.push({ finding, threadId });
  }
  if (args.dryRun) {
    const lines2 = [
      `dry run: ${planned.length} posted thread(s) would be corrected and closed on PR ${prId}`
    ];
    for (const { finding, threadId } of planned) {
      lines2.push(`  ${finding.severity} ${finding.path}:${finding.line} -> thread ${threadId}`);
    }
    lines2.push(...skipped);
    return { output: lines2.join("\n"), failures: 0 };
  }
  const done = [];
  const failed = [];
  for (const { finding, threadId } of planned) {
    try {
      await client.replyToThread(prId, threadId, retractionComment(finding));
      await client.setThreadStatus(prId, threadId, "closed");
      ledger[`retracted:${finding.id}`] = threadId;
      await saveLedger();
      done.push(`  ${finding.path}:${finding.line} -> thread ${threadId} corrected and closed`);
    } catch (err) {
      failed.push(`  ${finding.id} \u2014 ${err.message.slice(0, 160)}`);
    }
  }
  const lines = [`retracted ${done.length} posted finding(s) on PR ${prId}`];
  lines.push(...done, ...skipped);
  if (failed.length > 0) {
    lines.push(`failed ${failed.length}:`);
    lines.push(...failed);
  }
  if (done.length > 0) {
    lines.push(
      "The summary comment may now be stale. Re-render it and run `prr post --update-summary`."
    );
  }
  return { output: lines.join("\n"), failures: failed.length };
}
function retractionComment(finding) {
  return [
    "\u26A0\uFE0F **Correction \u2014 this finding is incorrect, please disregard**",
    "",
    "The claim above did not hold up on closer verification and has been retracted by the",
    "reviewer. No change is needed for this comment.",
    "",
    "Apologies for the noise."
  ].join("\n");
}
async function updateSummary(ctx) {
  const { args, client, ledger, prId, saveLedger } = ctx;
  if (!args.summaryFile) {
    throw new Error("--update-summary requires --summary <path.md> with the corrected text.");
  }
  const content = await summaryContent(args.summaryFile, ctx.store);
  const contentHash2 = summaryHash(content);
  const updateKey = `summary:${contentHash2}`;
  const threadId = ledger[SUMMARY_KEY];
  if (threadId === void 0) {
    if (args.dryRun) {
      return `dry run: no summary thread recorded yet; the text would be posted as a new summary on PR ${prId}`;
    }
    const thread = await client.createThread(prId, {
      comments: [{ content, commentType: 1 }],
      status: 1
    });
    ledger[SUMMARY_KEY] = thread.id;
    ledger[updateKey] = thread.id;
    await saveLedger();
    return `no existing summary thread; summary posted as thread ${thread.id}`;
  }
  if (ledger[updateKey] !== void 0) {
    return `summary correction already posted to thread ${threadId} (content ${contentHash2})`;
  }
  if (args.dryRun) {
    return `dry run: a correction would be appended to summary thread ${threadId} on PR ${prId} (content ${contentHash2})`;
  }
  await client.replyToThread(prId, threadId, content);
  ledger[updateKey] = threadId;
  await saveLedger();
  return `summary correction appended to thread ${threadId} (content ${contentHash2})`;
}
function summaryHash(content) {
  return createHash6("sha256").update(content).digest("hex").slice(0, 16);
}
async function summaryContent(path, store) {
  const text = (await readFile6(path, "utf8")).trimEnd();
  const result = await store.readResult();
  return result ? `${text}

${resultFooter(result)}
` : `${text}
`;
}
async function resolveThreads(ctx) {
  const { args, client, store, findings, ledger, prId, saveLedger } = ctx;
  const resolution = args.resolution ?? "fixed";
  if (resolution !== "fixed" && resolution !== "withdrawn") {
    throw new Error("--resolution must be fixed or withdrawn.");
  }
  const custom = args.messageFile ? (await readFile6(args.messageFile, "utf8")).trim() : void 0;
  const prior = new Map((await store.readPriorFindings()).map((p) => [p.threadId, p]));
  const meta = await store.meta();
  const planned = [];
  const skipped = [];
  for (const threadId of args.resolve ?? []) {
    const entry = prior.get(threadId);
    if (!entry) {
      throw new Error(
        `--resolve: thread ${threadId} is not a prr finding thread on this pull request (see prior-findings.json). Human threads are never resolved by this tool.`
      );
    }
    if (ledger[`resolved:${threadId}`] !== void 0) {
      skipped.push(`  thread ${threadId} \u2014 already resolved by this run`);
      continue;
    }
    if (!isOpenThreadStatus(entry.status)) {
      skipped.push(`  thread ${threadId} \u2014 already ${entry.status}`);
      continue;
    }
    const veto = await resolveVeto(entry, findings, meta, resolution, args.confirmFixed === true);
    if (veto) {
      skipped.push(`  thread ${threadId} \u2014 kept open: ${veto}`);
      continue;
    }
    planned.push({ threadId, findingId: entry.findingId, ...entry.path ? { path: entry.path } : {} });
  }
  if (args.dryRun) {
    const lines2 = [`dry run: ${planned.length} thread(s) would be resolved as ${resolution} on PR ${prId}`];
    for (const p of planned) lines2.push(`  thread ${p.threadId} (${p.path ?? "?"}, finding ${p.findingId})`);
    lines2.push(...skipped);
    return { output: lines2.join("\n"), failures: 0 };
  }
  const done = [];
  const failed = [];
  for (const p of planned) {
    try {
      const text = custom ?? resolutionComment(resolution, meta);
      await client.replyToThread(prId, p.threadId, text);
      await client.setThreadStatus(prId, p.threadId, resolution === "fixed" ? "fixed" : "closed");
      ledger[`resolved:${p.threadId}`] = p.threadId;
      await saveLedger();
      done.push(`  thread ${p.threadId} -> ${resolution === "fixed" ? "fixed" : "closed"}`);
    } catch (err) {
      failed.push(`  thread ${p.threadId} \u2014 ${err.message.slice(0, 160)}`);
    }
  }
  const lines = [`resolved ${done.length} prr thread(s) on PR ${prId} as ${resolution}`];
  lines.push(...done, ...skipped);
  if (failed.length > 0) {
    lines.push(`failed ${failed.length}:`);
    lines.push(...failed);
  }
  return { output: lines.join("\n"), failures: failed.length };
}
function isLive(finding) {
  return finding.status !== "retracted" && finding.status !== "duplicate";
}
async function resolveVeto(entry, findings, meta, resolution, confirmFixed) {
  const live = findings.filter(isLive);
  if (live.some((f) => f.id === entry.findingId)) {
    return `this run reports finding ${entry.findingId} again`;
  }
  const path = entry.currentPath ?? entry.path;
  if (path && entry.evidence && entry.evidenceStillPresent) {
    const content = await showFile(meta.repoRoot, meta.sourceSHA, path);
    const at = content ? locate(content, entry.evidence) : void 0;
    if (at && at !== "ambiguous") {
      const overlapping = live.find(
        (f) => f.path === path && typeof f.line === "number" && f.line <= at.endLine && (f.endLine ?? f.line) >= at.startLine
      );
      if (overlapping) {
        return `finding ${overlapping.id} of this run sits on the same lines (${path}:${at.startLine})`;
      }
    }
  }
  if (resolution === "fixed" && entry.evidenceStillPresent === true && !confirmFixed) {
    return `its quoted evidence is still in ${path ?? "the file"}; if you confirmed the defect is fixed elsewhere, re-run with --confirm-fixed`;
  }
  return void 0;
}
function resolutionComment(resolution, meta) {
  const where = meta.iterationId !== void 0 ? `iteration ${meta.iterationId} (${meta.sourceSHA.slice(0, 10)})` : meta.sourceSHA.slice(0, 10);
  return resolution === "fixed" ? `\u2705 **Resolved** \u2014 re-reviewed at ${where}; the issue described above is addressed. Reopen this thread if it is not.` : `\u26A0\uFE0F **Withdrawn** \u2014 re-reviewed at ${where}; this finding does not hold and needs no change. Apologies for the noise.`;
}

// src/commands/recordExec.ts
import { spawn } from "node:child_process";
import { mkdtemp as mkdtemp3, rm as rm3 } from "node:fs/promises";
import { tmpdir as tmpdir3 } from "node:os";
import { join as join7 } from "node:path";
var MAX_CAPTURE_CHARS = 16e3;
var SECRET_ENV_KEYS = [
  "AZURE_DEVOPS_EXT_PAT",
  "AZURE_DEVOPS_PAT",
  "SYSTEM_ACCESSTOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN"
];
var CREDENTIAL_ENV = /(^|_)(PAT|TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CONNECTION_?STRING)(_|$)|^SSH_AUTH_SOCK$/i;
var DRAIN_GRACE_MS = 2e3;
var KILL_GRACE_MS = 2e3;
function childEnvironment(env) {
  const out = {};
  const withheld = [];
  for (const [key, value] of Object.entries(env)) {
    if (SECRET_ENV_KEYS.includes(key) || CREDENTIAL_ENV.test(key)) withheld.push(key);
    else out[key] = value;
  }
  return { env: out, withheld: withheld.sort() };
}
function redact2(text) {
  let result = text;
  for (const key of SECRET_ENV_KEYS) {
    const secret = process.env[key];
    if (secret) result = result.split(secret).join("[REDACTED]");
  }
  return result.replace(/\bgh[opusr]_[A-Za-z0-9_]{20,}\b/g, "[REDACTED_GITHUB_TOKEN]").replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED_JWT]").replace(/(https?:\/\/)[^/@\s]+:[^/@\s]+@/g, "$1[REDACTED]@").replace(
    /^([^\n=]*(?:TOKEN|PASSWORD|SECRET|API_KEY)[^\n=]*)=.*$/gim,
    "$1=[REDACTED]"
  );
}
function truncate(text) {
  if (text.length <= MAX_CAPTURE_CHARS) return text;
  const omitted = text.length - MAX_CAPTURE_CHARS;
  return `[... ${omitted} character(s) omitted ...]
${text.slice(-MAX_CAPTURE_CHARS)}`;
}
function commandLabel(command) {
  return command.map((part) => /[\s"']/.test(part) ? JSON.stringify(part) : part).join(" ");
}
async function recordExec(args) {
  if (args.command.length === 0) {
    throw new Error("`prr exec --record` requires a command after `--`.");
  }
  const store = await RunStore.open(args.dir);
  const meta = await store.meta();
  const at = args.at ?? "checkout";
  if (at !== "checkout" && at !== "source") throw new Error('--at must be "checkout" or "source".');
  const ownTree = at === "source" && meta.scope !== "working-tree" && !isWorktree(meta.sourceSHA);
  const cwd = ownTree ? await addSourceWorktree(meta.repoRoot, meta.sourceSHA) : meta.repoRoot;
  try {
    const checkout = await describeCheckout(cwd, meta, at);
    const { env, withheld } = childEnvironment(process.env);
    const started = Date.now();
    const run3 = await runTree(args.command, cwd, env, Math.max(1, args.timeoutSeconds ?? 300) * 1e3);
    const record = {
      command: args.command.map(redact2),
      cwd: ownTree ? `(temporary worktree at ${meta.sourceSHA.slice(0, 10)})` : cwd,
      sourceSHA: meta.sourceSHA,
      checkout,
      ...withheld.length > 0 ? { withheldEnv: withheld } : {},
      startedAt: new Date(started).toISOString(),
      durationMs: Date.now() - started,
      exitCode: run3.exitCode,
      timedOut: run3.timedOut,
      stdout: truncate(redact2(run3.stdout.trimEnd())),
      stderr: truncate(redact2(run3.stderr.trimEnd()))
    };
    await store.appendValidation(record);
    const lines = [
      `${meta.scope === "ado-pr" ? `PR ${meta.prId}` : meta.scope} \xB7 ${meta.sourceSHA.slice(0, 10)}`,
      `validation: ${commandLabel(record.command)}`,
      `exit ${run3.exitCode} \xB7 ${record.durationMs} ms${run3.timedOut ? " \xB7 timed out" : ""}`
    ];
    if (!checkout.matchesSource) {
      lines.push(
        `WARNING: ran on the checkout at ${checkout.head ? checkout.head.slice(0, 10) : "an unknown commit"}${checkout.dirty ? " with uncommitted changes" : ""}, not on the reviewed revision ${meta.sourceSHA.slice(0, 10)}. This result is not evidence about the change; re-run with --at source.`
      );
    }
    if (withheld.length > 0) lines.push(`credentials withheld from the command: ${withheld.join(", ")}`);
    lines.push(`recorded: ${store.path("validations.jsonl")}`);
    return { output: lines.join("\n"), exitCode: run3.exitCode };
  } finally {
    if (ownTree) await removeSourceWorktree(meta.repoRoot, cwd);
  }
}
async function describeCheckout(cwd, meta, at) {
  const head = await run("git", ["rev-parse", "HEAD"], { cwd, allowFailure: true });
  const status2 = await run("git", ["status", "--porcelain", "--untracked-files=no"], {
    cwd,
    allowFailure: true
  });
  const dirty = status2.length > 0;
  const matchesSource = meta.snapshot ? head === meta.baseSHA && await matchesSnapshot(cwd, meta.baseSHA, meta.snapshot) : isWorktree(meta.sourceSHA) ? head === meta.baseSHA : head === meta.sourceSHA && !dirty;
  return { at, ...head ? { head } : {}, dirty, matchesSource };
}
async function addSourceWorktree(repoRoot2, sha) {
  const parent = await mkdtemp3(join7(tmpdir3(), "prr-exec-"));
  const path = join7(parent, "source");
  try {
    await run("git", ["worktree", "add", "--detach", "--quiet", path, sha], { cwd: repoRoot2 });
  } catch (err) {
    await rm3(parent, { recursive: true, force: true });
    throw new Error(`Cannot create a worktree at ${sha.slice(0, 10)}: ${err.message}`);
  }
  return path;
}
async function removeSourceWorktree(repoRoot2, path) {
  await run("git", ["worktree", "remove", "--force", path], { cwd: repoRoot2, allowFailure: true });
  await rm3(join7(path, ".."), { recursive: true, force: true });
  await run("git", ["worktree", "prune"], { cwd: repoRoot2, allowFailure: true });
}
function runTree(command, cwd, env, timeoutMs) {
  const [executable, ...commandArgs] = command;
  const windows = process.platform === "win32";
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  return new Promise((resolve6) => {
    let settled = false;
    let exitCode = null;
    let drain;
    const child = spawn(executable, commandArgs, {
      cwd,
      env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      detached: !windows
    });
    const killTree = (signal) => {
      if (child.pid === void 0) return;
      if (windows) {
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }).on("error", () => {
        });
        return;
      }
      try {
        process.kill(-child.pid, signal);
      } catch {
      }
    };
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (drain) clearTimeout(drain);
      resolve6({ exitCode: timedOut ? 124 : code, timedOut, stdout, stderr });
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      stderr += `${err.message}
`;
      finish(127);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree("SIGTERM");
      setTimeout(() => killTree("SIGKILL"), KILL_GRACE_MS).unref();
    }, timeoutMs);
    child.on("exit", (code) => {
      exitCode = code;
      killTree("SIGTERM");
      drain = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(exitCode ?? 1);
      }, DRAIN_GRACE_MS);
    });
    child.on("close", (code) => finish(code ?? exitCode ?? 1));
  });
}

// src/commands/eval.ts
import { readFile as readFile8 } from "node:fs/promises";
import { dirname, resolve as resolve5 } from "node:path";

// src/eval/score.ts
var SEVERITIES3 = ["critical", "high", "medium", "low"];
function parseTruth(text, source) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`${source} is not valid JSON: ${err.message}`);
  }
  const file = raw;
  if (typeof raw !== "object" || raw === null || !Array.isArray(file.defects)) {
    throw new Error(`${source} must be an object with a "defects" array.`);
  }
  const seen = /* @__PURE__ */ new Set();
  const defects = file.defects.map((entry, i) => {
    const d = entry;
    const where = `${source}: defects[${i}]`;
    if (typeof d.id !== "string" || !d.id.trim()) throw new Error(`${where}: "id" is required.`);
    if (seen.has(d.id)) throw new Error(`${where}: duplicate id "${d.id}".`);
    seen.add(d.id);
    if (typeof d.path !== "string" || !d.path.trim()) throw new Error(`${where}: "path" is required.`);
    if (typeof d.description !== "string" || !d.description.trim()) {
      throw new Error(`${where}: "description" is required.`);
    }
    const hasEvidence = typeof d.evidence === "string" && d.evidence.trim().length > 0;
    const hasLines = Number.isInteger(d.startLine) && d.startLine > 0;
    if (hasEvidence === hasLines) {
      throw new Error(`${where}: give exactly one of "evidence" or "startLine".`);
    }
    if (d.endLine !== void 0 && (!hasLines || !Number.isInteger(d.endLine) || d.endLine < d.startLine)) {
      throw new Error(`${where}: "endLine" needs a "startLine" and must not precede it.`);
    }
    if (d.severity !== void 0 && !SEVERITIES3.includes(d.severity)) {
      throw new Error(`${where}: "severity" must be one of ${SEVERITIES3.join(", ")}.`);
    }
    return {
      id: d.id,
      path: d.path.replace(/^\//, ""),
      description: d.description,
      ...hasEvidence ? { evidence: d.evidence } : {},
      ...hasLines ? { startLine: d.startLine } : {},
      ...hasLines ? { endLine: d.endLine ?? d.startLine } : {},
      ...d.severity ? { severity: d.severity } : {},
      ...typeof d.category === "string" ? { category: d.category } : {}
    };
  });
  return { ...typeof file.name === "string" ? { name: file.name } : {}, defects };
}
async function locateDefects(defects, read) {
  const located = [];
  for (const defect of defects) {
    if (defect.evidence === void 0) {
      located.push({ ...defect, startLine: defect.startLine, endLine: defect.endLine ?? defect.startLine });
      continue;
    }
    const content = await read(defect.path);
    const hit = content ? locate(content, defect.evidence) : void 0;
    if (!hit || hit === "ambiguous") {
      throw new Error(
        `truth defect ${defect.id}: evidence is ${hit === "ambiguous" ? "ambiguous" : "not found"} in ${defect.path} at the reviewed revision; fix the truth file.`
      );
    }
    located.push({ ...defect, startLine: hit.startLine, endLine: hit.endLine });
  }
  return located;
}
function bucketOf(finding) {
  switch (finding.status) {
    case "verified":
      return "reported";
    case "unconfirmed":
      return "open-question";
    case "retracted":
      return finding.challenge?.outcome === "refuted" ? "refuted-by-challenge" : "retracted";
    case "suppressed":
      return "suppressed";
    case "duplicate":
      return "duplicate";
    default:
      return "not-publishable";
  }
}
function distance(f, d) {
  const start = f.line;
  const end = f.endLine ?? start;
  if (end < d.startLine) return d.startLine - end;
  if (start > d.endLine) return start - d.endLine;
  return 0;
}
function hits(f, d, tolerance) {
  return f.path === d.path && f.line !== void 0 && distance(f, d) <= tolerance;
}
var MISS_ORDER = [
  "refuted-by-challenge",
  "open-question",
  "suppressed",
  "duplicate",
  "retracted",
  "not-publishable"
];
function ratio(numerator, denominator) {
  return denominator === 0 ? null : numerator / denominator;
}
function f1Of(precision, recall) {
  if (recall === null) return null;
  if (precision === null) return 0;
  return precision + recall === 0 ? 0 : 2 * precision * recall / (precision + recall);
}
function scoreCase(name, findings, defects, tolerance = 3) {
  const reported = findings.filter((f) => bucketOf(f) === "reported");
  const pairs = [];
  for (const f of reported) {
    for (const d of defects) {
      if (hits(f, d, tolerance)) pairs.push({ f, d, dist: distance(f, d) });
    }
  }
  pairs.sort((a, b) => a.dist - b.dist || a.d.id.localeCompare(b.d.id) || a.f.id.localeCompare(b.f.id));
  const usedFindings = /* @__PURE__ */ new Set();
  const matched = /* @__PURE__ */ new Map();
  for (const { f, d } of pairs) {
    if (usedFindings.has(f.id) || matched.has(d.id)) continue;
    usedFindings.add(f.id);
    matched.set(d.id, f);
  }
  const truePositives = defects.filter((d) => matched.has(d.id)).map((d) => ({ defect: d, finding: matched.get(d.id) }));
  const unpaired = reported.filter((f) => !usedFindings.has(f.id));
  const duplicateHits = unpaired.filter((f) => defects.some((d) => hits(f, d, tolerance)));
  const falsePositives = unpaired.filter((f) => !defects.some((d) => hits(f, d, tolerance)));
  const others = findings.filter((f) => bucketOf(f) !== "reported");
  const missed = defects.filter((d) => !matched.has(d.id)).map((d) => {
    const near = others.filter((f) => hits(f, d, tolerance)).sort(
      (a, b) => MISS_ORDER.indexOf(bucketOf(a)) - MISS_ORDER.indexOf(bucketOf(b)) || distance(a, d) - distance(b, d)
    )[0];
    return near ? { defect: d, outcome: bucketOf(near), findingId: near.id } : { defect: d, outcome: "not-found" };
  });
  const severityMismatches = truePositives.filter(({ defect, finding }) => defect.severity !== void 0 && defect.severity !== finding.severity).map(({ defect, finding }) => ({
    defectId: defect.id,
    expected: defect.severity,
    reported: finding.severity
  }));
  const tp = truePositives.length;
  const precision = ratio(tp, tp + falsePositives.length);
  const recall = ratio(tp, defects.length);
  const openQuestionHits = missed.filter((m) => m.outcome === "open-question").length;
  return {
    name,
    defects: defects.length,
    reported: reported.length,
    truePositives,
    falsePositives,
    duplicateHits,
    missed,
    severityMismatches,
    precision,
    recall,
    f1: f1Of(precision, recall),
    recallWithOpenQuestions: ratio(tp + openQuestionHits, defects.length)
  };
}
function aggregate(scores) {
  const missedBy = Object.fromEntries(
    [...MISS_ORDER, "not-found"].map((outcome) => [outcome, 0])
  );
  let defects = 0;
  let reported = 0;
  let tp = 0;
  let fp = 0;
  let dup = 0;
  for (const score of scores) {
    defects += score.defects;
    reported += score.reported;
    tp += score.truePositives.length;
    fp += score.falsePositives.length;
    dup += score.duplicateHits.length;
    for (const miss of score.missed) missedBy[miss.outcome]++;
  }
  const precision = ratio(tp, tp + fp);
  const recall = ratio(tp, defects);
  return {
    cases: scores.length,
    defects,
    reported,
    truePositives: tp,
    falsePositives: fp,
    duplicateHits: dup,
    missedBy,
    precision,
    recall,
    f1: f1Of(precision, recall),
    recallWithOpenQuestions: ratio(tp + missedBy["open-question"], defects)
  };
}
function pct(value) {
  return value === null ? "n/a" : value.toFixed(2);
}
function range(d) {
  return d.startLine === d.endLine ? `${d.startLine}` : `${d.startLine}-${d.endLine}`;
}
var MISS_LABEL = {
  "refuted-by-challenge": "found, then refuted by the challenge",
  "open-question": "found, held as an Open Question",
  suppressed: "found, suppressed by a threshold or cap",
  duplicate: "found, marked duplicate of an existing thread",
  retracted: "found, then retracted",
  "not-publishable": "found, but evidence did not verify or locate",
  "not-found": "not found"
};
function renderCase(score) {
  const lines = [
    `case ${score.name}`,
    ...score.run ? [
      `run: toolkit ${score.run.toolVersion} \xB7 depth ${score.run.depth}` + (score.run.label ? ` \xB7 ${score.run.label}` : "")
    ] : [],
    `defects ${score.defects} \xB7 reported ${score.reported} \xB7 TP ${score.truePositives.length} \xB7 FP ${score.falsePositives.length} \xB7 duplicate hits ${score.duplicateHits.length} \xB7 missed ${score.missed.length}`,
    `precision ${pct(score.precision)} \xB7 recall ${pct(score.recall)} \xB7 F1 ${pct(score.f1)} \xB7 recall incl. open questions ${pct(score.recallWithOpenQuestions)}`
  ];
  if (score.missed.length > 0) {
    lines.push("missed:");
    for (const miss of score.missed) {
      lines.push(
        `  ${miss.defect.id} ${miss.defect.path}:${range(miss.defect)} \u2014 ${MISS_LABEL[miss.outcome]}` + (miss.findingId ? ` (finding ${miss.findingId})` : "") + ` \u2014 ${miss.defect.description}`
      );
    }
  }
  if (score.falsePositives.length > 0) {
    lines.push("false positives:");
    for (const f of score.falsePositives) {
      lines.push(`  ${f.id} ${f.severity} ${f.path}:${f.line ?? "?"} \u2014 ${f.problem.slice(0, 160)}`);
    }
  }
  if (score.severityMismatches.length > 0) {
    lines.push(
      `severity differs: ${score.severityMismatches.map((m) => `${m.defectId} expected ${m.expected}, reported ${m.reported}`).join("; ")}`
    );
  }
  return lines.join("\n");
}
function renderAggregate(total) {
  const misses = Object.entries(total.missedBy).filter(([, n]) => n > 0).map(([outcome, n]) => `${n} ${MISS_LABEL[outcome]}`);
  return [
    `total over ${total.cases} case(s)`,
    `defects ${total.defects} \xB7 reported ${total.reported} \xB7 TP ${total.truePositives} \xB7 FP ${total.falsePositives} \xB7 duplicate hits ${total.duplicateHits}`,
    `precision ${pct(total.precision)} \xB7 recall ${pct(total.recall)} \xB7 F1 ${pct(total.f1)} \xB7 recall incl. open questions ${pct(total.recallWithOpenQuestions)}`,
    ...misses.length > 0 ? [`missed: ${misses.join("; ")}`] : []
  ].join("\n");
}

// src/eval/cases.ts
import { cp, mkdir as mkdir3, readFile as readFile7, readdir as readdir2, rm as rm4 } from "node:fs/promises";
import { existsSync as existsSync6 } from "node:fs";
import { join as join8, resolve as resolve4, sep } from "node:path";
async function readCase(caseDir) {
  const path = join8(caseDir, "case.json");
  const text = await readFile7(path, "utf8");
  const truth = parseTruth(text, path);
  const raw = JSON.parse(text);
  if (typeof raw.name !== "string" || !raw.name.trim()) throw new Error(`${path}: "name" is required.`);
  if (typeof raw.intent !== "string" || !raw.intent.trim()) {
    throw new Error(`${path}: "intent" is required; it becomes the commit message under review.`);
  }
  if (raw.delete !== void 0 && (!Array.isArray(raw.delete) || raw.delete.some((p) => typeof p !== "string"))) {
    throw new Error(`${path}: "delete" must be an array of paths.`);
  }
  return {
    ...truth,
    name: raw.name,
    intent: raw.intent,
    ...typeof raw.description === "string" ? { description: raw.description } : {},
    ...raw.delete ? { delete: raw.delete } : {}
  };
}
var FIXED_IDENTITY = {
  GIT_AUTHOR_NAME: "eval",
  GIT_AUTHOR_EMAIL: "eval@example.com",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_NAME: "eval",
  GIT_COMMITTER_EMAIL: "eval@example.com",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z"
};
async function setupCase(caseDir, target) {
  const spec = await readCase(caseDir);
  const base = join8(caseDir, "base");
  const head = join8(caseDir, "head");
  if (!existsSync6(base)) throw new Error(`${caseDir} has no base/ directory.`);
  if (existsSync6(target) && (await readdir2(target)).length > 0) {
    throw new Error(`${target} is not empty; choose a new directory for the case repository.`);
  }
  await mkdir3(target, { recursive: true });
  const git = (args) => run("git", args, { cwd: target, env: FIXED_IDENTITY });
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "core.autocrlf", "false"]);
  await cp(base, target, { recursive: true });
  await git(["add", "-A"]);
  await git(["-c", "commit.gpgsign=false", "commit", "-q", "-m", `Base for ${spec.name}`]);
  await git(["checkout", "-q", "-b", "feature"]);
  if (existsSync6(head)) await cp(head, target, { recursive: true });
  for (const path of spec.delete ?? []) {
    const full = resolve4(target, path);
    if (!full.startsWith(resolve4(target) + sep)) throw new Error(`delete path escapes the case: ${path}`);
    await rm4(full, { force: true });
  }
  await git(["add", "-A"]);
  await git(["-c", "commit.gpgsign=false", "commit", "-q", "-m", spec.intent]);
  return target;
}

// src/commands/eval.ts
async function scoreOne(truthPath, dir, tolerance, label) {
  const truth = parseTruth(await readFile8(truthPath, "utf8"), truthPath);
  const store = await RunStore.open(dir);
  const meta = await store.meta();
  const findings = await store.readFindings();
  if (!await store.readResult() || findings.some((f) => f.status === "candidate")) {
    throw new Error(`${store.dir} has findings finalize has not processed; run \`prr finalize\` first.`);
  }
  const read = (path) => showFile(meta.repoRoot, meta.sourceSHA, path);
  const defects = await locateDefects(truth.defects, read);
  const located = await Promise.all(
    findings.map(async (f) => {
      if (f.line !== void 0) return f;
      const content = await read(f.path);
      const hit = content ? locate(content, f.evidence) : void 0;
      return hit && hit !== "ambiguous" ? { ...f, line: hit.startLine, endLine: hit.endLine } : f;
    })
  );
  return {
    ...scoreCase(truth.name ?? truthPath, located, defects, tolerance),
    run: {
      toolVersion: meta.toolVersion,
      depth: meta.depth ?? "standard",
      scope: meta.scope,
      ...label ? { label } : {}
    }
  };
}
async function evalScore(args) {
  const tolerance = args.tolerance ?? 3;
  if (!Number.isInteger(tolerance) || tolerance < 0) {
    throw new Error("--tolerance must be a non-negative integer number of lines.");
  }
  const scores = [];
  if (args.manifest) {
    const manifestPath = resolve5(args.manifest);
    const raw = JSON.parse(await readFile8(manifestPath, "utf8"));
    if (!Array.isArray(raw.cases) || raw.cases.length === 0) {
      throw new Error(`${args.manifest} must hold a non-empty "cases" array of {"truth", "dir"}.`);
    }
    const root = dirname(manifestPath);
    for (const [i, entry] of raw.cases.entries()) {
      const c = entry;
      if (typeof c.truth !== "string" || typeof c.dir !== "string") {
        throw new Error(`${args.manifest}: cases[${i}] needs "truth" and "dir".`);
      }
      if (c.label !== void 0 && typeof c.label !== "string") {
        throw new Error(`${args.manifest}: cases[${i}].label must be a string.`);
      }
      scores.push(
        await scoreOne(resolve5(root, c.truth), resolve5(root, c.dir), tolerance, c.label)
      );
    }
  } else {
    if (!args.truth) throw new Error("`prr eval score` needs --truth <file> or --manifest <file>.");
    scores.push(await scoreOne(args.truth, args.dir, tolerance));
  }
  const total = scores.length > 1 ? aggregate(scores) : void 0;
  if (args.format === "json") {
    return JSON.stringify({ tolerance, cases: scores, ...total ? { total } : {} }, null, 2);
  }
  return [
    ...scores.map(renderCase),
    ...total ? [renderAggregate(total)] : [],
    `(matching: same file, line ranges within ${tolerance} line(s); duplicate hits count as neither TP nor FP)`
  ].join("\n\n");
}
async function evalSetup(caseDir, target) {
  const repo = await setupCase(caseDir, target);
  return [
    `case repository: ${repo} (branch feature, base main)`,
    "next:",
    `  cd ${repo}`,
    "  review it with the skill, starting from: prr prepare --branch main",
    `  then: prr eval score --truth ${resolve5(caseDir, "case.json")}`
  ].join("\n");
}

// src/core/excerpt.ts
function isHigh(code) {
  return code >= 55296 && code <= 56319;
}
function isLow(code) {
  return code >= 56320 && code <= 57343;
}
function safeStart(text, index) {
  if (index > 0 && index < text.length && isLow(text.charCodeAt(index)) && isHigh(text.charCodeAt(index - 1))) {
    return index + 1;
  }
  return index;
}
function safeEnd(text, index) {
  if (index > 0 && index < text.length && isLow(text.charCodeAt(index)) && isHigh(text.charCodeAt(index - 1))) {
    return index - 1;
  }
  return index;
}
var POSIX_CLASSES = {
  alnum: "A-Za-z0-9",
  alpha: "A-Za-z",
  blank: " \\t",
  digit: "0-9",
  lower: "a-z",
  punct: "!-\\/:-@\\[-`{-~",
  space: " \\t\\r\\n\\v\\f",
  upper: "A-Z",
  xdigit: "0-9A-Fa-f"
};
function firstMatch(line, pattern, regex) {
  if (!regex) {
    const index = line.indexOf(pattern);
    return index < 0 ? void 0 : { index, length: pattern.length };
  }
  let expression;
  try {
    const translated = pattern.replace(/\[:(\w+):\]/g, (whole, name) => POSIX_CLASSES[name] ?? whole);
    expression = new RegExp(translated);
  } catch {
    return void 0;
  }
  const hit = expression.exec(line);
  return hit ? { index: hit.index, length: hit[0].length } : void 0;
}
function excerptAround(line, width, span) {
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
function renderExcerpt(excerpt2) {
  const head = excerpt2.before > 0 ? `[\u2026 ${excerpt2.before} chars] ` : "";
  const tail = excerpt2.after > 0 ? ` [\u2026 ${excerpt2.after} chars]` : "";
  return `${head}${excerpt2.text}${tail}`;
}
function sliceFromColumn(line, column, width) {
  const start = safeStart(line, Math.min(Math.max(0, column - 1), line.length));
  const end = safeEnd(line, Math.min(line.length, start + width));
  return { text: line.slice(start, end), startColumn: start + 1, before: start, after: line.length - end };
}

// src/commands/inspect.ts
var DEFAULT_CONTEXT_LINES = 120;
var MAX_CONTEXT_LINES = 500;
var MAX_LINE_CHARS = 400;
var MAX_CONTEXT_CHARS = 4e4;
var COLUMN_READ_CHARS = 4e3;
var GREP_EXCERPT_CHARS = 200;
var MAX_DIFF_LINES = 1e3;
function parseSide(value) {
  if (value === void 0 || value === "source") return "source";
  if (value === "base") return "base";
  throw new Error(`--rev must be "source" or "base", not "${value}".`);
}
function revisionOf(meta, side) {
  return side === "base" ? meta.baseSHA : meta.sourceSHA;
}
function sideLabel(meta, side) {
  const sha = revisionOf(meta, side).slice(0, 10);
  return side === "base" ? `base ${sha} (pre-change; not an anchor)` : sha;
}
async function readContext(args) {
  const store = await RunStore.open(args.dir);
  const meta = await store.meta();
  const side = args.side ?? "source";
  let path = args.path.replace(/^\//, "");
  const rev = revisionOf(meta, side);
  if (await pathKind(meta.repoRoot, rev, path) === "directory") {
    throw new Error(
      `${path} is a directory at ${side} ${rev.slice(0, 10)}; pass a file path (prr grep <symbol> --path <dir> --files-only lists files that mention a symbol).`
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
    if (await pathKind(meta.repoRoot, rev, path) === "file") return `${path} @ ${sideLabel(meta, side)} is empty`;
    throw new Error(`${path} does not exist at ${side} ${rev.slice(0, 10)}.`);
  }
  const lines = content.split("\n");
  if (args.column !== void 0) return readColumns(path, sideLabel(meta, side), lines, args);
  const start = Math.max(1, args.start ?? 1);
  const requestedEnd = args.end ?? start + DEFAULT_CONTEXT_LINES - 1;
  let end = Math.min(lines.length, requestedEnd, start + MAX_CONTEXT_LINES - 1);
  const slice = [];
  let chars = 0;
  let clipped = 0;
  for (let n = start; n <= end; n++) {
    let line = lines[n - 1];
    if (line.length > MAX_LINE_CHARS) {
      line = `${line.slice(0, MAX_LINE_CHARS)} \u2026 [${line.length - MAX_LINE_CHARS} more chars]`;
      clipped++;
    }
    const rendered = `${String(n).padStart(5, " ")} ${line}`;
    if (slice.length > 0 && chars + rendered.length > MAX_CONTEXT_CHARS) {
      end = n - 1;
      break;
    }
    slice.push(rendered);
    chars += rendered.length + 1;
  }
  const notes = [];
  if (end < lines.length) notes.push(`... ${lines.length - end} more line(s); continue with --start ${end + 1}`);
  if (clipped > 0) {
    notes.push(
      `(${clipped} long line(s) shortened; quote evidence from the shown part only, or read on with --start <line> --column ${MAX_LINE_CHARS + 1})`
    );
  }
  const suffix = notes.length > 0 ? `
${notes.join("\n")}` : "";
  return `${path} @ ${sideLabel(meta, side)} lines ${start}-${end} of ${lines.length}
${slice.join("\n")}${suffix}`;
}
function readColumns(path, at, lines, args) {
  if (args.start === void 0) throw new Error("--column needs --start <line>: it reads one line.");
  if (args.end !== void 0) throw new Error("--column reads one line; omit --end.");
  const column = args.column;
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
  const header = `${path} @ ${at} line ${lineNumber} columns ${part.startColumn}-${last} of ${line.length}`;
  const more = part.after > 0 ? `
... ${part.after} more char(s); continue with --start ${lineNumber} --column ${last + 1}` : "";
  return `${header}
${String(lineNumber).padStart(5, " ")} ${part.text}${more}`;
}
async function searchRevision(args) {
  const store = await RunStore.open(args.dir);
  const meta = await store.meta();
  const side = args.side ?? "source";
  const rev = revisionOf(meta, side);
  const max = args.max ?? 100;
  const opts = {
    regex: args.regex === true,
    ...args.path ? { pathspec: [args.path] } : {},
    max
  };
  const at = sideLabel(meta, side);
  const mode = args.regex ? "regex" : "literal";
  const scope = args.path ? ` in ${args.path}` : "";
  if (args.filesOnly) {
    const { files, truncated: truncated2 } = await grepFilesAtRev(meta.repoRoot, rev, args.pattern, opts);
    if (files.length === 0) return noMatch(args.pattern, mode, scope, at);
    const header2 = `${files.length} file(s) match ${JSON.stringify(args.pattern)} (${mode})${scope} at ${at}`;
    return truncated2 ? `${header2} (capped at ${max}; narrow with --path)
${files.join("\n")}` : `${header2}
${files.join("\n")}`;
  }
  const { matches, truncated } = await grepAtRev(meta.repoRoot, rev, args.pattern, opts);
  if (matches.length === 0) return noMatch(args.pattern, mode, scope, at);
  const lines = matches.map((m) => renderMatch(m, args.pattern, args.regex === true));
  const header = `${matches.length} match(es) for ${JSON.stringify(args.pattern)} (${mode})${scope} at ${at}`;
  const long = matches.some((m) => m.text.length > GREP_EXCERPT_CHARS);
  const hint = long ? "\n(long lines show the part around the first match; read more with prr context --path <p> --start <line> --column <n>)" : "";
  return truncated ? `${header} (capped at ${max}; narrow with --path or --files-only)
${lines.join("\n")}${hint}` : `${header}
${lines.join("\n")}${hint}`;
}
function renderMatch(match, pattern, regex) {
  if (match.text.length <= GREP_EXCERPT_CHARS) return `${match.path}:${match.line}: ${match.text}`;
  const span = firstMatch(match.text, pattern, regex);
  const excerpt2 = excerptAround(match.text, GREP_EXCERPT_CHARS, span);
  const where = span ? `match at column ${match.indent + span.index + 1}` : "match position unknown";
  const length = match.indent + match.text.length;
  return `${match.path}:${match.line}: ${renderExcerpt(excerpt2)} (${where} of ${length})`;
}
function noMatch(pattern, mode, scope, at) {
  const hint = mode === "literal" && /[\\^$.|?*+()[\]{}]/.test(pattern) ? "; the pattern was matched literally, pass --regex to use it as a regular expression" : "";
  return `no ${mode} match for ${JSON.stringify(pattern)}${scope} at ${at}${hint}`;
}
async function changedFileDiff(args) {
  const store = await RunStore.open(args.dir);
  const meta = await store.meta();
  const path = args.path.replace(/^\//, "");
  const files = await store.readFiles();
  const file = files.find((f) => f.path === path || f.oldPath === path);
  if (!file) {
    throw new Error(
      `${path} is not a changed file in this review. Use \`prr context --path ${path}\` to read unchanged code.`
    );
  }
  if (file.reason === "secret-path" || file.binary) {
    throw new Error(`${file.path} was withheld from review (${file.reason}); its diff is not shown.`);
  }
  const batch = (await store.readBatches()).find((b) => b.files.includes(file.path));
  const where = batch ? `batch ${batch.id}` : `not reviewed (${file.reason})`;
  const renamed = file.oldPath && file.oldPath !== file.path ? ` from ${file.oldPath}` : "";
  const annotated = annotateDiff(
    await fileDiff(meta.repoRoot, meta.baseSHA, meta.sourceSHA, file.path)
  ).split("\n");
  const shown = annotated.slice(0, MAX_DIFF_LINES);
  const header = `${file.path} \xB7 ${file.status}${renamed} +${file.adds} -${file.dels} \xB7 ${where} \xB7 source ${meta.sourceSHA.slice(0, 10)}`;
  const suffix = annotated.length > shown.length ? `
... ${annotated.length - shown.length} more diff line(s); read the rest with prr context` : "";
  return `${header}
${shown.join("\n")}${suffix}`;
}

// src/cli.ts
function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        flags[arg.slice(2)] = argv[++i];
      } else {
        flags[arg.slice(2)] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}
function num(value) {
  if (typeof value !== "string") return void 0;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : void 0;
}
function str(value) {
  return typeof value === "string" ? value : void 0;
}
function parseVerdictExceptions(value) {
  const result = /* @__PURE__ */ new Map();
  if (!value) return result;
  for (const entry of value.split(",")) {
    const separator = entry.lastIndexOf("=");
    if (separator <= 0) {
      throw new Error(`Invalid --except entry "${entry}"; expected <path>=findings|cross-batch.`);
    }
    const path = entry.slice(0, separator).replace(/^\//, "");
    const verdict = entry.slice(separator + 1);
    if (verdict !== "findings" && verdict !== "cross-batch") {
      throw new Error(`Invalid --except verdict "${verdict}" for ${path}.`);
    }
    if (result.has(path)) throw new Error(`Duplicate --except path: ${path}.`);
    result.set(path, verdict);
  }
  return result;
}
var USAGE = `prr ${TOOL_VERSION} \u2014 deterministic toolkit for Azure DevOps pull request review

Usage:
  prr prepare <pr-url|pr-id> [--repo <path>] [--iteration <n>] [--since <n>]
                             [--depth quick|standard|deep] [--max-files <n>]
                             [--max-tokens <n>] [--rule <path>] [--reset]
                             [--keep-unchanged] [--intent-file <requirements.md>]
  prr prepare --branch <base-ref> [...]
  prr prepare --working-tree [...]
      Pin the revisions, triage every changed file, build risk-ordered batches
      and write one review payload per batch. Run this once per review.
      --branch reviews the current branch against its merge base with <base-ref>;
      --working-tree reviews uncommitted and untracked work against HEAD, from
      a snapshot captured once; later edits are listed by finalize, not read.
      Also writes intent.md (title, description, linked work items or commit
      messages), guidance.md (AGENTS.md / CLAUDE.md / REVIEW.md from the base
      revision), prior-findings.json (threads posted by earlier prr runs) and a
      suggested risk tier. Rules and guidance are always read from the base
      revision, never from the change under review. --intent-file adds a local
      file of requirements or acceptance criteria to intent.md.
      Re-running prepare on the same revision resumes the earlier pass while
      the review input (changed files, intent, rules, guidance, depth) is
      unchanged. When it changed, earlier verdicts are discarded;
      --keep-unchanged keeps those whose own diff is unchanged. --reset
      discards verdicts and findings in any case.

  prr note --file <path.json> [--dir <run>]
      Record file verdicts, candidate findings, independent challenges
      ({"challenges": [...]}), duplicates ({"duplicates": [...]}), severity
      corrections ({"reclassify": [...]}), retractions, and description claims
      checked against the code ({"claims": [...]} or {"noClaims": "reason"})
      from a JSON file.

  prr note --batch <n> --all-clean [--except <path>=findings|cross-batch,...]
           [--dir <run>]
      Mark every file in a reviewed batch clean, with explicit exceptions.
      Refuses to overwrite an existing different verdict.

  prr finalize [--render] [--format md|sarif|json|result] [--dir <run>]
      Verify every finding's evidence against the source revision, resolve its
      line, apply path thresholds and caps, require independent challenges for
      blocking findings and a check of the description's claims, check
      coverage, and write result.json. --render prints the findings and the
      checked claims; --format result prints result.json.

  prr context --path <p> [--start <n>] [--end <n>] [--rev source|base]
              [--dir <run>]
  prr context --path <p> --start <line> --column <n> [--rev source|base]
      Read a window of a file at the source revision. Defaults to 120 lines
      from --start; an explicit --end widens it up to 500. Long lines are
      shortened and one read stops at about 40,000 characters. --column reads
      up to 4,000 characters of the one line --start, from that column, to
      continue a shortened line. --rev base reads the file as it was before
      the change; its line numbers cannot anchor a finding.

  prr grep <pattern> [--path <pathspec>] [--regex] [--files-only] [--max <n>]
           [--rev source|base] [--dir <run>]
      Search the source revision for a symbol or literal. Use this instead of
      shell grep: the repository may have no checkout, only the fetched commits.
      --regex takes a POSIX extended pattern (a|b, not a\\|b). --rev base
      searches the revision before the change. An invalid pattern is an error,
      never "no match"; --files-only lists every matching file up to --max.
      A long matching line shows about 200 characters around its first match
      and that match's column.

  prr diff --path <p> [--dir <run>]
      Print the line-numbered diff of any changed file in the run, including
      one reviewed in another batch or not reviewed at all.

  prr rules check <path> [--repo <path>] [--rule <path>] [--rev <ref>]
      Show which review rules apply to a path, and from which layer. Reads the
      working tree by default; --rev reads the project rule file at a revision.

  prr post [--min-severity critical|high|medium|low] [--summary <path.md>]
           [--include-pre-existing] [--allow-stale] [--dry-run] [--dir <run>]
      Publish verified findings as inline threads. Requires explicit user
      approval. Idempotent: a finding already posted, by this run or an earlier
      one, is never posted again. Pre-existing findings are withheld by default.
      Stops when the pull request has a newer iteration than the one reviewed,
      or when that cannot be checked (--allow-stale overrides both), or when it
      is no longer active. Exits non-zero when any thread fails to post; the
      summary is then held back until a retry.

  prr post --retract <id>[,<id>...] [--dry-run] [--dir <run>]
      Append a correction to each posted finding's thread and close it. The
      finding must already be marked retracted via "prr note --file".

  prr post --update-summary --summary <path.md> [--dry-run] [--dir <run>]
      Append a corrected summary to the existing summary thread, so stale
      counts do not stand after a retraction or a later review round.

  prr post --resolve <thread-id>[,<id>...] [--resolution fixed|withdrawn]
           [--message <path.md>] [--confirm-fixed] [--dry-run] [--dir <run>]
      Reply to and resolve threads posted by earlier prr runs (listed in
      prior-findings.json). Never touches a human reviewer's thread. Keeps a
      thread open while this run reports the same defect, and refuses "fixed"
      while its quoted evidence is still present unless --confirm-fixed.

  prr exec --record [--timeout <seconds>] [--at checkout|source] [--dir <run>]
           -- <command> [args...]
      Run one explicit command without a shell and append its redacted, capped
      result to validations.jsonl. Returns the command's exit code. Credential
      variables are removed from its environment, a timeout stops the whole
      process tree, and the record says whether it ran on the reviewed
      revision. --at source runs it in a temporary detached worktree at the
      source revision (dependencies are not installed there).

  prr status [--dir <run>]
      Print the current state of the run.

  prr eval setup <case-dir> <target-dir>
      Create a git repository from a seeded-defect case (base on main, the
      change on feature) to review with prepare --branch main.

  prr eval score --truth <case.json|truth.json> [--dir <run>] [--tolerance <n>]
                 [--format text|json]
  prr eval score --manifest <cases.json> [--tolerance <n>] [--format text|json]
      Compare a finalized run's findings with known defects: precision, recall,
      F1, and where each missed defect went (refuted by the challenge, held as
      an Open Question, suppressed, ...). A manifest lists {"truth", "dir"}
      pairs and adds a micro-averaged total. Deterministic; calls no model.
`;
async function rulesCheck(positional, flags) {
  if (positional[0] !== "check" || !positional[1]) {
    throw new Error("Usage: prr rules check <path>");
  }
  const path = positional[1].replace(/^\//, "");
  const root = await repoRoot(str(flags.repo) ?? process.cwd());
  const rev = str(flags.rev);
  const resolved = await loadRules(root, str(flags.rule), rev ? { rev } : {});
  const lines = [`${path} @ ${root}`];
  lines.push(
    resolved.sources.length > 0 ? `rule files: ${resolved.sources.join(", ")}` : "rule files: none (built-in rules only)"
  );
  for (const glob of backslashGlobs(resolved)) {
    lines.push(`WARNING: ${glob} contains a backslash and will not match; separate directories with "/"`);
  }
  if (isExcludedByRules(path, resolved)) {
    lines.push("excluded: yes \u2014 this path is skipped before review");
    return lines.join("\n");
  }
  const applicable = rulesForPath(path, resolved);
  const minSeverity = minSeverityForPath(path, resolved);
  if (minSeverity) lines.push(`reporting threshold: ${minSeverity} and above`);
  const risk = riskPathsFor(path, resolved);
  if (risk.length > 0) {
    lines.push(
      `risk signals: ${risk.map((entry) => `${entry.label ?? "project"} +${entry.weight} (${entry.path})`).join(", ")}`
    );
  }
  if (applicable.length === 0) {
    lines.push("rules: none \u2014 reviewed against reference/standards.md only");
  } else {
    lines.push("rules:");
    lines.push(...applicable.map((rule) => `  - ${rule}`));
  }
  return lines.join("\n");
}
async function status(flags) {
  const store = await RunStore.open(str(flags.dir));
  const meta = await store.meta();
  const files = await store.readFiles();
  const batches = await store.readBatches();
  const verdicts = await store.readVerdicts();
  const findings = await store.readFindings();
  const reviewable = files.filter((f) => f.decision === "review");
  const reviewablePaths = new Set(reviewable.map((f) => f.path));
  const done = currentVerdicts(files, verdicts);
  const covered = [...reviewablePaths].filter((path) => done.has(path)).length;
  const pending = batches.filter((b) => !b.files.every((f) => done.has(f)));
  const lines = [
    meta.scope === "ado-pr" ? `PR ${meta.prId} \xB7 ${meta.title}` : `${meta.scope} \xB7 ${meta.title}`,
    `source ${meta.sourceSHA.slice(0, 10)} \xB7 run ${meta.runDir}`,
    `coverage ${covered}/${reviewable.length} \xB7 findings ${findings.length}`
  ];
  if (claimsCheckRequired(meta)) {
    const ledger = await store.readClaims();
    lines.push(
      ledger.claims.length > 0 ? `description claims: ${ledger.claims.length} checked` : ledger.none ? "description claims: none checkable" : "description claims: not checked yet (required before finalize)"
    );
  }
  if (pending.length > 0) {
    lines.push(`pending batches: ${pending.map((b) => `b${String(b.id).padStart(2, "0")}`).join(", ")}`);
    lines.push(`next: read ${meta.runDir}/${pending[0].payload}`);
  } else {
    lines.push("all batches reviewed \xB7 next: prr finalize");
  }
  return lines.join("\n");
}
async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { positional, flags } = parseArgs(rest);
  switch (command) {
    case "prepare": {
      const target = positional[0] ?? str(flags.pr);
      const branch = str(flags.branch);
      const workingTree = flags["working-tree"] === true;
      console.log(
        await prepare({
          ...target ? { target } : {},
          ...branch ? { branch } : {},
          workingTree,
          repo: str(flags.repo),
          iteration: num(flags.iteration),
          since: num(flags.since),
          maxFiles: num(flags["max-files"]),
          maxTokens: num(flags["max-tokens"]),
          rule: str(flags.rule),
          reset: flags.reset === true,
          keepUnchanged: flags["keep-unchanged"] === true,
          ...str(flags.depth) ? { depth: str(flags.depth) } : {},
          ...str(flags["intent-file"]) ? { intentFile: str(flags["intent-file"]) } : {}
        })
      );
      return 0;
    }
    case "note": {
      const batch = num(flags.batch);
      if (batch !== void 0 || flags["all-clean"] === true) {
        if (batch === void 0 || flags["all-clean"] !== true) {
          throw new Error("Batch recording requires both --batch <n> and --all-clean.");
        }
        console.log(
          await noteBatch({
            batch,
            allClean: true,
            exceptions: parseVerdictExceptions(str(flags.except)),
            dir: str(flags.dir)
          })
        );
        return 0;
      }
      const file = str(flags.file) ?? positional[0];
      if (!file) throw new Error("`prr note` requires --file <path.json>.");
      console.log(await note({ file, dir: str(flags.dir) }));
      return 0;
    }
    case "finalize": {
      const format = str(flags.format);
      if (format === "result") {
        const store = await RunStore.open(str(flags.dir));
        const saved = await store.readResult();
        if (!saved) throw new Error("No result.json yet. Run `prr finalize` first.");
        console.log(JSON.stringify(saved, null, 2));
        return saved.ok ? 0 : 1;
      }
      const result = await finalize({
        dir: str(flags.dir),
        render: flags.render === true || format !== void 0,
        ...format ? { format } : {}
      });
      console.log(result.output);
      return result.ok ? 0 : 1;
    }
    case "context": {
      const path = str(flags.path);
      if (!path) throw new Error("`prr context` requires --path.");
      const start = num(flags.start);
      const end = num(flags.end);
      const column = num(flags.column);
      console.log(
        await readContext({
          path,
          ...start !== void 0 ? { start } : {},
          ...end !== void 0 ? { end } : {},
          ...column !== void 0 ? { column } : {},
          side: parseSide(str(flags.rev)),
          dir: str(flags.dir)
        })
      );
      return 0;
    }
    case "grep": {
      const pattern = positional[0] ?? str(flags.pattern);
      if (!pattern) throw new Error("`prr grep` requires a pattern.");
      const max = num(flags.max);
      console.log(
        await searchRevision({
          pattern,
          path: str(flags.path),
          regex: flags.regex === true,
          filesOnly: flags["files-only"] === true,
          ...max !== void 0 ? { max } : {},
          side: parseSide(str(flags.rev)),
          dir: str(flags.dir)
        })
      );
      return 0;
    }
    case "diff": {
      const path = str(flags.path) ?? positional[0];
      if (!path) throw new Error("`prr diff` requires --path.");
      console.log(await changedFileDiff({ path, dir: str(flags.dir) }));
      return 0;
    }
    case "rules":
      console.log(await rulesCheck(positional, flags));
      return 0;
    case "exec": {
      if (flags.record !== true) {
        throw new Error("`prr exec` requires --record; validation commands are never implicit.");
      }
      const result = await recordExec({
        command: positional,
        dir: str(flags.dir),
        timeoutSeconds: num(flags.timeout),
        ...str(flags.at) ? { at: str(flags.at) } : {}
      });
      console.log(result.output);
      return result.exitCode;
    }
    case "post": {
      const severity = str(flags["min-severity"]);
      const retractFlag = flags.retract;
      const retract = typeof retractFlag === "string" ? retractFlag.split(",").map((id) => id.trim()).filter(Boolean) : void 0;
      const resolveFlag = flags.resolve;
      const resolve6 = typeof resolveFlag === "string" ? resolveFlag.split(",").map((id) => {
        const n = Number.parseInt(id.trim(), 10);
        if (!Number.isInteger(n) || n <= 0) throw new Error(`Invalid --resolve thread id "${id}".`);
        return n;
      }) : void 0;
      const resolution = str(flags.resolution);
      const outcome = await postWithStatus({
        dir: str(flags.dir),
        minSeverity: severity,
        dryRun: flags["dry-run"] === true,
        summaryFile: str(flags.summary),
        ...retract && retract.length > 0 ? { retract } : {},
        updateSummary: flags["update-summary"] === true,
        includePreExisting: flags["include-pre-existing"] === true,
        ...resolve6 && resolve6.length > 0 ? { resolve: resolve6 } : {},
        ...resolution ? { resolution } : {},
        ...str(flags.message) ? { messageFile: str(flags.message) } : {},
        allowStale: flags["allow-stale"] === true,
        confirmFixed: flags["confirm-fixed"] === true
      });
      console.log(outcome.output);
      return outcome.failures > 0 ? 1 : 0;
    }
    case "status":
      console.log(await status(flags));
      return 0;
    case "eval": {
      const [sub, ...args] = positional;
      if (sub === "setup") {
        if (args.length !== 2) throw new Error("Usage: prr eval setup <case-dir> <target-dir>");
        console.log(await evalSetup(args[0], args[1]));
        return 0;
      }
      if (sub === "score") {
        const format = str(flags.format);
        if (format !== void 0 && format !== "text" && format !== "json") {
          throw new Error("--format must be text or json.");
        }
        const tolerance = num(flags.tolerance);
        console.log(
          await evalScore({
            truth: str(flags.truth),
            dir: str(flags.dir),
            manifest: str(flags.manifest),
            ...tolerance !== void 0 ? { tolerance } : {},
            ...format ? { format } : {}
          })
        );
        return 0;
      }
      throw new Error("Usage: prr eval setup <case-dir> <target-dir> | prr eval score --truth <file>");
    }
    case "--version":
    case "version":
      console.log(TOOL_VERSION);
      return 0;
    default:
      console.log(USAGE);
      return command && command !== "--help" && command !== "help" ? 2 : 0;
  }
}
main().then((code) => {
  process.exitCode = code;
}).catch((err) => {
  console.error(`prr: ${err.message}`);
  process.exitCode = 1;
});
