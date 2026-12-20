/**
 * Shares one in-flight attempt and keeps the first success, but forgets a
 * failure so the next caller starts a fresh attempt. Startup work that can
 * lose a transient race (for example Hermes setup still owning its lock) must
 * not stay rejected for the rest of the process.
 */
export function retryUntilReady<T>(attempt: () => Promise<T>): () => Promise<T> {
  let current: Promise<T> | undefined;
  return () => {
    if (!current) {
      const next = Promise.resolve().then(attempt);
      current = next;
      next.catch(() => {
        if (current === next) current = undefined;
      });
    }
    return current;
  };
}
