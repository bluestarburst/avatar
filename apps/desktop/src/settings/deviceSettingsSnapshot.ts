import type { DeviceModelCatalog } from "@assistant/core/harness-fleet";

export interface DeviceMemoryEnvelope {
  modelId: string;
  peakRamBytes?: number;
  peakVramBytes?: number;
  servedContextTokens?: number;
  runtimeRevision?: string;
}

export interface DeviceView {
  engines: { kind: string; name: string; endpoint: string; models: string[] }[];
  installedModels: string[];
  hardware: {
    ramBytes: number | null;
    vramBytes: number | null;
    gpu: string | null;
    memoryKind?: "host" | "dedicated" | "unified";
    arch?: string;
    osVersion?: string;
    gpuDriver?: string;
  };
  envelopes?: DeviceMemoryEnvelope[];
  voiceModel: "pocket" | "omnivoice";
  /** Share of GPU (or unified) memory local models may use. Missing means 75%. */
  maxVramPercent?: number;
}

/** Resolve a saved tag against the verified inventory for its engine. */
export function resolveLocalModel(view: DeviceView, engine: string, model: string): string | undefined {
  return view.engines.find(item => item.kind === engine)?.models.includes(model) ? model : undefined;
}

/** The host's native catalog supplies model connection IDs used for routing. */
export function deviceSettingsSnapshot(input: {
  /** Engines found on this computer: probed servers and Avatar llama.cpp. */
  engines: readonly { kind: string; name: string; endpoint: string; models: readonly string[] }[];
  catalog?: DeviceModelCatalog;
  installedModels?: readonly string[];
  ramBytes?: number;
  vramBytes?: number;
  gpu?: string | null;
  memoryKind?: DeviceView["hardware"]["memoryKind"];
  arch?: string;
  osVersion?: string;
  gpuDriver?: string;
  envelopes?: readonly DeviceMemoryEnvelope[];
  voiceModel: DeviceView["voiceModel"];
  maxVramPercent?: number;
}): DeviceView {
  const engines = (input.catalog?.connections ?? []).flatMap(connection => {
    if (connection.kind !== "local" || !connection.configured) return [];
    const models = connection.models.filter(model => model.ready).map(model => model.model);
    return models.length ? [{ kind: connection.connectionId, name: connection.name, endpoint: "", models }] : [];
  });
  for (const engine of input.engines) {
    const native = engines.find(item => item.kind === engine.kind);
    if (!native) engines.push({ ...engine, models: [...engine.models] });
    else native.models = [...new Set([...native.models, ...engine.models])];
  }
  const installed = [...new Set([...(input.installedModels ?? []), ...engines.flatMap(engine => engine.models)])].slice(0, 64);
  const envelopes = (input.envelopes ?? []).filter((envelope) => envelope.modelId).slice(0, 64).map((envelope) => ({
    modelId: envelope.modelId,
    ...(typeof envelope.peakRamBytes === "number" ? { peakRamBytes: Math.floor(envelope.peakRamBytes) } : {}),
    ...(typeof envelope.peakVramBytes === "number" ? { peakVramBytes: Math.floor(envelope.peakVramBytes) } : {}),
    ...(typeof envelope.servedContextTokens === "number" ? { servedContextTokens: Math.floor(envelope.servedContextTokens) } : {}),
    ...(envelope.runtimeRevision ? { runtimeRevision: envelope.runtimeRevision.slice(0, 64) } : {}),
  }));
  const arch = input.arch?.trim().slice(0, 32) || undefined;
  const osVersion = input.osVersion?.trim().slice(0, 64) || undefined;
  const gpuDriver = input.gpuDriver?.trim().slice(0, 96) || undefined;
  return {
    engines: engines.slice(0, 8).map((engine) => ({
      kind: engine.kind,
      name: engine.name,
      endpoint: engine.endpoint,
      models: engine.models.slice(0, 64),
    })),
    installedModels: installed,
    hardware: {
      ramBytes: input.ramBytes ?? null,
      vramBytes: input.vramBytes ?? null,
      gpu: input.gpu ?? null,
      ...(input.memoryKind ? { memoryKind: input.memoryKind } : {}),
      ...(arch ? { arch } : {}),
      ...(osVersion ? { osVersion } : {}),
      ...(gpuDriver ? { gpuDriver } : {}),
    },
    ...(envelopes.length ? { envelopes } : {}),
    voiceModel: input.voiceModel,
    ...(Number.isInteger(input.maxVramPercent) && input.maxVramPercent! >= 25 && input.maxVramPercent! <= 95
      ? { maxVramPercent: input.maxVramPercent } : {}),
  };
}
