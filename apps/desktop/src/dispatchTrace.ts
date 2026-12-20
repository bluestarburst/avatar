import { invoke } from "@tauri-apps/api/core";

export type DispatchTraceStage = "stream.publish" | "stream.receive" | "stream.render";

/** The only fields a stream trace line carries; never message text. */
export interface StreamTraceDelta {
  conversationId: string;
  streamSequence: number;
  text: string | null;
  emittedAt?: string;
}

// Native answers on the first event whether ASSISTANT_DISPATCH_TRACE=1; after an
// off answer (or an unavailable command) this module never calls native again.
let off = false;

export function traceStreamDelta(stage: DispatchTraceStage, delta: StreamTraceDelta): void {
  if (off) return;
  const emitted = delta.emittedAt === undefined ? undefined : Date.parse(delta.emittedAt);
  const detail = `conv=${delta.conversationId} seq=${delta.streamSequence} chars=${delta.text?.length ?? 0}`
    + (stage === "stream.receive" && emitted !== undefined && !Number.isNaN(emitted) ? ` emittedAt=${emitted}` : "")
    + ` at=${Date.now()}`;
  void invoke<boolean>("assistant_desktop_dispatch_trace", { stage, detail })
    .then((on) => { if (!on) off = true; })
    .catch(() => { off = true; });
}
