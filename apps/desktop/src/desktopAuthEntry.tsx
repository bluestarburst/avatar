import { createRoot, type Root } from "react-dom/client";
import type { ReactNode } from "react";
import { AccountGate } from "@assistant/ui";
import {
  type AssistantOpenRtcSession,
  FirebaseAssistantAuthController,
  assistantOpenRtcSessionFromRuntimeAuth,
  assistantFirebaseAuthConfigFromEnv,
} from "@assistant/core/auth";
import { loadDesktopE2eRuntimeConfig } from "./e2e.js";
import { createDesktopProviderAuthBridge } from "./providerAuth.js";
import { DesktopWindowControls, startWindowDrag, toggleWindowSize } from "./components/DesktopWindowControls.js";
import { NativeSetupNotice } from "./components/NativeSetupNotice.js";

function signedOutWindowChrome() {
  return <div className="fixed inset-x-3 top-px z-50 flex h-9 items-center gap-2" onMouseDown={startWindowDrag} onDoubleClick={toggleWindowSize}><DesktopWindowControls /></div>;
}

function setupNotice() {
  return <aside className="fixed right-[calc(1.5rem+env(safe-area-inset-right))] top-[calc(1.5rem+env(safe-area-inset-top))] z-50 w-80 max-w-[calc(100vw-3rem-env(safe-area-inset-left)-env(safe-area-inset-right))]" aria-label="Avatar setup progress"><NativeSetupNotice /></aside>;
}

export interface DesktopAuthActions {
  signIn(email: string, password: string): Promise<void>;
  signOut(): Promise<void>;
}

/** Auth composition independent of the desktop host, harness and presentation. */
export async function mountDesktopAuthenticatedSurface(
  app: HTMLElement | null,
  renderAuthenticated: (session: AssistantOpenRtcSession, accountControl?: ReactNode, authActions?: DesktopAuthActions) => ReactNode,
  options: { allowE2EAuth?: boolean; renderLocal?: (accountControl?: ReactNode, authActions?: DesktopAuthActions) => ReactNode } = {},
): Promise<Root | undefined> {
  if (!app) return undefined;
  const e2eRuntimeConfig = options.allowE2EAuth === false ? undefined : await loadDesktopE2eRuntimeConfig();
  const authConfig = assistantFirebaseAuthConfigFromEnv({
    VITE_ASSISTANT_FIREBASE_API_KEY: import.meta.env.VITE_ASSISTANT_FIREBASE_API_KEY,
    VITE_ASSISTANT_FIREBASE_AUTH_DOMAIN: import.meta.env.VITE_ASSISTANT_FIREBASE_AUTH_DOMAIN,
    VITE_ASSISTANT_FIREBASE_PROJECT_ID: import.meta.env.VITE_ASSISTANT_FIREBASE_PROJECT_ID,
    VITE_ASSISTANT_FIREBASE_APP_ID: import.meta.env.VITE_ASSISTANT_FIREBASE_APP_ID,
    VITE_ASSISTANT_FIREBASE_FUNCTIONS_REGION:
      import.meta.env.VITE_ASSISTANT_FIREBASE_FUNCTIONS_REGION,
    VITE_ASSISTANT_OPENRTC_ASSERTION_PROVIDER_ID:
      import.meta.env.VITE_ASSISTANT_OPENRTC_ASSERTION_PROVIDER_ID,
  });
  if (e2eRuntimeConfig?.openRtcAuth) {
    const root = createRoot(app);
    root.render(
      <>{setupNotice()}{renderAuthenticated(assistantOpenRtcSessionFromRuntimeAuth(e2eRuntimeConfig.openRtcAuth))}</>,
    );
    return root;
  } else if (!authConfig) {
    const root = createRoot(app);
    root.render(
      options.renderLocal ? <>{setupNotice()}{options.renderLocal()}</> : <>{setupNotice()}{signedOutWindowChrome()}<main className="grid min-h-dvh place-items-center bg-background p-6 text-foreground">
        <section className="max-w-md rounded-3xl bg-surface/90 p-6">
          <h1 className="text-xl font-semibold">Avatar account setup required</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            Configure the Avatar Firebase app and OpenRTC public API key to sign in.
          </p>
        </section>
      </main></>,
    );
    return root;
  } else {
    const authController = new FirebaseAssistantAuthController({
      ...authConfig,
      providerAuth: createDesktopProviderAuthBridge({
        projectId: String(authConfig.appFirebase.projectId),
        configuredOrigin: import.meta.env.VITE_ASSISTANT_AUTH_BROKER_ORIGIN,
      }),
    });
    const authActions: DesktopAuthActions = {
      signIn: (email, password) => authController.signIn(email, password),
      signOut: () => authController.signOut(),
    };
    const root = createRoot(app);
    root.render(
      <>{setupNotice()}<AccountGate controller={authController} accountControlPlacement="inline" accountControlPresentation="embedded" accountControlLabel="Account" signedOutHeader={signedOutWindowChrome()} renderLocal={options.renderLocal ? (accountControl) => options.renderLocal!(accountControl, authActions) : undefined}>
        {(session, _account, accountControl) => renderAuthenticated(session, accountControl, authActions)}
      </AccountGate></>,
    );
    return root;
  }
}

