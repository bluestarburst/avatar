import type { ConversationWorkspacePayload } from "@assistant/core/conversation";

/** The only call failure texts that leave the host; never paths or native errors. */
export const VOICE_CALL_FAILURE_MESSAGES = {
  conversation: "Calls use the main chat. Open it and call again.",
  busy: "Another call is active on your host.",
  voice_unavailable: "The call voice is not set up on your host. Choose Pocket TTS, or set up the voice in Voice settings on the host.",
  speech_models: "Your host could not set up call transcription. Check its internet connection and call again.",
  hermes: "Hermes on your host could not start the call. Call again, or restart Avatar on the host if it keeps failing.",
} as const;

export type VoiceCallFailureStage = keyof typeof VOICE_CALL_FAILURE_MESSAGES;
type WorkspaceErrorCode = Extract<ConversationWorkspacePayload, { kind: "workspace_error" }>["code"];

export class VoiceCallFailure extends Error {
  /** `detail` is the raw cause, for host logs only. */
  constructor(readonly stage: VoiceCallFailureStage, readonly detail?: string) {
    super(VOICE_CALL_FAILURE_MESSAGES[stage]);
    this.name = "VoiceCallFailure";
  }

  get code(): WorkspaceErrorCode {
    return this.stage === "busy" ? "assistant_busy" : this.stage === "conversation" ? "invalid_request" : "internal_error";
  }
}

const NATIVE_STEP_TAG = /\b(voice_unavailable|speech_models|hermes): /;

/** Native voice start tags each step's error (`voice_unavailable: …`); untagged errors belong to Hermes. */
export function voiceCallFailureFromNative(error: string): VoiceCallFailure {
  const stage = NATIVE_STEP_TAG.exec(error)?.[1] as VoiceCallFailureStage | undefined;
  return new VoiceCallFailure(stage ?? "hermes", error);
}

/** The host's own voice alert shows the native error without its step tag. */
export function localVoiceError(error?: string): string | undefined {
  return error?.replace(NATIVE_STEP_TAG, "");
}
