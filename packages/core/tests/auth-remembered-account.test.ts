import { beforeEach, describe, expect, it, vi } from "vitest";

const firebase = vi.hoisted(() => ({
  currentUser: null as null | { uid: string; email: string | null; displayName: string | null; getIdToken: () => Promise<string> },
  authStateListener: undefined as undefined | ((user: unknown) => void),
  mint: vi.fn(async () => ({ data: { assertion: "minted-assertion", providerId: "assistant-firebase", expiresAt: 0 } })),
}));

vi.mock("firebase/app", () => ({
  getApps: () => [],
  getApp: () => ({}),
  initializeApp: () => ({}),
}));
vi.mock("firebase/functions", () => ({
  getFunctions: () => ({}),
  httpsCallable: () => firebase.mint,
}));
vi.mock("firebase/auth", () => ({
  browserLocalPersistence: {},
  browserPopupRedirectResolver: {},
  initializeAuth: () => ({ get currentUser() { return firebase.currentUser; } }),
  getAuth: () => ({ get currentUser() { return firebase.currentUser; } }),
  getRedirectResult: async () => null,
  onAuthStateChanged: (_auth: unknown, listener: (user: unknown) => void) => {
    firebase.authStateListener = listener;
    return () => undefined;
  },
  signOut: async () => { firebase.currentUser = null; },
  deleteUser: async () => { throw Object.assign(new Error("Firebase: Error"), { code: "auth/requires-recent-login" }); },
  GoogleAuthProvider: class {},
  OAuthProvider: class {},
}));

import { FirebaseAssistantAuthController } from "../src/auth.js";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

const config = (accountStorage: ReturnType<typeof memoryStorage>) => ({
  appFirebase: { apiKey: "key", projectId: "avatar-test", appId: "app" },
  accountStorage,
});
/** Firebase registers its listener after its own async startup. */
async function firebaseRestores(restored: unknown) {
  await vi.waitFor(() => expect(firebase.authStateListener).toBeDefined());
  firebase.authStateListener!(restored);
}
const account = { uid: "user-1", email: "me@example.com", displayName: "Me" };
const user = { ...account, getIdToken: async () => "token" };

describe("FirebaseAssistantAuthController remembered account", () => {
  beforeEach(() => {
    firebase.currentUser = null;
    firebase.authStateListener = undefined;
    firebase.mint.mockClear();
  });

  it("starts signed in from the remembered account and mints only once Firebase restores the user", async () => {
    const storage = memoryStorage();
    storage.setItem("assistant.auth.account.v1:avatar-test", JSON.stringify(account));
    const controller = new FirebaseAssistantAuthController(config(storage));

    const first = controller.getSnapshot();
    expect(first).toMatchObject({ state: "ready", account, session: { principalId: "user-1" } });
    if (first.state !== "ready") throw new Error("expected a ready session");

    const assertion = first.session.auth.getAssertion({ audience: "openrtc", forceRefresh: false, deviceId: "phone" });
    firebase.currentUser = user;
    await firebaseRestores(user);
    await expect(assertion).resolves.toBe("minted-assertion");
    // The same principal keeps the mounted session, so OpenRTC is not restarted.
    expect(controller.getSnapshot()).toBe(first);
  });

  it("explains how to finish deleting an account after an old sign-in", async () => {
    const controller = new FirebaseAssistantAuthController(config(memoryStorage()));
    const started = controller.initialize();
    firebase.currentUser = user;
    await firebaseRestores(user);
    await started;
    await expect(controller.deleteAccount()).rejects.toThrow("sign out, sign in again");
    expect(controller.getSnapshot().state).toBe("ready");
  });

  it("signs out and forgets the account when Firebase has no user", async () => {
    const storage = memoryStorage();
    storage.setItem("assistant.auth.account.v1:avatar-test", JSON.stringify(account));
    const controller = new FirebaseAssistantAuthController(config(storage));
    const ready = controller.getSnapshot();
    if (ready.state !== "ready") throw new Error("expected a ready session");

    const assertion = ready.session.auth.getAssertion({ audience: "openrtc", forceRefresh: false, deviceId: "phone" });
    await firebaseRestores(null);
    await expect(assertion).resolves.toBeNull();
    expect(controller.getSnapshot().state).toBe("signed-out");
    expect(storage.values.size).toBe(0);
    expect(firebase.mint).not.toHaveBeenCalled();
  });

  it("waits for Firebase on a first launch and remembers the account it restores", async () => {
    const storage = memoryStorage();
    const controller = new FirebaseAssistantAuthController(config(storage));
    expect(controller.getSnapshot().state).toBe("loading");

    const started = controller.initialize();
    firebase.currentUser = user;
    await firebaseRestores(user);
    await started;
    expect(controller.getSnapshot()).toMatchObject({ state: "ready", account });
    expect(JSON.parse(storage.getItem("assistant.auth.account.v1:avatar-test")!)).toEqual(account);

    await controller.signOut();
    expect(storage.values.size).toBe(0);
  });
});
