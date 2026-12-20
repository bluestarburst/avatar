import * as React from "react";
import { LogOut, Trash2, UserRound } from "lucide-react";
import type { AssistantAuthProvider } from "@assistant/core/auth";
import { ActionPopover, Button, Input } from "./components.js";
import { SettingsRow, SettingsSection } from "./settings.js";

type Account = { uid: string; email: string | null; displayName: string | null };
type AuthSnapshot<Session> =
  | { state: "loading"; account: null; session: null; error: null }
  | { state: "signed-out"; account: null; session: null; error: null }
  | { state: "refreshing"; account: Account; session: null; error: null }
  | { state: "ready"; account: Account; session: Session; error: null }
  | { state: "error"; account: Account | null; session: null; error: string };

export interface AccountGateController<Session> {
  subscribe(listener: () => void): () => void;
  getSnapshot(): AuthSnapshot<Session>;
  initialize(): Promise<void>;
  signIn(email: string, password: string): Promise<void>;
  signInWithProvider(provider: AssistantAuthProvider): Promise<void>;
  signUp(email: string, password: string): Promise<void>;
  sendPasswordReset(email: string): Promise<void>;
  refreshSession(): Promise<void>;
  signOut(): Promise<void>;
  deleteAccount(): Promise<void>;
}

export function AccountGate<Session>({
  controller,
  children,
  accountControlPlacement = "floating",
  accountControlPresentation = "popover",
  accountControlTriggerClassName,
  accountControlLabel,
  signedOutHeader,
  renderSignedOut,
  renderLocal,
}: {
  controller: AccountGateController<Session>;
  children(session: Session, account: Account, accountControl: React.ReactNode): React.ReactNode;
  accountControlPlacement?: "floating" | "inline";
  /** Desktop Account pages embed authentication instead of opening a popover. */
  accountControlPresentation?: "popover" | "embedded";
  accountControlTriggerClassName?: string;
  accountControlLabel?: string;
  signedOutHeader?: React.ReactNode;
  /** Platform layout for the authentication surface before a session exists. */
  renderSignedOut?(surface: React.ReactNode): React.ReactNode;
  /** Native hosts can use local services without enrolling an account. */
  renderLocal?(accountControl: React.ReactNode): React.ReactNode;
}) {
  const snapshot = React.useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  const [mode, setMode] = React.useState<"sign-in" | "sign-up">("sign-in");
  const [email, setEmail] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState("");
  const [confirmDelete, setConfirmDelete] = React.useState(false);
  // Keep the mesh owner mounted when auth briefly publishes `refreshing` for the
  // same account. Clearing children here would stop/start OpenRTC again.
  const retainedReadyRef = React.useRef<{ session: Session; account: Account } | null>(null);
  if (snapshot.state === "ready") {
    retainedReadyRef.current = { session: snapshot.session, account: snapshot.account };
  } else if (snapshot.state === "signed-out" || snapshot.state === "loading"
    || (snapshot.state === "error" && !snapshot.account)
    || (snapshot.state === "refreshing" && retainedReadyRef.current
      && retainedReadyRef.current.account.uid !== snapshot.account.uid)) {
    retainedReadyRef.current = null;
  }
  const retainedReady = retainedReadyRef.current;
  const mountedSession = snapshot.state === "ready"
    ? { session: snapshot.session, account: snapshot.account }
    : snapshot.state === "refreshing" && retainedReady
      && retainedReady.account.uid === snapshot.account.uid
      ? retainedReady
      : null;
  // A remembered account can be replaced by another principal without a
  // signed-out snapshot in between. Remount children then, so no mesh owner
  // outlives its account; otherwise keep the tree (local -> signed in stays mounted).
  const principalRef = React.useRef<{ uid: string | null; generation: number }>({ uid: null, generation: 0 });
  if (mountedSession && mountedSession.account.uid !== principalRef.current.uid) {
    principalRef.current = {
      uid: mountedSession.account.uid,
      generation: principalRef.current.uid ? principalRef.current.generation + 1 : principalRef.current.generation,
    };
  } else if (!mountedSession && snapshot.state === "signed-out") {
    principalRef.current = { uid: null, generation: principalRef.current.generation };
  }
  const principalGeneration = principalRef.current.generation;

  React.useEffect(() => {
    void controller.initialize().catch((error) => {
      setMessage(error instanceof Error ? error.message : "Authentication could not start.");
    });
  }, [controller]);

  const runAccountAction = async (action: () => Promise<void>) => {
    setBusy(true);
    setMessage("");
    try {
      await action();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "The account action failed.");
    } finally {
      setBusy(false);
    }
  };

  if (mountedSession) {
    const accountDetails = <div className="grid gap-2">
      <p className="break-words border-b border-border pb-3 text-sm text-muted-foreground">
        {mountedSession.account.email ?? "Avatar account"}
      </p>
      <Button
        className="mt-1 w-full justify-start"
        variant="ghost"
        disabled={busy}
        onClick={() => void runAccountAction(() => controller.signOut())}
      >
        <LogOut className="size-4" aria-hidden="true" />
        Sign out
      </Button>
      {confirmDelete ? (
        <div className="mt-2 rounded-field bg-danger/10 p-3">
          <p className="text-sm">Permanently delete this account?</p>
          <div className="mt-2 flex gap-2">
            <Button
              className="flex-1"
              variant="destructive"
              disabled={busy}
              onClick={() => void runAccountAction(() => controller.deleteAccount())}
            >
              Delete
            </Button>
            <Button className="flex-1" variant="ghost" onClick={() => setConfirmDelete(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <Button
          className="w-full justify-start text-danger"
          variant="ghost"
          onClick={() => setConfirmDelete(true)}
        >
          <Trash2 className="size-4" aria-hidden="true" />
          Delete account
        </Button>
      )}
      {message ? (
        <p className="px-2 pt-2 text-xs text-danger" role="status">
          {message}
        </p>
      ) : null}
    </div>;
    const accountControl = accountControlPresentation === "embedded" ? (
      <SettingsSection title="Account" icon={UserRound} description="Your devices and conversations stay connected." aria-label="Avatar account">
        <SettingsRow title="Signed in as" description={<span className="break-all">{mountedSession.account.email ?? "Avatar account"}</span>}
          control={<Button variant="outline" size="sm" disabled={busy} onClick={() => void runAccountAction(() => controller.signOut())}>
            <LogOut className="size-4" aria-hidden="true" />Sign out
          </Button>} />
        {confirmDelete ? <SettingsRow title="Permanently delete this account?" control={<>
          <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(false)}>Cancel</Button>
          <Button variant="destructive" size="sm" disabled={busy} onClick={() => void runAccountAction(() => controller.deleteAccount())}>Delete</Button>
        </>        } /> : <SettingsRow title="Delete account" description="Permanently removes your Avatar account."
          control={<Button variant="ghost" size="sm" className="text-destructive" onClick={() => setConfirmDelete(true)}>
            <Trash2 className="size-4" aria-hidden="true" />Delete account
          </Button>} />}
        {message ? <p className="whitespace-pre-line text-xs text-destructive [overflow-wrap:anywhere]" role="status">{message}</p> : null}
      </SettingsSection>
    ) : (
          <ActionPopover
            label="Account"
            trigger={<><UserRound className="size-4" aria-hidden="true" />{accountControlLabel}</>}
            triggerClassName={accountControlLabel ? "w-full justify-start gap-2 rounded-full px-4" : accountControlTriggerClassName}
            heading="Account"
            className="w-[min(16rem,calc(100vw-2rem))]"
          >
            {accountDetails}
          </ActionPopover>
    );
    return (
      <>
        {principalGeneration ? (
          <React.Fragment key={principalGeneration}>
            {children(mountedSession.session, mountedSession.account, accountControl)}
          </React.Fragment>
        ) : children(mountedSession.session, mountedSession.account, accountControl)}
        {accountControlPlacement === "floating" ? (
          <div className="fixed right-[max(.75rem,env(safe-area-inset-right))] top-[max(.75rem,env(safe-area-inset-top))] z-[70]">
            {accountControl}
          </div>
        ) : null}
      </>
    );
  }

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    try {
      if (mode === "sign-in") await controller.signIn(email, password);
      else await controller.signUp(email, password);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Authentication failed.");
    } finally {
      setBusy(false);
    }
  };

  const resetPassword = async () => {
    if (!email.trim()) {
      setMessage("Enter your email first.");
      return;
    }
    setBusy(true);
    try {
      await controller.sendPasswordReset(email);
      setMessage("Password reset email sent.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Password reset failed.");
    } finally {
      setBusy(false);
    }
  };

  const signInForm = <>
    {snapshot.state === "loading" || snapshot.state === "refreshing" ? (
      <div className="py-8 text-center text-sm text-muted-foreground" role="status">
        {message ? <span className="text-danger">{message}</span> : snapshot.state === "loading" ? "Opening Avatar…" : "Connecting your devices…"}
      </div>
    ) : snapshot.state === "error" && snapshot.account ? (
      <div className="space-y-4">
        <p className="text-sm text-danger">{snapshot.error}</p>
        <Button className="w-full" onClick={() => void controller.refreshSession()} disabled={busy}>
          Try again
        </Button>
        <Button className="w-full" variant="ghost" onClick={() => void controller.signOut()}>
          Sign out
        </Button>
      </div>
    ) : (
      <div className="space-y-4">
        <div className="grid gap-2">
          <Button
            type="button"
            variant="outline"
            className="w-full justify-center"
            disabled={busy}
            onClick={() => void runAccountAction(() => controller.signInWithProvider("google"))}
          >
            <GoogleMark />
            Continue with Google
          </Button>
          <Button
            type="button"
            variant="outline"
            className="w-full justify-center"
            disabled={busy}
            onClick={() => void runAccountAction(() => controller.signInWithProvider("apple"))}
          >
            <AppleMark />
            Continue with Apple
          </Button>
        </div>
        <div className="flex items-center gap-3 text-xs text-muted-foreground">
          <span className="h-px flex-1 bg-border" aria-hidden="true" />
          <span>or continue with email</span>
          <span className="h-px flex-1 bg-border" aria-hidden="true" />
        </div>
        <form className="space-y-4" onSubmit={submit}>
        <Input
          aria-label="Email"
          autoComplete="email"
          inputMode="email"
          placeholder="Email"
          type="email"
          value={email}
          onChange={(event) => setEmail(event.currentTarget.value)}
          required
        />
        <Input
          aria-label="Password"
          autoComplete={mode === "sign-in" ? "current-password" : "new-password"}
          minLength={6}
          placeholder="Password"
          type="password"
          value={password}
          onChange={(event) => setPassword(event.currentTarget.value)}
          required
        />
        {(message || snapshot.state === "error") && (
          <p className="text-sm text-muted-foreground" role="status">
            {message || (snapshot.state === "error" ? snapshot.error : "")}
          </p>
        )}
        <Button className="w-full" type="submit" disabled={busy}>
          {busy ? "Please wait…" : mode === "sign-in" ? "Sign in" : "Create account"}
        </Button>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button
            type="button"
            variant="ghost"
            className="px-2 text-sm"
            onClick={() => {
              setMessage("");
              setMode(mode === "sign-in" ? "sign-up" : "sign-in");
            }}
          >
            {mode === "sign-in" ? "Create account" : "I have an account"}
          </Button>
          {mode === "sign-in" && (
            <Button type="button" variant="ghost" className="px-2 text-sm" onClick={resetPassword}>
              Reset password
            </Button>
          )}
        </div>
        </form>
      </div>
    )}
  </>;
  const embeddedAccount = (
    <SettingsSection title="Account" icon={UserRound} description="Use Avatar locally, or sign in to connect your devices and sync conversations." aria-label="Avatar account">
      {signInForm}
    </SettingsSection>
  );
  const signedOutSurface = (
    <main className={renderLocal ? "text-foreground" : "assistant-auth-page grid min-h-dvh place-items-center p-5 text-foreground"}>
      {renderLocal ? null : signedOutHeader}
      <section className="w-full max-w-sm rounded-3xl bg-surface/90 p-7">
        <div className="mb-6">
          <p className="text-xs font-medium uppercase tracking-[0.18em] text-foreground">Avatar</p>
          <h1 className="mt-2 text-2xl font-semibold tracking-tight">Your assistant, everywhere</h1>
          <p className="mt-2 text-sm leading-6 text-muted-foreground">
            Sign in to connect your devices and keep conversations in sync.
          </p>
        </div>

        {signInForm}
      </section>
    </main>
  );
  // Do not mount local-only surfaces while persisted auth is still loading or
  // first-time refreshing; doing so opens a fallback `local:<device>` workspace
  // before the signed-in account arrives and discards the account's cached replica.
  // Same-account refreshing is handled above via mountedSession retention.
  if (renderLocal && (snapshot.state === "loading"
    || (snapshot.state === "refreshing" && !retainedReady))) {
    return (
      <main className="assistant-auth-page grid min-h-dvh place-items-center p-5 text-foreground">
        {signedOutHeader}
        <section className="w-full max-w-sm rounded-3xl bg-surface/90 p-7">
          <div className="mb-4">
            <p className="text-xs font-medium uppercase tracking-[0.18em] text-foreground">Avatar</p>
            <h1 className="mt-2 text-2xl font-semibold tracking-tight">Opening Avatar</h1>
          </div>
          {signInForm}
        </section>
      </main>
    );
  }
  return renderLocal ? renderLocal(accountControlPresentation === "embedded" ? embeddedAccount :
    <ActionPopover label="Account" trigger={<><UserRound className="size-4" aria-hidden="true" />{accountControlLabel ?? "Sign in"}</>} triggerClassName="w-full justify-start gap-2 rounded-full px-4" className="w-[min(24rem,calc(100vw-2rem))]">
      {signedOutSurface}
    </ActionPopover>,
  ) : renderSignedOut ? renderSignedOut(signedOutSurface) : signedOutSurface;
}

function GoogleMark() {
  return (
    <svg viewBox="0 0 24 24" className="size-4" aria-hidden="true">
      <path fill="#4285F4" d="M21.6 12.23c0-.71-.06-1.4-.18-2.07H12v3.91h5.38a4.6 4.6 0 0 1-2 3.02v2.54h3.24c1.9-1.75 2.98-4.32 2.98-7.4Z" />
      <path fill="#34A853" d="M12 22c2.7 0 4.98-.9 6.63-2.37l-3.24-2.54c-.9.6-2.05.96-3.39.96-2.61 0-4.82-1.76-5.61-4.13H3.04v2.62A10 10 0 0 0 12 22Z" />
      <path fill="#FBBC05" d="M6.39 13.92A6.02 6.02 0 0 1 6.08 12c0-.67.12-1.32.31-1.92V7.46H3.04A10 10 0 0 0 2 12c0 1.61.39 3.14 1.04 4.54l3.35-2.62Z" />
      <path fill="#EA4335" d="M12 5.95c1.47 0 2.79.51 3.83 1.5l2.87-2.88A9.62 9.62 0 0 0 12 2a10 10 0 0 0-8.96 5.46l3.35 2.62C7.18 7.71 9.39 5.95 12 5.95Z" />
    </svg>
  );
}

function AppleMark() {
  return (
    <svg viewBox="0 0 24 24" className="size-4 fill-current" aria-hidden="true">
      <path d="M16.7 12.9c0-2.5 2-3.7 2.1-3.8a4.6 4.6 0 0 0-3.6-1.9c-1.5-.2-3 .9-3.8.9-.8 0-2-.9-3.3-.9a4.9 4.9 0 0 0-4.1 2.5c-1.8 3-.5 7.5 1.2 10 .9 1.2 1.8 2.5 3.2 2.4 1.3-.1 1.8-.8 3.3-.8s2 .8 3.4.8 2.3-1.2 3.1-2.4a11 11 0 0 0 1.4-2.9 4.3 4.3 0 0 1-2.9-3.9ZM14.2 5.6A4.3 4.3 0 0 0 15.3 2a4.4 4.4 0 0 0-3 1.8 4.1 4.1 0 0 0-1.1 3.4 3.7 3.7 0 0 0 3-1.6Z" />
    </svg>
  );
}
