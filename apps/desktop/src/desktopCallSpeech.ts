import { CallSpeechQueue, type CallFloor } from "@assistant/core/conversation";
import { LocalTtsEngine, ResponseSpeech, type NativeTtsModelId, type SpeechCue, type SpeechSentence } from "@assistant/core/browser";
import type { ConversationWorkspaceClientSnapshot } from "@assistant/core/conversation";

type Projection = ConversationWorkspaceClientSnapshot["projections"][string];

/**
 * Speaks the replies of a call made at this desktop. It plays in the page that
 * holds the microphone, so the page's echo canceller removes it, and it can be
 * quieted, held and resumed while Hermes decides whether the caller wants the floor.
 */
export function createDesktopCallSpeech(options: {
  stream(requestId: string, text: string, signal: AbortSignal, onPcm: (pcm: Uint8Array) => Promise<void>): Promise<"streamed" | "fallback">;
  render(requestId: string, text: string, speed: number, model: NativeTtsModelId, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>>;
  playback(enabled: boolean, detail: { text?: string; heard?: string }): void;
  settings(): { model: NativeTtsModelId; speed: number };
  onError(error: unknown): void;
  engine?: LocalTtsEngine;
}) {
  const engine = options.engine ?? new LocalTtsEngine();
  const waiting = new WeakMap<SpeechSentence, CallSpeechQueue>();
  let replies: ResponseSpeech | undefined;
  let playing: SpeechSentence | undefined;

  function request(message: SpeechSentence, signal: AbortSignal): CallSpeechQueue {
    const existing = waiting.get(message);
    if (existing) return existing;
    const queue = new CallSpeechQueue();
    waiting.set(message, queue);
    const { model, speed } = options.settings();
    void (async () => {
      const id = crypto.randomUUID();
      if (model === "pocket" && speed === 1
        && await options.stream(id, message.text, signal, async pcm => queue.append(pcm)) === "streamed") {
        queue.complete();
        return;
      }
      await queue.wav(await options.render(id, message.text, speed, model, signal));
    })().catch(error => queue.fail(error instanceof Error ? error : new Error(String(error))));
    return queue;
  }

  async function speak(message: SpeechSentence): Promise<void> {
    const unsubscribe = engine.subscribe(state => {
      if (state.phase !== "playing" || playing === message || !replies) return;
      playing = message;
      options.playback(true, { text: message.text });
      replies.playbackStarted(message);
    });
    try {
      await engine.playStreamed((signal, player) => request(message, signal).drain(player, signal));
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) options.onError(error);
      throw error;
    } finally {
      unsubscribe();
      if (playing === message) { playing = undefined; options.playback(false, {}); }
    }
  }

  function stop(heard?: string): void {
    const wasPlaying = playing;
    playing = undefined;
    if (wasPlaying || heard) options.playback(false, { heard });
    replies?.stop();
    void engine.stop().catch(options.onError);
    engine.setFloor("play");
  }

  return {
    /** Lip-sync cues for the avatar. */
    set onSpeech(listener: ((cue: SpeechCue) => void) | undefined) { engine.onSpeech = listener; },
    /** From the click that starts the call, so the page may play audio. Only replies written after this are spoken. */
    begin(): void {
      engine.activate();
      replies = new ResponseSpeech(speak, undefined, (message, signal) => { request(message, signal); });
    },
    observe(projection: Projection | undefined, audible: boolean): void {
      replies?.observe(projection?.messages ?? [], audible, projection?.streaming ?? []);
    },
    follow(floor: CallFloor): void {
      if (floor !== "stop") engine.setFloor(floor);
      else stop(playing && replies?.heard(engine.heardFraction(playing.text.length)));
    },
    /** Quiet now, without ending the call: the caller turned the speaker off. */
    silence: () => stop(),
    end(): void {
      if (!replies) return;
      stop();
      replies = undefined;
    },
  };
}
