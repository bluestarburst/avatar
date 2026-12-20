/**
 * Known incompatibilities for runtimes Avatar does not own.
 *
 * Avatar never auto-updates an external Hermes, Ollama, llama.cpp or Strata
 * install. These entries exist only so Settings and startup can warn when a
 * specific version is missing a required API or feature Avatar already uses.
 */

export type ExternalRuntimeKind = "hermes" | "llamacpp" | "ollama" | "strata";

export interface ExternalRuntimeWarning {
  runtime: ExternalRuntimeKind;
  title: string;
  description: string;
}

/** Avatar's pinned Hermes release; external installs below this miss the 1.0.0 contract. */
export const QUALIFIED_HERMES_VERSION = "1.0.0";

/** Oldest llama.cpp build curated models may require (`QUALIFIED_ENGINE` in hermes_local_runtime.py). */
export const QUALIFIED_LLAMACPP_BUILD = 12969;

/** Compare dotted numeric versions. Null when either side is not comparable. */
export function compareDottedVersion(left: string, right: string): number | null {
  const parse = (value: string) => {
    const parts = value.trim().replace(/^v/i, "").split(".").map((part) => {
      const match = /^(\d+)/.exec(part);
      return match ? Number(match[1]) : NaN;
    });
    return parts.length && parts.every((part) => Number.isFinite(part)) ? parts : null;
  };
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return null;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const delta = (a[index] ?? 0) - (b[index] ?? 0);
    if (delta !== 0) return delta < 0 ? -1 : 1;
  }
  return 0;
}

/** Parse `b12969` / `12969` style llama.cpp tags. */
export function parseLlamaCppBuild(tag: string | null | undefined): number | null {
  if (!tag) return null;
  const match = /b?(\d{3,})/i.exec(tag.trim());
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

/**
 * Warnings for an externally owned runtime. Empty when Avatar manages the
 * runtime, the version is unknown, or the version still meets the pin.
 */
export function externalRuntimeWarnings(input: {
  hermes?: { ownership?: "managed" | "existing" | null; version?: string | null };
  llamacpp?: { ownership?: "managed" | "existing" | "external" | null; engineTag?: string | null; updateAvailable?: boolean };
}): ExternalRuntimeWarning[] {
  const warnings: ExternalRuntimeWarning[] = [];
  const hermes = input.hermes;
  if (hermes?.ownership === "existing" && hermes.version) {
    const order = compareDottedVersion(hermes.version, QUALIFIED_HERMES_VERSION);
    if (order !== null && order < 0) {
      warnings.push({
        runtime: "hermes",
        title: "External Hermes is behind Avatar",
        description: `This Hermes ${hermes.version} build is missing APIs Avatar expects from ${QUALIFIED_HERMES_VERSION}. Update Hermes yourself, or switch to Avatar-managed Hermes in Settings.`,
      });
    }
  }
  const engine = input.llamacpp;
  // External/existing engines only: managed llama.cpp is updated with Avatar.
  if (engine && engine.ownership && engine.ownership !== "managed") {
    const build = parseLlamaCppBuild(engine.engineTag);
    if (build !== null && build < QUALIFIED_LLAMACPP_BUILD) {
      warnings.push({
        runtime: "llamacpp",
        title: "External llama.cpp is behind Avatar",
        description: `This engine (${engine.engineTag}) is older than b${QUALIFIED_LLAMACPP_BUILD}. Curated models that need that build will stay blocked until you upgrade the engine outside Avatar.`,
      });
    }
  }
  return warnings;
}
