import { createContext, useContext, useEffect, useRef, useState } from "react";
import { Archive, FileCode, FileSpreadsheet, FileText, Film, FolderOpen, Image, Music, Presentation, type LucideIcon } from "lucide-react";
import { Button } from "../atoms/Button.js";
import type { FilesCard, FoundFile } from "./filesCard.js";

export interface FilePreview { picture?: string; excerpt?: string }

/** What this device can do with a found file. Without it the card only lists them. */
export interface FileActions {
  /** Whether the file is on this device, on a computer it can reach, or out of reach. */
  where(deviceId: string): "here" | "away" | undefined;
  preview(file: { deviceId: string; id: string }, request: string): Promise<FilePreview>;
  /** For a file on this device. */
  open?(file: { deviceId: string; id: string }): Promise<void>;
  showInFolder?(file: { deviceId: string; id: string }): Promise<void>;
  /** Brings a file here from another computer. Asking again after an interruption goes on where it stopped. */
  bring?(file: { deviceId: string; id: string }, progress: (received: number, size: number) => void): Promise<BroughtFile>;
}

/** The copy that arrived on this device. */
export interface BroughtFile { folder: string; open?(): Promise<void>; showInFolder?(): Promise<void> }

export const FileActionsContext = createContext<FileActions | null>(null);

const ICONS: Record<FoundFile["kind"], LucideIcon> = {
  picture: Image, video: Film, audio: Music, pdf: FileText, document: FileText, sheet: FileSpreadsheet,
  slides: Presentation, text: FileText, code: FileCode, archive: Archive, other: FileText,
};

export function fileSize(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) { bytes /= 1024; unit += 1; }
  return `${unit === 0 || bytes >= 10 ? Math.round(bytes) : bytes.toFixed(1)} ${units[unit]}`;
}

const day = (ms: number) => new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

function FileRow({ file, deviceId, computer, request, touchFriendly }: {
  file: FoundFile; deviceId: string; computer: string; request: string; touchFriendly: boolean;
}) {
  const actions = useContext(FileActionsContext);
  const where = actions?.where(deviceId);
  const reachable = where !== undefined;
  const row = useRef<HTMLLIElement>(null);
  const [preview, setPreview] = useState<FilePreview>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [arrived, setArrived] = useState<number>();
  const [brought, setBrought] = useState<BroughtFile>();
  useEffect(() => {
    if (!actions || !reachable || !row.current) return;
    let active = true;
    // An old conversation can hold many cards, so a preview loads when it is first seen.
    const seen = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      seen.disconnect();
      void actions.preview({ deviceId, id: file.id }, request).then((value) => { if (active) setPreview(value); }, () => undefined);
    });
    seen.observe(row.current);
    return () => { active = false; seen.disconnect(); };
  }, [actions, reachable, deviceId, file.id, request]);

  async function act(action: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try { await action(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(false); }
  }
  const bring = () => act(async () => {
    try { setBrought(await actions!.bring!({ deviceId, id: file.id }, (received, size) => setArrived(size ? Math.floor(received / size * 100) : 100))); }
    finally { setArrived(undefined); }
  });
  const target = { deviceId, id: file.id };
  const open = where === "here" ? actions?.open && (() => actions.open!(target)) : brought?.open;
  const showInFolder = where === "here" ? actions?.showInFolder && (() => actions.showInFolder!(target)) : brought?.showInFolder;
  const canBring = where === "away" && actions?.bring && !brought;
  const Icon = ICONS[file.kind];
  const size = touchFriendly ? "md" : "sm";
  return <li ref={row} className="flex min-w-0 gap-3 px-3 py-2.5">
    {preview.picture
      ? <img src={preview.picture} alt="" className="size-14 shrink-0 rounded-control object-cover" />
      : <span className="grid size-9 shrink-0 place-items-center rounded-control bg-field text-ink-2"><Icon size={18} aria-hidden="true" /></span>}
    <div className="min-w-0 flex-1">
      <p dir="auto" className="break-words text-sm font-medium text-ink">{file.name}</p>
      <p className="break-words text-[12px] text-ink-2">{[file.folder, computer, day(file.taken ?? file.modified), fileSize(file.size)].filter(Boolean).join(" · ")}</p>
      {preview.excerpt ? <p dir="auto" className="mt-1 line-clamp-2 break-words text-[12px] text-ink-2">{preview.excerpt}</p> : null}
      {brought ? <p role="status" className="mt-1 text-[12px] text-ink-2">Saved in {brought.folder}</p> : null}
      {error ? <p role="alert" className="mt-1 text-[12px] text-red">{error}</p> : null}
    </div>
    {canBring || open || showInFolder ? <div className="flex shrink-0 items-start gap-1">
      {canBring ? <Button type="button" variant="secondary" size={size} disabled={busy} aria-label={`Save ${file.name} on this device`}
        onClick={() => void bring()}>{busy ? arrived === undefined ? "Saving" : `${arrived}%` : error ? "Try again" : "Save"}</Button> : null}
      {open ? <Button type="button" variant="secondary" size={size} disabled={busy} aria-label={`Open ${file.name}`} onClick={() => void act(open)}>Open</Button> : null}
      {showInFolder ? <Button type="button" variant="quiet" size={size} disabled={busy} aria-label={`Show ${file.name} in its folder`} title="Show in folder"
        onClick={() => void act(showInFolder)}><FolderOpen size={16} aria-hidden="true" /></Button> : null}
    </div> : null}
  </li>;
}

/** The files a search found, best first, and the computers it could not search. */
export function FileResults({ data, touchFriendly }: { data: FilesCard; touchFriendly: boolean }) {
  const found = data.order.map(([at, place]) => ({ file: data.computers[at]!.files[place]!, deviceId: data.computers[at]!.deviceId, computer: data.computers[at]!.computer }));
  const notes = [
    ...data.notSearched.map((one) => `${one.computer} was not searched: ${one.reason}.`),
    ...data.computers.filter((one) => one.stillReading)
      .map((one) => `${one.computer} is still reading its files, so something may be missing.`),
    ...data.computers.filter((one) => one.undescribed > 0).map((one) => `${one.undescribed.toLocaleString()} ${one.undescribed === 1 ? "picture" : "pictures"} on ${one.computer} can only be found by name, date and folder${one.noVision ? ", because no model on your computers can look at pictures" : " so far"}.`),
  ];
  return <section aria-label="Files found" className="w-full overflow-hidden rounded-card border border-line bg-surface">
    {found.length
      ? <ul className="divide-y divide-line">{found.map(({ file, deviceId, computer }) => <FileRow key={`${deviceId}/${file.id}`} file={file} deviceId={deviceId} computer={computer} request={data.request} touchFriendly={touchFriendly} />)}</ul>
      : <p className="px-3 py-2.5 text-sm text-ink-2">No matching files.</p>}
    {notes.length ? <div className="border-t border-line px-3 py-2 text-[12px] text-ink-2">{notes.map((note) => <p key={note}>{note}</p>)}</div> : null}
  </section>;
}
