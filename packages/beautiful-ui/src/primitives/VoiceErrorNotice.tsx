import { X } from "lucide-react";
import { useEffect, useState } from "react";

export function useVoiceErrorNotice(callError?: string, wakeEvent?: { message?: string }) {
  const [error, setError] = useState<{ message: string }>();

  useEffect(() => {
    if (callError) setError({ message: callError });
  }, [callError]);

  useEffect(() => {
    if (wakeEvent) setError(wakeEvent.message ? { message: wakeEvent.message } : undefined);
  }, [wakeEvent]);

  useEffect(() => {
    if (!error) return;
    const timer = setTimeout(() => setError(undefined), 5000);
    return () => clearTimeout(timer);
  }, [error]);

  return {
    report: (message: string) => setError({ message }),
    clear: () => setError(undefined),
    notice: error ? (
      <div className="composer-voice-error">
        <span role="alert">{error.message}</span>
        <button type="button" aria-label="Dismiss voice error" onClick={() => setError(undefined)}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>
    ) : null,
  };
}
