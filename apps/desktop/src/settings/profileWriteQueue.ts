let tail: Promise<unknown> = Promise.resolve();

/**
 * Run this computer's Hermes profile writes one at a time. A write that arrives
 * while another is in flight starts as soon as that one finishes. `write` must
 * not queue another write, or it waits on itself.
 */
export function queueProfileWrite<T>(write: () => Promise<T>): Promise<T> {
  const run = tail.then(write);
  tail = run.catch(() => undefined);
  return run;
}
