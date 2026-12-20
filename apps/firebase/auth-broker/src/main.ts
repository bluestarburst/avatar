import "./styles.css";
import { initializeApp, type FirebaseOptions } from "firebase/app";
import {
  browserSessionPersistence,
  getAuth,
  getRedirectResult,
  GoogleAuthProvider,
  OAuthProvider,
  onAuthStateChanged,
  setPersistence,
  signInWithRedirect,
  signOut,
  type Auth,
  type AuthProvider,
  type User,
} from "firebase/auth";
import { getFunctions, httpsCallable } from "firebase/functions";
import { isRedirectStateUnavailable, resolveHostedRedirectUser } from "./redirectUser";
import {
  canonicalAssistantAuthBrokerUrl,
  createAssistantProviderCallbackUrl,
  parseAssistantProviderAuthRequest,
  type AssistantAuthProvider,
  type AssistantProviderAuthRequest,
} from "@assistant/core/auth";

const REDIRECT_REQUEST_KEY = "assistant.oauth.redirect.request.v1";
const REDIRECT_RESULT_TIMEOUT_MS = 10_000;
const title = requireElement("title");
const status = requireElement("status");
const returnLink = document.querySelector<HTMLAnchorElement>("#return-link");

void run().catch((error) => {
  title.textContent = "Sign-in could not finish";
  status.textContent = error instanceof Error
    ? error.message
    : "Return to Avatar and try again.";
});

async function run(): Promise<void> {
  const request = parseAssistantProviderAuthRequest(window.location.href);
  document.documentElement.dataset.theme = request.theme;
  const firebaseConfig = await loadFirebaseConfig();
  const canonicalUrl = canonicalAssistantAuthBrokerUrl(window.location.href, firebaseConfig.projectId!);
  if (canonicalUrl) {
    window.location.replace(canonicalUrl);
    return;
  }
  if (window.location.protocol === "https:" && firebaseConfig.authDomain !== window.location.hostname) {
    throw new Error("Avatar hosted sign-in domain does not match its Firebase redirect helper.");
  }
  const app = initializeApp(firebaseConfig, "assistant-hosted-oauth");
  const auth = getAuth(app);

  const serialized = JSON.stringify(request);
  const saved = sessionStorage.getItem(REDIRECT_REQUEST_KEY);
  let result: Awaited<ReturnType<typeof getRedirectResult>> = null;
  try {
    result = await withTimeout(getRedirectResult(auth), REDIRECT_RESULT_TIMEOUT_MS);
  } catch (error) {
    if (!(error instanceof RedirectResultTimeoutError) && !isRedirectStateUnavailable(error)) {
      throw error;
    }
  }
  // Firebase may restore the user while returning no redirect result. The
  // pending request and signed-out start below fence this fallback to this
  // exact provider attempt.
  const restoredUser = saved && !result?.user ? await waitForRestoredUser(auth) : null;
  let user: User | null;
  try {
    user = resolveHostedRedirectUser(
      request,
      saved,
      serialized,
      result?.user ?? null,
      restoredUser,
    );
  } catch (error) {
    await signOut(auth).catch(() => undefined);
    throw error;
  }

  if (user) {
    await finish(request, user, app);
    return;
  }

  if (saved) {
    sessionStorage.removeItem(REDIRECT_REQUEST_KEY);
    await signOut(auth).catch(() => undefined);
    throw new Error("The provider response could not be verified. No second login was started.");
  }

  await setPersistence(auth, browserSessionPersistence);
  await signOut(auth).catch(() => undefined);
  sessionStorage.setItem(REDIRECT_REQUEST_KEY, serialized);
  title.textContent = `Continue with ${request.provider === "apple" ? "Apple" : "Google"}`;
  status.textContent = "You will return to Avatar after signing in.";
  await signInWithRedirect(auth, providerFor(request.provider));
}

class RedirectResultTimeoutError extends Error {}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: number | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(new RedirectResultTimeoutError()), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) window.clearTimeout(timer);
  }
}

async function waitForRestoredUser(auth: Auth): Promise<User | null> {
  if (auth.currentUser) return auth.currentUser;
  await withTimeout(auth.authStateReady(), 2_500).catch(() => undefined);
  if (auth.currentUser) return auth.currentUser;
  return await new Promise((resolve) => {
    let settled = false;
    let unsubscribe: (() => void) | undefined;
    const finish = (user: User | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      unsubscribe?.();
      resolve(user);
    };
    const timer = window.setTimeout(() => finish(null), 2_500);
    unsubscribe = onAuthStateChanged(auth, finish, () => finish(null));
    if (settled) unsubscribe();
  });
}

async function finish(
  request: AssistantProviderAuthRequest,
  user: User,
  app: ReturnType<typeof initializeApp>,
): Promise<void> {
  title.textContent = "Finishing sign-in";
  status.textContent = "Returning to Avatar…";
  const mint = httpsCallable<Record<string, never>, { customToken: string }>(
    getFunctions(app, import.meta.env.VITE_ASSISTANT_FIREBASE_FUNCTIONS_REGION || undefined),
    "mintAssistantSessionToken",
  );
  const response = await mint({});
  const callback = createAssistantProviderCallbackUrl(request, response.data.customToken);
  sessionStorage.removeItem(REDIRECT_REQUEST_KEY);
  await signOut(getAuth(app)).catch(() => undefined);
  if (returnLink) {
    returnLink.href = callback;
    returnLink.hidden = false;
  }
  window.location.replace(callback);
}

function providerFor(provider: AssistantAuthProvider): AuthProvider {
  if (provider === "google") {
    const google = new GoogleAuthProvider();
    google.addScope("email");
    google.addScope("profile");
    google.setCustomParameters({ prompt: "select_account" });
    return google;
  }
  const apple = new OAuthProvider("apple.com");
  apple.addScope("email");
  apple.addScope("name");
  return apple;
}

async function loadFirebaseConfig(): Promise<FirebaseOptions> {
  const response = await fetch("/__/firebase/init.json", {
    cache: "no-store",
    credentials: "same-origin",
  });
  if (!response.ok) {
    const fallback = {
      apiKey: import.meta.env.VITE_ASSISTANT_FIREBASE_API_KEY,
      authDomain: import.meta.env.VITE_ASSISTANT_FIREBASE_AUTH_DOMAIN,
      projectId: import.meta.env.VITE_ASSISTANT_FIREBASE_PROJECT_ID,
      appId: import.meta.env.VITE_ASSISTANT_FIREBASE_APP_ID,
    };
    if (!fallback.apiKey || !fallback.projectId || !fallback.appId) {
      throw new Error("Avatar hosted sign-in is not configured.");
    }
    return fallback;
  }
  return await response.json() as FirebaseOptions;
}

function requireElement(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing hosted auth element: ${id}`);
  return element;
}
