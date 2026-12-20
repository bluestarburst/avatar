/** The latest in-memory Hermes computer-use capture. Never add it to snapshots or sync logs. */
export interface AgentScreenFrame {
  conversationId: string;
  runId: string;
  captureId: string;
  dataUrl: string;
}


/** A finished tool capture remains inspectable after Hermes finishes its run. */
export function isAgentScreenFrameVisible(
  frame: AgentScreenFrame | undefined,
  activeConversationId: string | undefined,
  runs: ReadonlyArray<{ runId: string; state: string }> | undefined,
): boolean {
  return Boolean(frame && frame.conversationId === activeConversationId
    && runs?.some((run) => run.runId === frame.runId && run.state !== "queued"));
}
// Hermes bounds raw captures to 8 MiB. Base64 plus the frame metadata fits
// within this separate protected-message reassembly ceiling.
export const AGENT_SCREEN_MAX_FRAME_BYTES = 12 * 1024 * 1024;

const IMAGE_DATA_URL = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/u;

function validFrame(value: unknown): value is AgentScreenFrame {
  if (!value || typeof value !== "object") return false;
  const frame = value as Partial<AgentScreenFrame>;
  return typeof frame.conversationId === "string" && frame.conversationId.length > 0 && frame.conversationId.length <= 128
    && typeof frame.runId === "string" && frame.runId.length > 0 && frame.runId.length <= 128
    && typeof frame.captureId === "string" && frame.captureId.length > 0 && frame.captureId.length <= 128
    && typeof frame.dataUrl === "string"
    && frame.dataUrl.length <= AGENT_SCREEN_MAX_FRAME_BYTES
    && IMAGE_DATA_URL.test(frame.dataUrl);
}

export function encodeAgentScreenFrame(frame: AgentScreenFrame): Uint8Array {
  if (frame.dataUrl.length > AGENT_SCREEN_MAX_FRAME_BYTES) {
    throw new Error("Agent screen frame exceeds the stream limit.");
  }
  if (!validFrame(frame)) throw new Error("Invalid agent screen frame.");
  const bytes = new TextEncoder().encode(JSON.stringify(frame));
  if (bytes.byteLength > AGENT_SCREEN_MAX_FRAME_BYTES) throw new Error("Agent screen frame exceeds the stream limit.");
  return bytes;
}

export function decodeAgentScreenFrame(bytes: Uint8Array): AgentScreenFrame {
  if (bytes.byteLength === 0 || bytes.byteLength > AGENT_SCREEN_MAX_FRAME_BYTES) {
    throw new Error("Invalid agent screen frame size.");
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Error("Invalid agent screen frame encoding.");
  }
  if (!validFrame(value)) throw new Error("Invalid agent screen frame.");
  return value;
}
