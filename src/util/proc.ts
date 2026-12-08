import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Raised when an external process exits non-zero. */
export class ProcError extends Error {
  readonly stderr: string;
  readonly code: number | null;

  constructor(message: string, stderr: string, code: number | null) {
    super(message);
    this.stderr = stderr;
    this.code = code;
  }
}

export interface RunOptions {
  cwd?: string;
  /** Extra environment entries merged over process.env. */
  env?: Record<string, string>;
  /** 64 MiB by default: git diffs of large pull requests overflow the node default. */
  maxBuffer?: number;
  /** Return an empty string instead of throwing when the process fails. */
  allowFailure?: boolean;
  /**
   * Exit codes that mean success for this command.
   *
   * `git diff --no-index` exits 1 to report that the files differ, which is the
   * answer being asked for; without this the output would be discarded as a
   * failure and an added file would silently produce an empty diff.
   */
  okExitCodes?: number[];
  /**
   * Values that must never appear in an error message, such as a credential
   * passed in argv. The failure message repeats the full command line, and it
   * is printed to the terminal and to whatever log captures it.
   */
  secrets?: string[];
}

const REDACTED = "***";

/**
 * Removes credentials from text shown to the user.
 *
 * Every listed secret is replaced, and an `Authorization:` header value is
 * replaced even when the caller did not list it, so a credential added to a
 * command line later cannot leak through a failure message.
 */
export function redact(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join(REDACTED);
  }
  return out.replace(/(Authorization:\s*(?:[A-Za-z]+\s+)?)(?!\*\*\*)\S+/gi, `$1${REDACTED}`);
}

/** Builds the error for a failed process with every credential removed. */
function procError(
  cmd: string,
  args: string[],
  stderr: string,
  fallback: string,
  code: number | null,
  secrets: readonly string[] | undefined,
): ProcError {
  const safeStderr = redact(stderr, secrets);
  return new ProcError(
    redact(`${cmd} ${args.join(" ")} failed: ${safeStderr || fallback}`, secrets),
    safeStderr,
    code,
  );
}

/** Runs a command and returns trimmed stdout. */
export async function run(
  cmd: string,
  args: string[],
  opts: RunOptions = {},
): Promise<string> {
  try {
    const { stdout } = await execFileAsync(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ? { ...process.env, ...opts.env } : process.env,
      maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024,
      encoding: "utf8",
    });
    return stdout.trimEnd();
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string; stdout?: string; code?: number };
    const code = typeof e.code === "number" ? e.code : null;
    if (code !== null && opts.okExitCodes?.includes(code)) {
      return (e.stdout ?? "").toString().trimEnd();
    }
    if (opts.allowFailure) return "";
    const stderr = (e.stderr ?? "").toString().trim();
    throw procError(cmd, args, stderr, e.message, code, opts.secrets);
  }
}

/**
 * Runs a command and returns raw stdout bytes.
 *
 * For content that must be copied byte for byte, such as a blob that may be
 * binary or carry a particular line ending: decoding it as UTF-8 and writing it
 * back would not round-trip.
 */
export async function runBytes(
  cmd: string,
  args: string[],
  opts: RunOptions = {},
): Promise<Buffer> {
  try {
    const { stdout } = await execFileAsync(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ? { ...process.env, ...opts.env } : process.env,
      maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024,
      encoding: "buffer",
    });
    return stdout;
  } catch (err) {
    if (opts.allowFailure) return Buffer.alloc(0);
    const e = err as NodeJS.ErrnoException & { stderr?: Buffer; code?: number };
    const stderr = (e.stderr ?? "").toString().trim();
    throw procError(
      cmd,
      args,
      stderr,
      e.message,
      typeof e.code === "number" ? e.code : null,
      opts.secrets,
    );
  }
}

/** Reports whether a command exists on PATH. */
export async function exists(cmd: string): Promise<boolean> {
  const probe = process.platform === "win32" ? "where" : "which";
  try {
    await execFileAsync(probe, [cmd]);
    return true;
  } catch {
    return false;
  }
}
