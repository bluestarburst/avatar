# Client configuration

Run `pnpm run setup` once. The tracked [.env.example](../.env.example) contains the official public defaults. The ignored .env is never overwritten. Restart Vite and rebuild native clients after changes. Keep local secrets outside Vite and source control.

| Setting | Meaning |
|---|---|
| OPENRTC_API_KEY, VITE_OPENRTC_API_KEY | Same publishable application key for CLI and WebViews. Desktop build.rs embeds the latter as ASSISTANT_OPENRTC_API_KEY. |
| VITE_ASSISTANT_FIREBASE_API_KEY, VITE_ASSISTANT_FIREBASE_APP_ID | Firebase client identity for sign-in. |
| VITE_ASSISTANT_FIREBASE_PROJECT_ID, VITE_ASSISTANT_FIREBASE_AUTH_DOMAIN | Matching authentication project and redirect domain. |
| VITE_ASSISTANT_FIREBASE_FUNCTIONS_REGION | Optional callable region, normally us-central1. |
| VITE_ASSISTANT_AUTH_BROKER_ORIGIN | Optional sign-in helper origin. Defaults to the Firebase project domain. |
| VITE_ASSISTANT_OPENRTC_ASSERTION_PROVIDER_ID | Optional identity provider override. Use the provider registered for the selected application. |
| HERMES_API_KEY_ENV | Name of a user-controlled provider variable. Never embed the provider key in a build. |

[Configuration index](environment-index.md) lists additional runtime, test and build references. Never put administrative keys, service accounts, tokens or signing material in VITE variables. Forks can override the complete client configuration with a matching identity issuer, Firebase project, application and registered origins. A publishable key alone cannot issue assertions.

## Test enrollment

1. Use trusted source. For local testing skip sign-in, chat with a local model, restart and check the conversation.
2. For hosted testing sign into your own account on the development desktop. Use a different device name and leave existing device keys in place. Never copy a production profile.
3. On another enrolled device running the official client verify discovery, exchange a test message, reconnect and confirm history. For remote inference select the intended enrolled host and verify its execution record.
4. Remove only the test enrollment when finished. Check that it cannot reconnect after authorization expires. Real usage counts against account limits. Browser origins must be approved by the service owner.
