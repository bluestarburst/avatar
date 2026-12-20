import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/** Opens Hermes' public speak-stream socket and forwards each PCM chunk before the clause ends. */
export async function streamHostCallSpeech(
  requestId: string,
  text: string,
  signal: AbortSignal,
  onPcm: (pcm: Uint8Array) => Promise<void>,
): Promise<"streamed" | "fallback"> {
  if (!isTauri()) return "fallback";
  if (signal.aborted) throw new DOMException("Speech request cancelled.", "AbortError");
  let chain = Promise.resolve();
  let failure: unknown;
  const unlisten = await listen<{ requestId: string; pcm: string }>("assistant-call-speech", event => {
    if (event.payload.requestId !== requestId || signal.aborted) return;
    const encoded = event.payload.pcm;
    chain = chain.then(async () => {
      if (signal.aborted) return;
      const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
      await onPcm(bytes);
    }).catch(error => { failure ??= error; });
  });
  const abort = () => { void invoke("assistant_desktop_call_speech_stop", { requestId }).catch(() => undefined); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    const result = await invoke<string>("assistant_desktop_call_speech_speak", { requestId, text });
    await chain;
    await new Promise(resolve => setTimeout(resolve, 0));
    await chain;
    if (failure) throw failure;
    if (signal.aborted) throw new DOMException("Speech request cancelled.", "AbortError");
    return result === "streamed" ? "streamed" : "fallback";
  } finally {
    signal.removeEventListener("abort", abort);
    unlisten();
  }
}
