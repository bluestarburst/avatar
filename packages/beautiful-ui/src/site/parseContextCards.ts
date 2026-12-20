export interface ContextCardData {
  title: string;
  excerpt: string;
  source: string;
  kind: "file" | "web" | "code" | "data";
  url?: string;
}

export interface ContextCardsData {
  title: string;
  chunks: ContextCardData[];
}

/** Accept only bounded source excerpts from a completed agent reply. */
export function parseContextCards(input: string): ContextCardsData | null {
  if (input.length > 16_000) return null;
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    return null;
  }
  if (!isRecord(value) || !Array.isArray(value.chunks)
    || value.chunks.length < 1 || value.chunks.length > 8) return null;
  const title = boundedText(value.title, 100);
  if (!title) return null;
  const chunks: ContextCardData[] = [];
  for (const candidate of value.chunks) {
    if (!isRecord(candidate)) return null;
    const chunkTitle = boundedText(candidate.title, 120);
    const excerpt = boundedText(candidate.excerpt, 1_200);
    const source = boundedText(candidate.source, 160);
    const kind = candidate.kind;
    if (!chunkTitle || !excerpt || !source
      || (kind !== "file" && kind !== "web" && kind !== "code" && kind !== "data")) return null;
    let url: string | undefined;
    if (candidate.url !== undefined) {
      if (typeof candidate.url !== "string" || candidate.url.length > 2_048) return null;
      try {
        const parsed = new URL(candidate.url);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
        url = parsed.href;
      } catch {
        return null;
      }
    }
    chunks.push({ title: chunkTitle, excerpt, source, kind, ...(url ? { url } : {}) });
  }
  return { title, chunks };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedText(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string" || value.length > maxLength) return null;
  return value.trim() || null;
}
