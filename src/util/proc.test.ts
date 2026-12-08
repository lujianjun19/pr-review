import { test } from "node:test";
import assert from "node:assert/strict";
import { ProcError, redact, run, runBytes } from "./proc.ts";

// Synthetic credential; never a real token.
const SECRET = "Bearer synthetic-credential-0000"; // public-safety: allow

test("a failed command never repeats a listed secret from its arguments", async () => {
  const args = ["-e", "process.exit(3)", `--header=Authorization: ${SECRET}`];
  for (const runner of [run, runBytes]) {
    await assert.rejects(
      () => runner(process.execPath, args, { secrets: [SECRET] }),
      (err: unknown) => {
        assert.ok(err instanceof ProcError);
        assert.doesNotMatch(err.message, /synthetic-credential/);
        assert.match(err.message, /Authorization: \*\*\*/);
        return true;
      },
    );
  }
});

test("a secret echoed on stderr is removed from the message and the stderr field", async () => {
  const script = `process.stderr.write(${JSON.stringify(`rejected ${SECRET}`)}); process.exit(2)`;
  await assert.rejects(
    () => run(process.execPath, ["-e", script], { secrets: [SECRET] }),
    (err: unknown) => {
      assert.ok(err instanceof ProcError);
      assert.doesNotMatch(err.message, /synthetic-credential/);
      assert.doesNotMatch(err.stderr, /synthetic-credential/);
      return true;
    },
  );
});

test("an Authorization header value is redacted even when the caller did not list it", () => {
  const text = `git -c http.extraHeader=Authorization: ${SECRET} fetch https://example.test/repo failed: reset`;
  const safe = redact(text);
  assert.doesNotMatch(safe, /synthetic-credential/);
  assert.match(safe, /Authorization: Bearer \*\*\* fetch https:\/\/example\.test\/repo failed: reset/);
  assert.equal(redact("Authorization: Basic abc123=="), "Authorization: Basic ***");
  assert.equal(redact("no credentials here"), "no credentials here");
});
