import { useEffect, useRef, useState } from "react";
import type { LatestReplyDiagnostics } from "@assistant/ui";

/** Characters per token for the live estimate. A finished reply shows Hermes' own count. */
const CHARS_PER_TOKEN = 4;
/** The live speed reads the last few seconds of the stream, so it follows the model's pace. */
const WINDOW_MS = 2_000;
const TICK_MS = 250;

interface LiveStream {
  runId: string;
  startedAt: string;
  text: string;
  parts: ReadonlyArray<{ kind: string; text?: string }>;
}

interface LiveRun {
  runId: string;
  state: string;
  startedAt: string | null;
}

const OPEN = new Set(["queued", "running", "cancelling"]);

/** Visible and reasoning text a reply has generated so far. */
export function generatedChars(stream: Pick<LiveStream, "text" | "parts">): number {
  let fromParts = 0;
  for (const part of stream.parts) {
    if ((part.kind === "text" || part.kind === "reasoning") && typeof part.text === "string") fromParts += part.text.length;
  }
  return Math.max(fromParts, stream.text.length);
}

type Sample = { atMs: number; chars: number };

/** Tokens per second over the samples in the trailing window, estimated from characters. */
export function liveTokensPerSecond(samples: readonly Sample[], nowMs: number): number | undefined {
  const recent = samples.filter(sample => nowMs - sample.atMs <= WINDOW_MS);
  const first = recent[0];
  const last = recent.at(-1);
  if (!first || !last || last.atMs - first.atMs < 200) return undefined;
  return (last.chars - first.chars) / CHARS_PER_TOKEN / ((last.atMs - first.atMs) / 1000);
}

/**
 * Diagnostics for the reply being written now: the route it runs on, chosen
 * before the first token, and a live speed while tokens arrive. Undefined when
 * nothing is running, so the newest finished reply speaks for itself.
 */
export function useLiveReplyDiagnostics(input: {
  runs: readonly LiveRun[] | undefined;
  streaming: readonly LiveStream[] | undefined;
  /** Routes this computer chose for its runs, by run id. */
  routes: Readonly<Record<string, string>>;
  /** What the profile's config would use, for a run whose route is not known here. */
  fallbackRoute?: string;
}): LatestReplyDiagnostics | undefined {
  const run = input.runs?.filter(row => OPEN.has(row.state)).at(-1);
  const stream = input.streaming?.filter(row => !run || row.runId === run.runId).at(-1);
  const active = run ?? (stream ? { runId: stream.runId, state: "running", startedAt: stream.startedAt } : undefined);
  const samples = useRef<{ runId?: string; rows: Sample[] }>({ rows: [] });
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), TICK_MS);
    return () => window.clearInterval(timer);
  }, [active?.runId]);

  if (!active) {
    samples.current = { rows: [] };
    return undefined;
  }
  if (samples.current.runId !== active.runId) samples.current = { runId: active.runId, rows: [] };
  const now = Math.max(nowMs, Date.now());
  const chars = stream ? generatedChars(stream) : 0;

  const routeText = input.routes[active.runId] ?? input.fallbackRoute;
  const tokens = Math.round(chars / CHARS_PER_TOKEN);
  const sinceMs = Date.parse(stream?.startedAt ?? active.startedAt ?? "");
  const elapsed = Number.isFinite(sinceMs) ? Math.max(0, (now - sinceMs) / 1000) : undefined;
  if (!chars) {
    const waiting = Number.isFinite(Date.parse(active.startedAt ?? "")) ? (now - Date.parse(active.startedAt!)) / 1000 : undefined;
    return { routeText, speed: waiting === undefined ? "starting…" : `starting… ${Math.max(0, waiting).toFixed(1)}s` };
  }
  // Sampling starts with the first text, so the wait for it does not read as slow decoding.
  const rows = samples.current.rows;
  if (!rows.length || rows.at(-1)!.chars !== chars) rows.push({ atMs: now, chars });
  while (rows.length > 2 && now - rows[0]!.atMs > WINDOW_MS * 2) rows.shift();
  const rate = liveTokensPerSecond(rows, now)
    ?? (elapsed && elapsed > 0.2 ? tokens / elapsed : undefined);
  return {
    routeText,
    speed: rate === undefined ? "generating…" : `~${rate.toFixed(1)} tok/s`,
    speedTitle: `~${tokens} tokens so far${elapsed === undefined ? "" : ` · ${elapsed.toFixed(1)}s`} · estimated while streaming`,
  };
}
