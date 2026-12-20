/**
 * One-shot discovery of a local model server. There is no retry loop: OpenRTC
 * owns connection lifecycle, and a missing engine is a setup fact, not a
 * transport failure.
 */

export type LocalEngineKind = "ollama" | "llamacpp" | "lmstudio" | "hermes" | "openai";

export interface LocalEngine {
  kind: LocalEngineKind;
  name: string;
  /** Origin without a trailing slash. OpenAI-compatible engines also answer on `/v1`. */
  endpoint: string;
  models: string[];
}

export interface LocalEngineCandidate {
  kind: LocalEngineKind;
  name: string;
  endpoint: string;
  protocol: "ollama" | "openai";
}

export interface DetectLocalEnginesOptions {
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  timeoutMs?: number;
  candidates?: readonly LocalEngineCandidate[];
}

const DEFAULT_CANDIDATES: readonly LocalEngineCandidate[] = [
  { kind: "ollama", name: "Ollama", endpoint: "http://127.0.0.1:11434", protocol: "ollama" },
  { kind: "llamacpp", name: "llama.cpp", endpoint: "http://127.0.0.1:8080", protocol: "openai" },
  { kind: "lmstudio", name: "LM Studio", endpoint: "http://127.0.0.1:1234", protocol: "openai" },
  { kind: "hermes", name: "Hermes", endpoint: "http://127.0.0.1:8642", protocol: "openai" },
];

export function localEngineCandidates(env: Record<string, string | undefined> = typeof process === "undefined" ? {} : process.env): LocalEngineCandidate[] {
  const candidates: LocalEngineCandidate[] = [];
  const override = env.ASSISTANT_OPENAI_BASE_URL?.trim();
  if (override) {
    candidates.push({
      kind: "openai",
      name: "OpenAI-compatible",
      endpoint: originOf(override),
      protocol: "openai",
    });
  }
  const ollamaHost = env.OLLAMA_HOST?.trim();
  candidates.push({
    kind: "ollama",
    name: "Ollama",
    endpoint: ollamaHost ? originOf(ollamaHost) : "http://127.0.0.1:11434",
    protocol: "ollama",
  });
  for (const candidate of DEFAULT_CANDIDATES) {
    if (candidate.kind === "ollama") continue;
    candidates.push(candidate);
  }
  return dedupe(candidates);
}

/** Prefer an explicit endpoint, then Ollama, then the other local servers. */
export async function detectLocalEngines(options: DetectLocalEnginesOptions = {}): Promise<LocalEngine[]> {
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 800;
  const candidates = options.candidates ?? localEngineCandidates(options.env);
  const found = await Promise.all(candidates.map((candidate) => probe(candidate, fetchImpl, timeoutMs)));
  return found.filter((engine): engine is LocalEngine => engine !== undefined);
}

export function openAiCompatibleBaseUrl(endpoint: string): string {
  const normalized = endpoint.replace(/\/+$/, "");
  return normalized.endsWith("/v1") ? normalized : `${normalized}/v1`;
}

function originOf(value: string): string {
  const withScheme = /^https?:\/\//i.test(value) ? value : `http://${value}`;
  const url = new URL(withScheme);
  url.pathname = "";
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

function dedupe(candidates: LocalEngineCandidate[]): LocalEngineCandidate[] {
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    const key = `${candidate.kind}:${candidate.endpoint}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function probe(
  candidate: LocalEngineCandidate,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<LocalEngine | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const models = candidate.protocol === "ollama"
      ? await readOllama(candidate.endpoint, fetchImpl, controller.signal)
      : await readOpenAi(candidate.endpoint, fetchImpl, controller.signal);
    if (!models) return undefined;
    return { kind: candidate.kind, name: candidate.name, endpoint: candidate.endpoint, models };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function readOllama(endpoint: string, fetchImpl: typeof fetch, signal: AbortSignal): Promise<string[] | undefined> {
  const response = await fetchImpl(`${endpoint}/api/tags`, { signal });
  if (!response.ok) return undefined;
  const body = await response.json() as { models?: Array<{ name?: string; model?: string }> };
  return (body.models ?? [])
    .map((model) => model.model ?? model.name)
    .filter((name): name is string => Boolean(name));
}

async function readOpenAi(endpoint: string, fetchImpl: typeof fetch, signal: AbortSignal): Promise<string[] | undefined> {
  const response = await fetchImpl(`${openAiCompatibleBaseUrl(endpoint)}/models`, { signal });
  if (!response.ok) return undefined;
  const body = await response.json() as { data?: Array<{ id?: string }> };
  return (body.data ?? []).map((model) => model.id).filter((id): id is string => Boolean(id));
}
