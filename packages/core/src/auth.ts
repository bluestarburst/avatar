import {
  browserLocalPersistence,
  browserPopupRedirectResolver,
  createUserWithEmailAndPassword,
  deleteUser,
  getRedirectResult,
  getAuth,
  GoogleAuthProvider,
  initializeAuth,
  onAuthStateChanged,
  OAuthProvider,
  sendPasswordResetEmail,
  signInWithRedirect,
  signInWithPopup,
  signInWithCustomToken,
  signInWithCredential,
  signInWithEmailAndPassword,
  signOut,
  type Auth,
  type User,
} from "firebase/auth";
import { getApp, getApps, initializeApp, type FirebaseApp, type FirebaseOptions } from "firebase/app";
import { getFunctions, httpsCallable } from "firebase/functions";
import type { AuthProvider } from "openrtc";
import type {
  AssistantAuthProvider,
  AssistantProviderAuthBridge,
} from "./authProvider.js";
import {
  accountDeviceProfile,
  readAccountEntitlementDenial,
  rememberAccountEntitlementDenial,
  rememberAssistantFunctionsRegion,
} from "./accountEntitlements.js";
export * from "./authProvider.js";
export {
  accountDeviceProfile,
  authorizeAccountCapability,
  hostedAccountPlatform,
  lastAccountEntitlementDenial,
  listAccountDevices,
  readAccountEntitlementDenial,
  registerAccountDevice,
  releaseAccountAutomation,
  releaseAccountMemoryTraces,
  removeAccountDevice,
  reserveAccountAutomation,
  reserveAccountMemoryTraces,
  restoreAccountDevice,
  setAccountDeviceProfile,
  subscribeAccountEntitlementDenial,
  type AccountDeviceList,
  type AccountDeviceView,
  type AccountEntitlementDenial,
  type RemovedAccountDeviceView,
  AccountEntitlementsUnavailable,
} from "./accountEntitlements.js";

export interface AssistantAccount {
  uid: string;
  email: string | null;
  displayName: string | null;
}

export interface AssistantOpenRtcSession {
  account: AssistantAccount;
  principalId: string;
  auth: AuthProvider;
}

export interface AssistantOpenRtcRuntimeAuthPayload {
  userId: string;
  assertion: string;
  providerId?: string;
  expiresAtMs: number;
}

export function assistantOpenRtcSessionFromRuntimeAuth(
  payload: AssistantOpenRtcRuntimeAuthPayload,
): AssistantOpenRtcSession {
  const userId = requireNonEmpty(payload.userId, "OpenRTC user id");
  const assertion = requireNonEmpty(payload.assertion, "OpenRTC identity assertion");
  if (!Number.isFinite(payload.expiresAtMs) || payload.expiresAtMs <= Date.now()) {
    throw new Error("OpenRTC runtime auth is expired.");
  }
  return {
    account: { uid: userId, email: null, displayName: "E2E account" },
    principalId: userId,
    auth: {
      ...(payload.providerId?.trim() ? { providerId: payload.providerId.trim() } : {}),
      getSessionKey: async () => userId,
      getAssertion: async () => assertion,
    },
  };
}

export type AssistantAuthSnapshot =
  | { state: "loading"; account: null; session: null; error: null }
  | { state: "signed-out"; account: null; session: null; error: null }
  | { state: "refreshing"; account: AssistantAccount; session: null; error: null }
  | { state: "ready"; account: AssistantAccount; session: AssistantOpenRtcSession; error: null }
  | { state: "error"; account: AssistantAccount | null; session: null; error: string };

/** Same Firebase principal keeps the OpenRTC session mounted across assertion rebuild. */
export function authKeepsOpenRtcSession(snapshot: AssistantAuthSnapshot, userUid: string): boolean {
  return snapshot.state === "ready"
    && snapshot.session.principalId === userUid
    && snapshot.account.uid === userUid;
}

export interface AssistantAuthController {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => AssistantAuthSnapshot;
  initialize(): Promise<void>;
  signIn(email: string, password: string): Promise<void>;
  signInWithProvider(provider: AssistantAuthProvider): Promise<void>;
  signUp(email: string, password: string): Promise<void>;
  sendPasswordReset(email: string): Promise<void>;
  refreshSession(): Promise<void>;
  signOut(): Promise<void>;
  deleteAccount(): Promise<void>;
}

export interface AssistantFirebaseAuthConfig {
  appFirebase: FirebaseOptions;
  functionsRegion?: string;
  assertionCallableName?: string;
  assertionProviderId?: string;
  providerAuth?: AssistantProviderAuthBridge;
  /**
   * Remembers the signed-in account so a relaunch opens the app at once while
   * Firebase restores its own session. Firebase still decides: a missing user
   * signs out. Defaults to `localStorage`; `null` turns it off.
   */
  accountStorage?: AssistantAccountStorage | null;
}

export type AssistantAccountStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

interface MintOpenRtcAssertionResult {
  assertion: string;
  providerId: string;
  expiresAt: number;
}

const APP_FIREBASE_NAME = "assistant-app-auth";

export class FirebaseAssistantAuthController implements AssistantAuthController {
  private readonly listeners = new Set<() => void>();
  private snapshot: AssistantAuthSnapshot = {
    state: "loading",
    account: null,
    session: null,
    error: null,
  };
  private initializePromise: Promise<void> | null = null;
  private appAuth: Auth | null = null;
  private unsubscribeAuth: (() => void) | null = null;
  private readonly accountKey: string;

  constructor(private readonly config: AssistantFirebaseAuthConfig) {
    this.accountKey = `assistant.auth.account.v1:${String(config.appFirebase.projectId ?? "")}`;
    rememberAssistantFunctionsRegion(config.functionsRegion);
    const remembered = this.rememberedAccount();
    if (remembered) {
      this.snapshot = { state: "ready", account: remembered, session: this.sessionFor(remembered), error: null };
    }
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): AssistantAuthSnapshot => this.snapshot;

  initialize(): Promise<void> {
    if (this.initializePromise) return this.initializePromise;
    this.initializePromise = this.initializeInternal().catch((error: unknown) => {
      // A remembered account is unconfirmed until Firebase starts.
      if (this.snapshot.state === "ready") {
        this.publish({ state: "error", account: this.snapshot.account, session: null, error: describeAuthError(error) });
      }
      throw error;
    });
    return this.initializePromise;
  }

  async signIn(email: string, password: string): Promise<void> {
    await this.initialize();
    await signInWithEmailAndPassword(this.requireAppAuth(), email.trim(), password);
  }

  async signInWithProvider(provider: AssistantAuthProvider): Promise<void> {
    await this.initialize();
    const appAuth = this.requireAppAuth();
    if (this.config.providerAuth) {
      const result = await this.config.providerAuth.authenticate(provider);
      if (result.provider !== provider) {
        throw new Error("Assistant OAuth callback returned the wrong provider.");
      }
      if ("customToken" in result) {
        await signInWithCustomToken(appAuth, result.customToken);
      } else {
        const credential = provider === "google"
          ? GoogleAuthProvider.credential(result.idToken, result.accessToken)
          : new OAuthProvider("apple.com").credential({
              idToken: result.idToken,
              rawNonce: result.nonce,
            });
        await signInWithCredential(appAuth, credential);
      }
      return;
    }
    try {
      await signInWithPopup(appAuth, firebaseProvider(provider));
    } catch (error) {
      if ((error as { code?: string })?.code !== "auth/popup-blocked") throw error;
      await signInWithRedirect(appAuth, firebaseProvider(provider));
    }
  }

  async signUp(email: string, password: string): Promise<void> {
    await this.initialize();
    await createUserWithEmailAndPassword(this.requireAppAuth(), email.trim(), password);
  }

  async sendPasswordReset(email: string): Promise<void> {
    await this.initialize();
    await sendPasswordResetEmail(this.requireAppAuth(), email.trim());
  }

  async refreshSession(): Promise<void> {
    await this.initialize();
    await this.applyAppUser(this.requireAppAuth().currentUser);
  }

  async signOut(): Promise<void> {
    await signOut(this.requireAppAuth());
    this.forgetAccount();
    this.publish({ state: "signed-out", account: null, session: null, error: null });
  }

  async deleteAccount(): Promise<void> {
    const user = this.requireAppAuth().currentUser;
    if (!user) throw new Error("Sign in before deleting the account.");
    try {
      await deleteUser(user);
    } catch (error) {
      if ((error as { code?: string })?.code !== "auth/requires-recent-login") throw error;
      throw new Error("For your security, sign out, sign in again, then delete your account.");
    }
    await this.signOut();
  }

  private async initializeInternal(): Promise<void> {
    const appFirebase = namedFirebaseApp(APP_FIREBASE_NAME, this.config.appFirebase);
    this.appAuth = initializePersistentAuth(appFirebase);
    if (this.config.providerAuth?.consumePendingCallback) {
      const callback = await this.config.providerAuth.consumePendingCallback();
      if (callback) {
        await signInWithCustomToken(this.appAuth, callback.customToken);
      }
    } else {
      await getRedirectResult(this.appAuth);
    }

    await new Promise<void>((resolve) => {
      let initial = true;
      // Token rotation is assertion material refresh, not a principal lifecycle
      // transition. Rebuilding the OpenRTC session here would needlessly restart
      // capability handles on Firebase's routine ID-token refresh cadence.
      this.unsubscribeAuth = onAuthStateChanged(this.appAuth!, (user) => {
        void this.applyAppUser(user);
        if (initial) {
          initial = false;
          resolve();
        }
      });
    });
  }

  private async applyAppUser(user: User | null): Promise<void> {
    if (!user) {
      this.forgetAccount();
      this.publish({ state: "signed-out", account: null, session: null, error: null });
      return;
    }
    const account = accountFromFirebaseUser(user);
    this.rememberAccount(account);
    // Same principal: the mounted session already reads Firebase's current user,
    // so keep it. A new session would restart the mesh owner and stack devices.start.
    const current = this.snapshot;
    if (current.state === "ready" && authKeepsOpenRtcSession(current, user.uid)) {
      if (!sameAccount(current.account, account)) {
        this.publish({ ...current, account, session: { ...current.session, account } });
      }
      return;
    }
    this.publish({ state: "ready", account, session: this.sessionFor(account), error: null });
  }

  /** An OpenRTC session for one principal. It waits for Firebase before minting. */
  private sessionFor(account: AssistantAccount): AssistantOpenRtcSession {
    const currentUser = async () => {
      await this.initialize();
      const current = this.requireAppAuth().currentUser;
      return current?.uid === account.uid ? current : null;
    };
    const auth: AuthProvider = {
      providerId: this.config.assertionProviderId ?? "assistant-firebase",
      getSessionKey: async () => (await currentUser())?.uid ?? null,
      getAssertion: async ({ forceRefresh, deviceId, recoveryReason }) => {
        const current = await currentUser();
        if (!current) return null;
        if (forceRefresh) await current.getIdToken(true);
        const functions = getFunctions(getApp(APP_FIREBASE_NAME), this.config.functionsRegion);
        const mint = httpsCallable<{ deviceId: string; deviceName?: string; platform?: string; recoverDeviceKey?: boolean }, MintOpenRtcAssertionResult>(
          functions,
          this.config.assertionCallableName ?? "mintAssistantOpenRtcAssertion",
        );
        const profile = accountDeviceProfile();
        try {
          const result = await mint({
            deviceId,
            deviceName: profile.name,
            platform: profile.platform,
            ...(recoveryReason === "device-key-rotation" ? { recoverDeviceKey: true } : {}),
          });
          rememberAccountEntitlementDenial(null);
          return requireNonEmpty(result.data.assertion, "OpenRTC identity assertion");
        } catch (error) {
          const denial = readAccountEntitlementDenial(error);
          if (denial) rememberAccountEntitlementDenial(denial);
          throw error;
        }
      },
    };
    return { account, principalId: account.uid, auth };
  }

  private accountStorage(): AssistantAccountStorage | null {
    if (this.config.accountStorage !== undefined) return this.config.accountStorage;
    try {
      return globalThis.localStorage ?? null;
    } catch {
      return null;
    }
  }

  private rememberedAccount(): AssistantAccount | null {
    try {
      const value = JSON.parse(this.accountStorage()?.getItem(this.accountKey) ?? "null") as Partial<AssistantAccount> | null;
      if (!value || typeof value.uid !== "string" || !value.uid) return null;
      return {
        uid: value.uid,
        email: typeof value.email === "string" ? value.email : null,
        displayName: typeof value.displayName === "string" ? value.displayName : null,
      };
    } catch {
      return null;
    }
  }

  private rememberAccount(account: AssistantAccount): void {
    try {
      this.accountStorage()?.setItem(this.accountKey, JSON.stringify(account));
    } catch {
      // Without storage the next launch waits for Firebase, as before.
    }
  }

  private forgetAccount(): void {
    try {
      this.accountStorage()?.removeItem(this.accountKey);
    } catch {
      // Nothing was remembered.
    }
  }

  private requireAppAuth(): Auth {
    if (!this.appAuth) throw new Error("Assistant authentication is not initialized.");
    return this.appAuth;
  }

  private publish(snapshot: AssistantAuthSnapshot): void {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }
}

export function assistantFirebaseAuthConfigFromEnv(
  env: Record<string, string | undefined>,
): AssistantFirebaseAuthConfig | null {
  const appApiKey = env.VITE_ASSISTANT_FIREBASE_API_KEY?.trim();
  const appProjectId = env.VITE_ASSISTANT_FIREBASE_PROJECT_ID?.trim();
  const appId = env.VITE_ASSISTANT_FIREBASE_APP_ID?.trim();
  if (!appApiKey || !appProjectId || !appId) {
    return null;
  }
  return {
    appFirebase: {
      apiKey: appApiKey,
      authDomain: env.VITE_ASSISTANT_FIREBASE_AUTH_DOMAIN?.trim()
        || `${appProjectId}.firebaseapp.com`,
      projectId: appProjectId,
      appId,
    },
    functionsRegion: env.VITE_ASSISTANT_FIREBASE_FUNCTIONS_REGION?.trim() || undefined,
    assertionProviderId: env.VITE_ASSISTANT_OPENRTC_ASSERTION_PROVIDER_ID?.trim()
      || "assistant-firebase",
  };
}

function namedFirebaseApp(name: string, options: FirebaseOptions): FirebaseApp {
  return getApps().find((app) => app.name === name) ?? initializeApp(options, name);
}

function initializePersistentAuth(app: FirebaseApp): Auth {
  try {
    return initializeAuth(app, {
      persistence: browserLocalPersistence,
      ...(!("__TAURI_INTERNALS__" in globalThis) ? { popupRedirectResolver: browserPopupRedirectResolver } : {}),
    });
  } catch {
    return getAuth(app);
  }
}

function sameAccount(a: AssistantAccount, b: AssistantAccount): boolean {
  return a.uid === b.uid && a.email === b.email && a.displayName === b.displayName;
}

function accountFromFirebaseUser(user: User): AssistantAccount {
  return {
    uid: user.uid,
    email: user.email,
    displayName: user.displayName,
  };
}

function firebaseProvider(provider: AssistantAuthProvider): GoogleAuthProvider | OAuthProvider {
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

function requireNonEmpty(value: string, label: string): string {
  const normalized = value?.trim();
  if (!normalized) throw new Error(`${label} is missing.`);
  return normalized;
}

function describeAuthError(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) {
    const code = String((error as { code?: unknown }).code ?? "");
    if (code === "auth/invalid-credential") return "The email or password is incorrect.";
    if (code === "auth/email-already-in-use") return "An account already uses that email.";
    if (code === "auth/weak-password") return "Use a password with at least six characters.";
    if (code === "auth/network-request-failed") return "Authentication is offline. Try again when connected.";
  }
  return error instanceof Error ? error.message : "Authentication failed.";
}
