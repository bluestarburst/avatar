/**
 * Readable names for models that run on a host. Local runtimes report raw
 * identifiers (Ollama tags, Hugging Face paths, GGUF file stems); people should
 * see the model, not those mechanics.
 */

/** An Ollama copy Avatar made, such as a GPU-capped one: `avatar-<source with : . / as ->:<digest>-g20`. */
const COPY = /^avatar-(.+):[0-9a-f]{12}-[0-9a-z-]+$/;

const FAMILIES: Record<string, string> = {
  qwen: "Qwen", gemma: "Gemma", llama: "Llama", nemotron: "Nemotron", deepseek: "DeepSeek",
  mistral: "Mistral", mixtral: "Mixtral", phi: "Phi", granite: "Granite", bonsai: "Bonsai",
  inkling: "Inkling", smollm: "SmolLM", olmo: "OLMo", "gpt-oss": "GPT-OSS", glm: "GLM",
};
const VENDORS = new Set(["nvidia", "google", "meta", "microsoft", "mistralai", "qwen", "unsloth", "bartowski"]);
const DROPPED = new Set(["it", "instruct", "chat", "latest", "gguf", "hf"]);
const SIZE = /^(?:[ae])?\d+(?:\.\d+)?(?:[bmk]|gb)$/i;
const QUANT = /^(?:ud-)?(?:[iq]?q\d[a-z0-9_]*|f16|bf16|fp16|f32|ptq\d_\d|ad-iq\d_[a-z])$/i;

function capitalizeFamily(word: string): string {
  const match = /^([a-z][a-z-]*?)(\d+(?:\.\d+)*)?$/i.exec(word);
  if (!match) return word;
  const [, letters, version] = match;
  const family = FAMILIES[letters.toLowerCase()] ?? (letters.length <= 3 ? letters.toUpperCase() : letters[0].toUpperCase() + letters.slice(1));
  return version ? `${family} ${version}` : family;
}

function words(value: string): string[] {
  return value.split(/[-\s]+/).filter(Boolean);
}

/** A readable name for one model identifier, such as `qwen3.5:9b` → `Qwen 3.5 9B`. */
export function friendlyModelName(id: string): string {
  // A copy reads as its source model.
  const copy = COPY.exec(id);
  // Its name encodes the source with separators replaced; restore version dots without fusing into parameter sizes like 35b.
  const source = copy
    ? copy[1]
      .replace(/(\d)-(\d)(?![\d]*(?:[bmk]|gb)\b)/gi, "$1.$2")
      .replace(/(^|-)0-(\d+(?:[bmk]|gb)\b)/gi, "$10.$2")
      .replace(/^hf-co-(?:ggml-org|prism-ml|[^-]+)-/i, "")
    : id;
  const path = source.replace(/^hf\.co\//i, "").split("/");
  const tail = path[path.length - 1];
  const colon = tail.lastIndexOf(":");
  const name = colon >= 0 ? tail.slice(0, colon) : tail;
  const tag = colon >= 0 ? tail.slice(colon + 1) : "";
  const parts: string[] = [];
  const qualifiers: string[] = [];
  const nameWords = words(name);
  if (nameWords.length > 1 && VENDORS.has(nameWords[0].toLowerCase())) nameWords.shift();
  // A tag that is wholly a quantization (UD-Q4_K_M) stays one qualifier.
  const tagWords = QUANT.test(tag) ? [] : words(tag);
  if (!tagWords.length && tag) qualifiers.push(tag.toUpperCase());
  for (const [index, word] of [...nameWords, ...tagWords].entries()) {
    const lower = word.toLowerCase();
    if (DROPPED.has(lower)) continue;
    if (QUANT.test(word)) qualifiers.push(word.toUpperCase());
    else if (lower === "qat") qualifiers.push("QAT");
    else if (SIZE.test(word)) parts.push(word.toUpperCase());
    else if (index === 0 || /\d/.test(word) && /[a-z]/i.test(word)) parts.push(capitalizeFamily(word));
    else parts.push(/^[a-z]/.test(word) ? word[0].toUpperCase() + word.slice(1) : word);
  }
  const label = parts.join(" ").trim() || id;
  return qualifiers.length ? `${label} (${qualifiers.join(", ")})` : label;
}

export interface LocalModelOption {
  /** The identifier the host runtime serves; this is what a profile stores. */
  id: string;
  label: string;
}

/**
 * The models a person can choose on a host: each installed identifier with a
 * readable name. Avatar's own copies and QA leftovers are hidden unless one is
 * the current selection.
 */
export function presentLocalModels(ids: readonly string[], selected?: string): LocalModelOption[] {
  const options = [...new Set(ids)]
    .filter(id => id === selected || !(id.startsWith("avatar-") || id.startsWith("assistant-")))
    .map(id => ({ id, label: friendlyModelName(id) }));
  const counts = new Map<string, number>();
  for (const option of options) counts.set(option.label, (counts.get(option.label) ?? 0) + 1);
  return options
    .map(option => (counts.get(option.label) ?? 0) > 1 ? { ...option, label: `${option.label} · ${option.id}` } : option)
    .sort((left, right) => left.label.localeCompare(right.label, undefined, { numeric: true }));
}
