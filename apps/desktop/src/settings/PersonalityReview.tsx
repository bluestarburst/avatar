import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";

interface Item { id: string; kind: string; value: Record<string, unknown>; status: string; reason: string; evidence: string[] }
interface Mind {
  style: { mood?: { name: string; level: number } };
  traits: Record<string, number>;
  traitGoals?: Record<string, number>;
  interests: { label: string }[];
  discoveries: { id: string; topic: string; summary: string }[];
  suggestions: Item[];
  learned: Item[];
}

export function PersonalityReview() {
  const [mind, setMind] = useState<Mind>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function refresh(change?: object) {
    setBusy(true);
    setError("");
    try {
      if (change) await invoke("assistant_desktop_mind_change", { change });
      setMind(await invoke<Mind>("assistant_desktop_mind_read"));
    } catch (cause) { setError(String(cause)); }
    finally { setBusy(false); }
  }
  useEffect(() => { void refresh(); }, []);
  const mood = mind?.style.mood;
  return <fieldset disabled={busy} className="grid gap-3 text-sm">
    <legend className="font-semibold">Personality on this computer</legend>
    {error && <p role="alert">{error}</p>}
    {mind && <>
      <p>Mood · {mood && mood.level > 0 ? mood.name : "Neutral"}</p>
      <p>Traits · {Object.entries(mind.traits).map(([k,v]) => k + " " + Math.round(v*100) + "%" + (mind.traitGoals?.[k] === undefined ? "" : " (moving to " + Math.round(mind.traitGoals[k]*100) + "%, up to 5% a week)")).join(", ") || "Default"}</p>
      <p>Interests · {mind.interests.map(i => i.label).join(", ") || "None yet"}</p>
      {mind.discoveries.map(d => <details key={d.id}><summary>{d.topic}</summary>{d.summary}</details>)}
      {mind.suggestions.filter(s => s.status === "pending").map(s =>
        <section key={s.id}><strong>Suggested {s.kind}</strong>
          <p>{Object.values(s.value).join(" · ")}</p><p>{s.reason}</p>
          { [true,false].map(accept => <button className="mr-4 underline" key={String(accept)}
            onClick={() => void refresh({action:"review", id:s.id, accept})}>{accept ? "Accept" : "Dismiss"}</button>) }
        </section>)}
      {mind.learned.map(s => <p key={s.id}>Accepted {s.kind} · {Object.values(s.value).join(" · ")}{" "}
        <button className="underline" onClick={() => void refresh({action:"forget",id:s.id})}>Forget</button></p>)}
      <button className="text-left underline" onClick={() => {
        if (window.confirm("Reset all learned preferences, mood, suggestions and discoveries on this computer?"))
          void refresh({action:"reset",scope:"all"});
      }}>Reset personality</button>
    </>}
  </fieldset>;
}
