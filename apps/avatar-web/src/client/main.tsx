import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "@assistant/beautiful-ui/beautiful-ui.css";
import "../../../mobile/src/mobile.css";
import "./web-client.css";
import { createRoot } from "react-dom/client";
import { AccountGate, initializeAppearance } from "@assistant/ui";
import { FirebaseAssistantAuthController, assistantFirebaseAuthConfigFromEnv } from "@assistant/core/auth";
import { MobileApp } from "../../../mobile/src/MobileApp.js";
import { MobileAuthViewport } from "../../../mobile/src/MobileAuthViewport.js";
import { createBrowserOpenRtcClient } from "./createBrowserOpenRtcClient.js";

/**
 * The browser controller at avatar.openrtc.app/app/. It is the phone app
 * (`MobileApp`, built from source with the landing) behind the same account
 * gate, using OpenRTC's browser/WASM transport — never the Tauri plugin.
 */
initializeAppearance();

const root = document.getElementById("app");
if (!root) throw new Error("Missing app root");
const config = assistantFirebaseAuthConfigFromEnv({
  VITE_ASSISTANT_FIREBASE_API_KEY: import.meta.env.VITE_ASSISTANT_FIREBASE_API_KEY,
  VITE_ASSISTANT_FIREBASE_AUTH_DOMAIN: import.meta.env.VITE_ASSISTANT_FIREBASE_AUTH_DOMAIN,
  VITE_ASSISTANT_FIREBASE_PROJECT_ID: import.meta.env.VITE_ASSISTANT_FIREBASE_PROJECT_ID,
  VITE_ASSISTANT_FIREBASE_APP_ID: import.meta.env.VITE_ASSISTANT_FIREBASE_APP_ID,
  VITE_ASSISTANT_FIREBASE_FUNCTIONS_REGION: import.meta.env.VITE_ASSISTANT_FIREBASE_FUNCTIONS_REGION,
  VITE_ASSISTANT_OPENRTC_ASSERTION_PROVIDER_ID: import.meta.env.VITE_ASSISTANT_OPENRTC_ASSERTION_PROVIDER_ID,
});
if (!config || !import.meta.env.VITE_OPENRTC_API_KEY) {
  createRoot(root).render(<main className="web-client-setup"><h1>Avatar is not configured yet</h1><p>This build has no Avatar account sign-in or public OpenRTC app key.</p><a href="/">Back to Avatar</a></main>);
} else {
  const auth = new FirebaseAssistantAuthController(config);
  createRoot(root).render(<AccountGate controller={auth} accountControlPlacement="inline" accountControlPresentation="embedded" accountControlLabel="Account" renderSignedOut={(surface) => <MobileAuthViewport>{surface}</MobileAuthViewport>}>
    {(session, _account, accountControl) => (
      <MobileApp
        authSession={session}
        accountControl={accountControl}
        clientFactory={createBrowserOpenRtcClient}
        nativeSpeechAvailable={false}
      />
    )}
  </AccountGate>);
}
