import { useEffect, useState } from "react";
import { Button, CheckboxField, SettingsRow, SettingsSection, StatusText, ToggleField } from "../design/index.js";
import { chooseFileFolder, fileSearch, type FileSearchFolder, type FileSearchState } from "../tauriBridge.js";

const READING_MS = 5_000;

function pictures({ progress, noVision }: FileSearchState): string {
  if (!progress?.pictures || !progress.undescribed) return "";
  const left = progress.undescribed.toLocaleString();
  return noVision ? `No model on your computers can look at pictures, so ${left} can only be found by name, date and folder.`
    : `${left} of ${progress.pictures.toLocaleString()} pictures can only be found by name, date and folder so far.`;
}

function reading({ progress }: FileSearchState): string {
  if (!progress) return "";
  if (!progress.listed) return `Looking through your folders while the computer is idle. ${progress.files.toLocaleString()} files so far.`;
  if (progress.unread) return `${progress.files.toLocaleString()} files. ${progress.unread.toLocaleString()} still to read while the computer is idle.`;
  return `${progress.files.toLocaleString()} files ready to search.`;
}

/** Which folders of this computer Avatar may search. Off until the person turns it on. */
export function FileSearchSettings() {
  const [state, setState] = useState<FileSearchState | null>(null);
  const [picked, setPicked] = useState<string[] | null>(null);
  const [extra, setExtra] = useState<FileSearchFolder[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const enabled = state?.enabled ?? false;
  useEffect(() => {
    let alive = true;
    const read = () => void (fileSearch() ?? Promise.resolve(null)).then((value) => { if (alive) setState(value); }).catch(() => undefined);
    read();
    const timer = enabled ? window.setInterval(read, READING_MS) : undefined;
    return () => { alive = false; window.clearInterval(timer); };
  }, [enabled]);
  if (!state) return null;

  const run = (work: () => Promise<void>) => {
    setBusy(true);
    setMessage("");
    void work().catch((error) => setMessage(error instanceof Error ? error.message : String(error))).finally(() => setBusy(false));
  };
  const save = async (on: boolean, folders: string[]) => {
    const value = await fileSearch({ enabled: on, folders });
    if (value) { setState(value); setPicked(null); setExtra([]); }
  };
  // Off: a choice still to be made. On: what is searched now, changed one at a time.
  const offered = [...new Map([...state.suggestions, ...state.folders, ...extra].map((folder) => [folder.path, folder])).values()];
  const selected = enabled ? state.folders.map((folder) => folder.path) : picked ?? offered.map((folder) => folder.path);
  const choose = (path: string, on: boolean) => {
    const next = on ? [...selected, path] : selected.filter((one) => one !== path);
    if (enabled) run(() => save(true, next));
    else setPicked(next);
  };
  const add = () => run(async () => {
    const folder = await chooseFileFolder();
    if (!folder) return;
    if (enabled) return save(true, [...selected, folder.path]);
    setExtra((folders) => [...folders, folder]);
    setPicked([...selected, folder.path]);
  });
  return <SettingsSection title="File search" description="Ask Avatar to find a file or photo on this computer. Its index stays on this computer, and pictures are only looked at by models on your own computers. Passwords, keys, app data and hidden folders are never included.">
    <ToggleField label="Search files on this computer" selected={enabled} disabled={busy || (!enabled && !selected.length)}
      onChange={(on) => run(() => save(on, selected))}
      description={enabled ? "Turning this off deletes the index. Your files stay as they are." : "Choose the folders first, then turn this on."} />
    <div role="group" aria-label="Folders to search" className="grid gap-1 px-1">
      {offered.map((folder) => <CheckboxField key={folder.path} label={<>{folder.name} <span className="text-xs text-muted-foreground">{folder.location}{folder.available ? "" : " · not connected"}</span></>}
        checked={selected.includes(folder.path)} disabled={busy || (enabled && selected.length === 1 && selected[0] === folder.path)}
        onChange={(event) => choose(folder.path, event.currentTarget.checked)} />)}
    </div>
    <SettingsRow title="Another folder" control={<Button variant="outline" disabled={busy} onClick={add}>Choose folder…</Button>} />
    {enabled ? <StatusText role="status" className="px-1">{[reading(state), pictures(state)].filter(Boolean).join(" ")}</StatusText> : null}
    {message ? <StatusText role="alert" tone="error">{message}</StatusText> : null}
  </SettingsSection>;
}
