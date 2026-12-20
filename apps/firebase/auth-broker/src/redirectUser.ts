import type { User } from "firebase/auth";
import type { AssistantProviderAuthRequest } from "@assistant/core/auth";

export function isRedirectStateUnavailable(error: unknown): boolean {
  const candidate = error as { code?: unknown; message?: unknown };
  return candidate?.code === "auth/missing-initial-state"
    || (typeof candidate?.message === "string"
      && /missing initial state|sessionStorage is inaccessible|storage-partitioned browser/i.test(candidate.message));
}

export function resolveHostedRedirectUser(
  request: AssistantProviderAuthRequest,
  savedRequest: string | null,
  currentRequest: string,
  redirectUser: User | null,
  restoredUser: User | null,
): User | null {
  const user = redirectUser ?? (savedRequest ? restoredUser : null);
  if (!user) return null;
  if (savedRequest !== currentRequest) {
    throw new Error("This sign-in response no longer matches the Avatar request.");
  }
  const providerId = request.provider === "google" ? "google.com" : "apple.com";
  if (!user.providerData.some((profile) => profile.providerId === providerId)) {
    throw new Error("This sign-in response came from a different provider.");
  }
  return user;
}
