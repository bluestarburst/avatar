type ServiceRefusal = { code: string; requestId?: string };

const DEFAULT_RATE_LIMIT_RETRY_AFTER_MS = 60_000;
const MAX_RATE_LIMIT_RETRY_AFTER_MS = 60 * 60 * 1000;

/** OpenRTC's own verdict that repeating the same request cannot succeed. */
function serviceRefusal(error: unknown): ServiceRefusal | undefined {
  const seen = new Set<unknown>();
  let current = error;
  for (let depth = 0; depth < 6 && current != null && typeof current === "object" && !seen.has(current); depth += 1) {
    seen.add(current);
    const record = current as Record<string, unknown>;
    if (record.retryable === false && typeof record.code === "string" && /^[a-z0-9/_-]{1,64}$/u.test(record.code)) {
      const requestId = typeof record.requestId === "string" && /^[A-Za-z0-9._:-]{1,128}$/u.test(record.requestId)
        ? record.requestId : undefined;
      return { code: record.code, requestId };
    }
    current = record.cause;
  }
  return undefined;
}

function walkErrorChain(error: unknown, visit: (record: Record<string, unknown> | undefined, message: string) => void): void {
  const seen = new Set<unknown>();
  let current = error;
  for (let depth = 0; depth < 6 && current != null && !seen.has(current); depth += 1) {
    seen.add(current);
    const record = typeof current === "object" ? current as Record<string, unknown> : undefined;
    const message = typeof current === "string" ? current
      : typeof record?.message === "string" ? record.message : "";
    visit(record, message);
    current = record?.cause;
  }
}

function isRateLimited(error: unknown): boolean {
  let rateLimited = false;
  walkErrorChain(error, (record, message) => {
    rateLimited ||= record?.code === "coordination/rate-limited"
      || (typeof record?.code === "string" && /rate-limited$/u.test(record.code))
      || record?.status === 429
      || record?.statusCode === 429
      || /\bHTTP(?: error| status)?:?\s*429\b|\b429 Too Many Requests\b/iu.test(message);
  });
  return rateLimited;
}

function parseRetryAfterMs(error: unknown, now: number): number | undefined {
  let retryAfterMs: number | undefined;
  walkErrorChain(error, (record) => {
    if (retryAfterMs != null || !record) return;
    if (typeof record.retryAfterMs === "number" && Number.isFinite(record.retryAfterMs) && record.retryAfterMs >= 0) {
      retryAfterMs = record.retryAfterMs;
      return;
    }
    if (typeof record.retryAfter === "number" && Number.isFinite(record.retryAfter) && record.retryAfter >= 0) {
      // OpenRTC may publish seconds (Retry-After) or milliseconds.
      retryAfterMs = record.retryAfter <= 3_600 ? record.retryAfter * 1_000 : record.retryAfter;
      return;
    }
    if (typeof record.retryAfter === "string" && /^\d+$/u.test(record.retryAfter)) {
      retryAfterMs = Number(record.retryAfter) * 1_000;
      return;
    }
    if (typeof record.resetAt === "number" && Number.isFinite(record.resetAt)) {
      retryAfterMs = Math.max(0, record.resetAt - now);
    }
  });
  return retryAfterMs;
}

/** False only when OpenRTC says so; unknown failures keep the manual retry. */
export function openRtcStartupRetryable(error: unknown): boolean {
  return !serviceRefusal(error);
}

/**
 * OpenRTC's minimum wait before another explicit capability activation may
 * succeed after a rate limit. Presentation only — never schedules remesh.
 */
export function openRtcStartupRetryAfterMs(error: unknown, now = Date.now()): number | undefined {
  if (!isRateLimited(error)) return undefined;
  const metadata = parseRetryAfterMs(error, now);
  const wait = metadata == null ? DEFAULT_RATE_LIMIT_RETRY_AFTER_MS : metadata;
  return Math.min(Math.max(wait, DEFAULT_RATE_LIMIT_RETRY_AFTER_MS), MAX_RATE_LIMIT_RETRY_AFTER_MS);
}

/** Epoch when a manual Retry may be offered after a rate-limited startup failure. */
export function openRtcStartupRetryAllowedAtMs(error: unknown, now = Date.now()): number | undefined {
  const after = openRtcStartupRetryAfterMs(error, now);
  return after == null ? undefined : now + after;
}

/** Presentation only. OpenRTC owns admission, waits and recovery. */
export function openRtcStartupFailureMessage(error: unknown): string | undefined {
  const refusal = serviceRefusal(error);
  // A request ID marks a verdict from the OpenRTC service rather than this device.
  if (refusal && (refusal.requestId || refusal.code === "provider-safety-paused")) {
    const subject = refusal.code === "provider-safety-paused"
      ? "OpenRTC paused hosted work for this account" : "OpenRTC refused device sync";
    const support = refusal.requestId
      ? `Contact OpenRTC support with request ID ${refusal.requestId}.` : "Contact OpenRTC support.";
    return `${subject} (${refusal.code}). ${support}`;
  }
  let admissionRejected = false;
  let rateLimited = false;
  let signInAgain = false;
  walkErrorChain(error, (record, message) => {
    if (/sign in again to authorize device credential recovery/iu.test(message)) {
      signInAgain = true;
    }
    // HTTP 402 alone does not prove exhausted credit. It may be an app cap,
    // allocation or another admission condition; never infer a charge.
    admissionRejected ||= record?.status === 402 || record?.statusCode === 402
      || /\bHTTP(?: error| status)?:?\s*402\b|\b402 Payment Required\b/iu.test(message);
    // The platform meters physical connection attempts per device. A 429 or
    // coordination/rate-limited refusal is temporary, not an admission denial.
    rateLimited ||= record?.code === "coordination/rate-limited"
      || (typeof record?.code === "string" && /rate-limited$/u.test(record.code))
      || record?.status === 429
      || record?.statusCode === 429
      || /\bHTTP(?: error| status)?:?\s*429\b|\b429 Too Many Requests\b/iu.test(message);
  });
  if (signInAgain) return "Sign in again to reconnect this device.";
  if (rateLimited) {
    return "OpenRTC is temporarily limiting connection attempts from this device. Device sync starts again after a short wait; keep Assistant open or reopen it later.";
  }
  return admissionRejected
    ? "OpenRTC rejected device sync access (HTTP 402). Check Assistant’s service admission and budget in the developer portal."
    : undefined;
}
