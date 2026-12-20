import { Button, SettingsRow, SettingsSection } from "../design/index.js";
import { Mic, Square } from "lucide-react";
import type { NativeVoiceState } from "../nativeVoiceSession.js";

export function NativeVoiceControls({ state, disabled, onStart, onStop }: {
  state: NativeVoiceState; disabled: boolean; onStart(): void; onStop(): void;
}) {
  return <SettingsSection title="Voice conversation"
    description="Talk with the assistant hands-free using local Parakeet Ultra and your selected voice. Your microphone audio stays on this Mac. Say “stop” or use Stop voice to finish.">
    <SettingsRow title="Hands-free voice"
      description="First use prepares local voice components and downloads about 465 MB of Parakeet Ultra and Silero VAD models. Typed and spoken messages share your main chat."
      status={<>
        <span role="status" aria-live="polite" className="block">{state.status}</span>
        {state.error ? <span role="alert" className="block text-destructive-foreground">{state.error}</span> : null}
      </>}
      control={<Button variant={state.active ? "outline" : "default"} disabled={!state.active && (state.pending || disabled)}
        onClick={state.active ? onStop : onStart}>
        {state.active ? <Square aria-hidden /> : <Mic aria-hidden />}
        {state.active ? "Stop voice" : "Start voice"}
      </Button>} />
  </SettingsSection>;
}
