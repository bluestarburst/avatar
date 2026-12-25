import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";

interface Activity { id: string; kind: string; topic: string; summary: string; links: string[]; atMs: number; outcome: string }
interface Project { id: string; title: string; note: string; next: string; state: string; files: string[] }
interface Mind {
  activities: Activity[];
  notebook: Project[];
  files: { name: string; bytes: number }[];
  doing?: { kind: string; project: string } | null;
}

const DID: Record<string, string> = { explore: "Explored", research: "Researched", learn: "Learned", play: "Played", make: "Made", test: "Tested", rest: "Rested" };
const DOES: Record<string, string> = { explore: "Exploring", research: "Researching", learn: "Learning", play: "Playing", make: "Making", test: "Testing" };
const ENDED: Record<string, string> = { interrupted: "stopped when you came back", unfinished: "not finished" };

/** Hobbies in settings: everything Avatar did in its free time, what it still has open and what it made, all of it erasable. */
export function FreeTimeReview() {
  const [mind, setMind] = useState<Mind>();
  const [open, setOpen] = useState<{ name: string; text: string }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function run(work: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try { await work(); } catch (cause) { setError(String(cause)); }
    // Also after an error: what was erased here is gone, even when Hermes could not follow yet.
    try { setMind(await invoke<Mind>("assistant_desktop_mind_read")); } catch (cause) { setError(String(cause)); }
    setBusy(false);
  }
  useEffect(() => { void run(async () => undefined); }, []);
  const erase = (id: string) => void run(async () => { setOpen(undefined); await invoke("assistant_desktop_mind_change", { change: { action: "forget", id } }); });
  const going = mind?.notebook.filter(project => project.state === "open") ?? [];
  if (!mind || !(mind.activities.length || mind.notebook.length || mind.files.length)) {
    return error ? <p role="alert" className="text-sm">{error}</p> : null;
  }
  const doing = mind.doing && mind.notebook.find(project => project.id === mind.doing?.project);
  return <fieldset disabled={busy} className="grid gap-3 text-sm">
    <legend className="font-semibold">What Avatar has been up to</legend>
    {error && <p role="alert">{error}</p>}
    {doing && <p>{DOES[mind.doing!.kind]} now · {doing.title}</p>}
    {mind.activities.map(activity => <details key={activity.id}>
      <summary>{DID[activity.kind] ?? activity.kind}{activity.kind === "rest" ? "" : ` · ${activity.topic}`} · {new Date(activity.atMs).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}
        {ENDED[activity.outcome] ? ` · ${ENDED[activity.outcome]}` : ""}</summary>
      {activity.summary && <p>{activity.summary}</p>}
      {activity.links.map(link => <p key={link} className="break-all">{link}</p>)}
      <button className="underline" onClick={() => erase(activity.id)}>Erase</button>
    </details>)}
    {going.length > 0 && <p className="font-semibold">Still going on</p>}
    {going.map(project => <p key={project.id}>{project.title}{project.next ? ` · next: ${project.next}` : ""}{" "}
      <button className="underline" onClick={() => erase(project.id)}>Erase with its files</button></p>)}
    {mind.files.length > 0 && <p className="font-semibold">Avatar's folder</p>}
    {mind.files.map(({ name }) => <div key={name}>
      <button className="underline" aria-expanded={open?.name === name} onClick={() => open?.name === name ? setOpen(undefined)
        : void run(async () => setOpen({ name, text: await invoke<string>("assistant_desktop_mind_file", { name }) }))}>{name}</button>
      {/* A drawing is shown as an image, where nothing in it can run. */}
      {open?.name === name && (name.toLowerCase().endsWith(".svg")
        ? <img alt={name} className="max-h-80 max-w-full bg-white" src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(open.text)}`} />
        : <pre className="max-h-80 overflow-auto whitespace-pre-wrap">{open.text}</pre>)}
    </div>)}
    <button className="text-left underline" onClick={() => {
      if (window.confirm("Erase everything from Avatar's hobbies on this computer, with its notebook and its folder?"))
        void run(async () => { setOpen(undefined); await invoke("assistant_desktop_mind_change", { change: { action: "reset", scope: "hobbies" } }); });
    }}>Erase everything</button>
  </fieldset>;
}
