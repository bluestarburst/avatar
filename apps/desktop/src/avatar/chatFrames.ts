// Keep the model and its animation clock in the overlay. While chat holds a
// session the overlay stages the model standing in front of its own camera;
// only the rendered frame crosses the same-origin channel. A lost chat window
// must never strand it.
export type RenderStage = (pixelsWide: number, pixelsHigh: number) => boolean;

export function chatFrames() {
  const channel = new BroadcastChannel("avatar-chat-stage");
  const crop = document.createElement("canvas");
  const ctx = crop.getContext("2d", { willReadFrequently: true });
  const root = document.documentElement.dataset;
  let session = "";
  let expires = 0;
  let next = 0, pendingUntil = 0;
  // The chat panel's size in device pixels; the frame takes its shape.
  let wanted: { width: number; height: number } | undefined;
  function restore() {
    delete root.avatarStage;
    session = "";
    pendingUntil = 0;
    clearTimeout(expires);
  }
  channel.onmessage = ({ data }) => {
    if (data.ack && session !== data.session) return;
    if (data.ack) pendingUntil = 0;
    if (data.release) {
      if (session === data.session) restore();
      return;
    }
    if (session !== data.session) restore();
    session = data.session;
    if (Number.isFinite(data.width) && Number.isFinite(data.height) && data.width > 0 && data.height > 0) wanted = { width: data.width, height: data.height };
    root.avatarStage = "true";
    clearTimeout(expires);
    expires = window.setTimeout(restore, 1400);
  };
  return {
    draw(canvas: HTMLCanvasElement, renderStage: RenderStage) {
      if (!session || !ctx || performance.now() < Math.max(next, pendingUntil)) return;
      next = performance.now() + 40;
      pendingUntil = next + 360;
      const { width, height } = frameSize(wanted, canvas);
      if (width < 2 || !renderStage(width, height)) { pendingUntil = 0; return; }
      if (crop.width !== width || crop.height !== height) { crop.width = width; crop.height = height; }
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(canvas, 0, 0, width, height, 0, 0, width, height);
      const frame = ctx.getImageData(0, 0, width, height);
      if (!hasModel(frame)) { pendingUntil = 0; return; }
      channel.postMessage({ session, frame });
    },
    dispose() {
      restore();
      channel.close();
    },
  };
}

// Enough detail for a full-height model on a large or high-density screen.
const MAX_SIDE = 1440;

/** The panel's shape (2:3 until it reports one), kept between 1:3 and 1:1 and
 * capped by the panel, MAX_SIDE and the drawing buffer. */
export function frameSize(wanted: { width: number; height: number } | undefined, buffer: { width: number; height: number }) {
  const aspect = Math.min(1, Math.max(1 / 3, wanted ? wanted.width / wanted.height : 2 / 3));
  let height = Math.min(wanted?.height ?? 945, MAX_SIDE, buffer.height, Math.min(MAX_SIDE, buffer.width) / aspect);
  let width = height * aspect;
  if (wanted && width > wanted.width) { width = wanted.width; height = width / aspect; }
  return { width: Math.floor(width), height: Math.floor(height) };
}

function hasModel({ data }: ImageData) {
  for (let i = 3; i < data.length; i += 64) if (data[i] > 32) return true;
  return false;
}
