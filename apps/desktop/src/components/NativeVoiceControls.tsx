import { Button, SettingsRow, SettingsSection } from "../design/index.js";
import { Mic, Square } from "lucide-react";
import type { NativeVoiceState } from "../nativeVoiceSession.js";

export function NativeVoiceControls({ state, disabled, onStart, onStop }: {
  state: NativeVoiceState; disabled: boolean; onStart(): void; onStop(): void;
}) {
  return <SettingsSection title="Talk to Avatar">
    <SettingsRow title="Hands-free voice"
      description="Your audio stays on this computer. The first start downloads about 480 MB."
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
