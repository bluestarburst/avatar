import { useEffect, useState } from "react";
import type { ToolResultImage } from "@assistant/ui";

export type ToolResultImageLoader = (image: ToolResultImage) => Promise<string | null>;
type ImageState = { status: "loading" | "unavailable" } | { status: "ready"; url: string };

/** Load only references in the authorized message; bytes never become transcript text. */
export function useToolResultImages(refs: readonly ToolResultImage[], load?: ToolResultImageLoader) {
  const key = JSON.stringify(refs);
  const [images, setImages] = useState<{ key: string; values: Record<string, ImageState> }>({ key: "", values: {} });
  useEffect(() => {
    if (!load) return;
    let cancelled = false;
    const refs = JSON.parse(key) as ToolResultImage[];
    const unique = [...new Map(refs.map((image) => [image.assetId, image])).values()];
    void (async () => {
      const values: Record<string, ImageState> = Object.fromEntries(unique.map((image) => [image.assetId, { status: "loading" }]));
      setImages({ key, values: { ...values } });
      // Bound in-flight native IPC and decoded images instead of loading an entire
      // tool-rich message in parallel. A removed message cannot update this view.
      for (const image of unique) {
        if (cancelled) return;
        let state: ImageState = { status: "unavailable" };
        try {
          const url = await load(image);
          if (url?.startsWith(`data:${image.mimeType};base64,`)) state = { status: "ready", url };
        } catch { /* Unavailable assets cannot break the rest of the transcript. */ }
        if (cancelled) return;
        values[image.assetId] = state;
        setImages({ key, values: { ...values } });
      }
    })();
    return () => { cancelled = true; };
  }, [key, load]);
  return images.key === key ? images.values : {};
}
