import type { ConversationToolPart } from "@assistant/ui";

/** Avatar's file search: its result carries the files the app shows. */
export const FILES_FIND_TOOL = "avatar_files_find";

const CARD = /```assistant-files\n([\s\S]*?)\n```\s*$/;
const KINDS = ["picture", "video", "audio", "pdf", "document", "sheet", "slides", "text", "code", "archive", "other"] as const;

export interface FoundFile {
  id: string;
  name: string;
  folder: string;
  kind: (typeof KINDS)[number];
  size: number;
  modified: number;
  taken?: number;
}

export interface FilesCard {
  request: string;
  /** The best files of all computers, as places in `computers` and its `files`. */
  order: [computer: number, file: number][];
  computers: { deviceId: string; computer: string; files: FoundFile[]; stillReading: boolean; undescribed: number; noVision: boolean }[];
  notSearched: { computer: string; reason: string }[];
}

/**
 * The files a finished search returned, or nothing. Only this tool's own result is
 * read, never a reply, so the model cannot make up a file to open.
 */
export function filesFromTool(part: Pick<ConversationToolPart, "resultText" | "toolStatus">): FilesCard | undefined {
  if (part.toolStatus !== "succeeded" || !part.resultText) return undefined;
  try {
    const card = object(JSON.parse(CARD.exec(part.resultText)?.[1] ?? ""));
    if (card.version !== 1) return undefined;
    const computers = list(card.computers, 16).map((value) => {
      const one = object(value);
      const progress = object(one.progress);
      return { deviceId: text(one.deviceId), computer: text(one.computer), files: list(one.files, 20).map(file),
        stillReading: progress.listed !== true || whole(progress.unread) > 0,
        undescribed: whole(one.undescribed), noVision: one.noVision === true };
    });
    return {
      request: text(card.request), computers,
      order: list(card.order, 20).map((value) => {
        const [computer, place] = list(value, 2).map(whole);
        if (!computers[computer!]?.files[place!]) throw new Error("not a listed file");
        return [computer!, place!];
      }),
      notSearched: list(card.notSearched, 16).map((value) => {
        const one = object(value);
        return { computer: text(one.computer), reason: text(one.reason) };
      }),
    };
  } catch {
    return undefined;
  }
}

function file(value: unknown): FoundFile {
  const one = object(value);
  const kind = KINDS.find((name) => name === one.kind);
  if (!kind || !one.id || !one.name) throw new Error("not a file");
  return { id: text(one.id), name: text(one.name), folder: text(one.folder), kind, size: whole(one.size), modified: whole(one.modified),
    ...(one.taken == null ? {} : { taken: whole(one.taken) }) };
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
  return value as Record<string, unknown>;
}

function list(value: unknown, most: number): unknown[] {
  if (!Array.isArray(value) || value.length > most) throw new Error("not a short list");
  return value;
}

function text(value: unknown): string {
  if (typeof value !== "string" || value.length > 300) throw new Error("not a short text");
  return value;
}

function whole(value: unknown): number {
  if (!Number.isSafeInteger(value)) throw new Error("not a whole number");
  return value as number;
}
