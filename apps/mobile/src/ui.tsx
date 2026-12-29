import { MobileAuthViewport } from "./MobileAuthViewport.js";
import { createRoot } from "react-dom/client";
import { AiConsentGate } from "./AiConsent.js";
import { LegalLinks } from "./LegalLinks.js";
import { MobileApp } from "./MobileApp.js";
import { loadMobileE2eRuntimeConfig } from "./runtimeE2eConfig.js";
import { AccountGate } from "@assistant/ui";
import {
  FirebaseAssistantAuthController,
  assistantOpenRtcSessionFromRuntimeAuth,
  assistantFirebaseAuthConfigFromEnv,
} from "@assistant/core/auth";
import { createMobileProviderAuthBridge } from "./providerAuth.js";

const app = document.querySelector<HTMLDivElement>("#app");
if (!app) {
  throw new Error("Missing #app root");
}

const runtimeE2eConfig = await loadMobileE2eRuntimeConfig();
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
if (runtimeE2eConfig?.openRtcAuth) {
  createRoot(app).render(
    <MobileApp
      runtimeE2eConfig={runtimeE2eConfig}
      authSession={assistantOpenRtcSessionFromRuntimeAuth(runtimeE2eConfig.openRtcAuth)}
    />,
  );
} else if (!authConfig) {
  createRoot(app).render(
    <main className="grid min-h-dvh place-items-center bg-background p-6 text-foreground">
      <section className="max-w-sm rounded-3xl bg-surface/90 p-6">
        <h1 className="text-xl font-semibold">Assistant account setup required</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Configure the Assistant Firebase app and OpenRTC public API key to sign in.
        </p>
      </section>
    </main>,
  );
} else {
  const authController = new FirebaseAssistantAuthController({
    ...authConfig,
    providerAuth: createMobileProviderAuthBridge({
      projectId: String(authConfig.appFirebase.projectId),
      configuredOrigin: import.meta.env.VITE_ASSISTANT_AUTH_BROKER_ORIGIN,
    }),
  });
  createRoot(app).render(
    <AccountGate controller={authController} accountControlPlacement="inline" accountControlPresentation="embedded" accountControlLabel="Account" legal={<LegalLinks />} renderSignedOut={(surface) => <MobileAuthViewport>{surface}</MobileAuthViewport>}>
      {(session, account, accountControl) => (
        <AiConsentGate accountId={account.uid} accountControl={accountControl}>
          {(controls) => <MobileApp runtimeE2eConfig={runtimeE2eConfig} authSession={session} accountControl={controls} />}
        </AiConsentGate>
      )}
    </AccountGate>,
  );
}
