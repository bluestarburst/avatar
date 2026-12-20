import type { AssistantOpenRtcSession } from "@assistant/core/auth";

/** Public metadata only. This observer cannot obtain assertions or control owners. */
export interface DesktopOwnerObservation {
  version: 1;
  account: {
    subjectSHA256: string | null;
    principalMatchesAccount: boolean;
    matchesExpectedEmail: boolean | null;
  };
  deviceCapabilities: {
    state: "unconfigured" | "starting" | "started" | "failed";
    failureCode: string | null;
    httpStatus: number | null;
  };
}

export interface DesktopOwnerObserver {
  expectedAccountEmail?: string;
  onObservation: (observation: DesktopOwnerObservation) => void;
}

export function ownerStartupFailure(error: unknown): { code: string; httpStatus: number | null } {
  const code = error && typeof error === "object" && "code" in error
    && typeof error.code === "string"
    && /^openrtc-start-(runtime-construction|capability-activation|device-watch)$/u.test(error.code)
    ? error.code : "openrtc-start-unclassified";
  let httpStatus: number | null = null;
  let current = error;
  for (let depth = 0; depth < 3 && current; depth++) {
    const message = current instanceof Error ? current.message : "";
    const match = /\bHTTP ([1-5]\d{2})\b/u.exec(message);
    if (match) { httpStatus = Number(match[1]); break; }
    current = typeof current === "object" && "cause" in current ? current.cause : undefined;
  }
  return { code, httpStatus };
}

export async function observeAccountMetadata(
  session: Pick<AssistantOpenRtcSession, "account" | "principalId">,
  expectedEmail?: string,
): Promise<DesktopOwnerObservation["account"]> {
  let subjectSHA256: string | null = null;
  try {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(session.account.uid));
    subjectSHA256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  } catch { /* Missing digest support does not affect the existing auth owner. */ }
  return {
    subjectSHA256,
    principalMatchesAccount: session.principalId === session.account.uid,
    matchesExpectedEmail: expectedEmail === undefined ? null
      : session.account.email?.trim().toLowerCase() === expectedEmail.trim().toLowerCase(),
  };
}

/** Startup evidence is valid only for the host generation and subject that produced it. */
export function observeDeviceCapabilities(
  host: object | null,
  principalId: string,
  owner: { host: object | null; principalId: string | undefined } | null,
  startup: { host: object; state: "starting" | "started" | "failed"; failure: ReturnType<typeof ownerStartupFailure> | null } | null,
): DesktopOwnerObservation["deviceCapabilities"] {
  if (!host || owner?.host !== host || owner.principalId !== principalId) {
    return { state: "unconfigured", failureCode: null, httpStatus: null };
  }
  const evidence = startup?.host === host ? startup : null;
  return { state: evidence?.state ?? "starting", failureCode: evidence?.failure?.code ?? null,
    httpStatus: evidence?.failure?.httpStatus ?? null };
}
