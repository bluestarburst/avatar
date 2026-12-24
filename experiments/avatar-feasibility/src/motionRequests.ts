/** Requests this close together were made in one go ("show me some animations"), so they play in turn. */
const TOGETHER_SECONDS = 3;
const MOST_WAITING = 8;

/** Motions someone asked for. A later request replaces an earlier one, unless both came in one go. */
export function createMotionRequests<T>() {
  let waiting: T[] = [], askedAt = -Infinity;
  return {
    /** The request to start now, or undefined when it waits for the one before it. */
    ask(request: T, now: number, busy: boolean): T | undefined {
      const together = busy && now - askedAt < TOGETHER_SECONDS;
      askedAt = now;
      if (!together) { waiting = []; return request; }
      if (waiting.length < MOST_WAITING) waiting.push(request);
      return undefined;
    },
    next: () => waiting.shift(),
    clear() { waiting = []; askedAt = -Infinity; },
  };
}
