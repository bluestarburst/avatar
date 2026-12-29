import { getOllamaStatus, installOllama, startOllama, pullOllamaModel, type NativeOllamaStatus } from "./tauriBridge.js";

/** Uses the desktop's native installer and pull handler; never changes Hermes bindings. */
export async function prepareLocalModel(
  model: string, report: (message: string) => void,
  beforePull?: (status: NativeOllamaStatus) => Promise<void>,
): Promise<NativeOllamaStatus> {
  report(`Checking ${model}…`);
  let status = await getOllamaStatus(model);
  if (!status) throw new Error("Model setup is available in the desktop app.");
  if (status.provider === "external") throw new Error("This profile needs an Ollama model. Select a model supported by Ollama.");
  if (!status.installed) {
    report("Installing Ollama…");
    if (!await installOllama()) throw new Error("Ollama installation is unavailable.");
    status = await getOllamaStatus(model) ?? status;
  }
  if (!status.serverReachable) {
    report("Starting Ollama…");
    await startOllama();
    status = await getOllamaStatus(model) ?? status;
  }
  if (beforePull) {
    await beforePull(status);
    status = await getOllamaStatus(model) ?? status;
  }
  if (!status.serverReachable) throw new Error("Ollama did not start. Check the selected installation in Settings → Computer.");
  if (!status.models.includes(model)) {
    report(`Downloading ${model}…`);
    if (!await pullOllamaModel(model)) throw new Error("The model download is unavailable.");
    report(`Verifying ${model}…`);
    status = await getOllamaStatus(model);
  }
  if (status?.status !== "ready" || !status.models.includes(model)) {
    throw new Error(`${model} is not ready. Check the model server and try again.`);
  }
  return status;
}
