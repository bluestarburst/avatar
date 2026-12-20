import { spawn } from "node:child_process";

const DEFAULT_OUTPUT_LIMIT_BYTES = 512 * 1024;

export async function runBoundedChecks({
  checks,
  cwd,
  prefix,
  concurrency = 2,
  outputLimitBytes = DEFAULT_OUTPUT_LIMIT_BYTES,
}) {
  const startedAt = performance.now();
  const pending = [...checks];
  const running = new Set();
  const children = new Set();
  let firstFailure;

  const stopChildren = () => {
    for (const child of children) {
      child.kill("SIGTERM");
    }
  };
  process.once("SIGINT", stopChildren);
  process.once("SIGTERM", stopChildren);

  const launch = async (check) => {
    const checkStartedAt = performance.now();
    const result = await runCaptured(check, cwd, outputLimitBytes, children);
    const seconds = ((performance.now() - checkStartedAt) / 1_000).toFixed(1);
    if (result.code !== 0) {
      const failure = new Error(
        `${check.label} failed with ${result.signal ?? result.code}`,
      );
      failure.output = result.output;
      throw failure;
    }
    console.log(`[${prefix}] ${check.label}: ${seconds}s`);
  };

  try {
    while (pending.length > 0 || running.size > 0) {
      while (!firstFailure && pending.length > 0 && running.size < concurrency) {
        const check = pending.shift();
        const promise = launch(check)
          .catch((error) => {
            firstFailure ??= error;
          })
          .finally(() => running.delete(promise));
        running.add(promise);
      }
      if (running.size > 0) {
        await Promise.race(running);
      }
      if (firstFailure) {
        stopChildren();
        await Promise.allSettled(running);
        if (firstFailure.output) {
          process.stderr.write(`${firstFailure.output}\n`);
        }
        throw firstFailure;
      }
    }
  } finally {
    process.removeListener("SIGINT", stopChildren);
    process.removeListener("SIGTERM", stopChildren);
  }

  const totalSeconds = ((performance.now() - startedAt) / 1_000).toFixed(1);
  console.log(`[${prefix}] all deterministic checks passed in ${totalSeconds}s`);
}

function runCaptured(check, cwd, outputLimitBytes, children) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(check.command, check.args, {
      cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.add(child);
    let output = "";
    let truncated = false;
    const append = (chunk) => {
      if (truncated) return;
      output += chunk.toString();
      if (Buffer.byteLength(output) > outputLimitBytes) {
        output = output.slice(-outputLimitBytes);
        truncated = true;
      }
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.once("error", rejectPromise);
    child.once("exit", (code, signal) => {
      children.delete(child);
      resolvePromise({
        code,
        signal,
        output: truncated
          ? `[earlier output truncated]\n${output}`
          : output.trimEnd(),
      });
    });
  });
}
