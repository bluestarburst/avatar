import { createHash } from 'node:crypto';

const EMULATOR_KEY = /(?:^|_)(?:EMULATOR_HOST|USE_EMULATORS|EMULATOR_TESTS|FUNCTIONS_EMULATOR)(?:$|_)/;
const INTERNAL_PLATFORM_KEYS = [
  'VITE_OPENRTC_PROJECT_ID',
  'OPENRTC_PROJECT_ID',
  'VITE_OPENRTC_FIRESTORE_EMULATOR_HOST',
  'OPENRTC_FIRESTORE_EMULATOR_HOST',
];

function enabled(value) {
  const normalized = String(value ?? '').trim();
  return normalized !== '' && !/^(0|false|no|off)$/i.test(normalized);
}

export function validateHostedOpenRtcConsumerEnv(env, { allowPlaceholder = false } = {}) {
  const errors = [];
  const apiKey = String(env.VITE_OPENRTC_API_KEY ?? '').trim();

  if (!apiKey.startsWith('pk_')) errors.push('VITE_OPENRTC_API_KEY must be an app-specific OpenRTC public key');
  if (!allowPlaceholder && /0000000000000000/.test(apiKey)) {
    errors.push('VITE_OPENRTC_API_KEY must not use the native-build placeholder for a behavioral harness');
  }
  if (enabled(env.VITE_OPENRTC_API_BASE_URL)) {
    errors.push('VITE_OPENRTC_API_BASE_URL is a testing-only endpoint override and is forbidden in consumer bundles');
  }
  for (const key of INTERNAL_PLATFORM_KEYS) {
    if (enabled(env[key])) errors.push(`${key} is an internal OpenRTC platform override and is forbidden in Assistant consumer lanes`);
  }
  for (const [key, value] of Object.entries(env)) {
    if (EMULATOR_KEY.test(key) && enabled(value)) errors.push(`${key} leaks emulator routing into a hosted consumer lane`);
  }
  return {
    errors: [...new Set(errors)],
    publicKeyFingerprint: apiKey
      ? createHash('sha256').update(apiKey).digest('hex').slice(0, 12)
      : '',
  };
}

export function assertHostedOpenRtcConsumerEnv(env, options) {
  const result = validateHostedOpenRtcConsumerEnv(env, options);
  if (result.errors.length > 0) {
    throw new Error(`[assistant-openrtc-env] ${result.errors.join('; ')}`);
  }
  return result;
}
