import { createServer, type Server } from "node:http";
import { afterEach, expect, it } from "vitest";
import { detectLocalEngines, openAiCompatibleBaseUrl, type LocalEngine } from "../src/localEngineProbe.js";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  })));
});

it("prefers a running OpenAI-compatible server and lets two clients chat with it", async () => {
  const seen: string[] = [];
  const endpoint = await listen((request, response) => {
    if (request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "local-test" }] }));
      return;
    }
    if (request.url === "/v1/chat/completions" && request.method === "POST") {
      const chunks: Buffer[] = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString()) as { messages?: Array<{ content?: string }> };
        seen.push(body.messages?.[0]?.content ?? "");
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ choices: [{ message: { content: `echo:${body.messages?.[0]?.content}` } }] }));
      });
      return;
    }
    response.writeHead(404);
    response.end();
  });

  const engines = await detectLocalEngines({
    candidates: [{ kind: "lmstudio", name: "LM Studio", endpoint, protocol: "openai" }],
    timeoutMs: 1000,
  });
  expect(engines).toEqual([{ kind: "lmstudio", name: "LM Studio", endpoint, models: ["local-test"] }]);

  const [first, second] = await Promise.all([
    chat(engines[0]!, "hello from windows"),
    chat(engines[0]!, "hello from mac"),
  ]);
  expect(first).toBe("echo:hello from windows");
  expect(second).toBe("echo:hello from mac");
  expect(seen).toEqual(["hello from windows", "hello from mac"]);
});

it("reads Ollama tags and ignores a server that is down", async () => {
  const endpoint = await listen((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ models: [{ name: "qwen3.5:0.8b" }] }));
  });
  const engines = await detectLocalEngines({
    candidates: [
      { kind: "ollama", name: "Ollama", endpoint, protocol: "ollama" },
      { kind: "llamacpp", name: "llama.cpp", endpoint: "http://127.0.0.1:1", protocol: "openai" },
    ],
    timeoutMs: 300,
  });
  expect(engines.map((engine) => engine.kind)).toEqual(["ollama"]);
  expect(engines[0]?.models).toEqual(["qwen3.5:0.8b"]);
  expect(openAiCompatibleBaseUrl(`${endpoint}/v1`)).toBe(`${endpoint}/v1`);
});

function chat(engine: LocalEngine, text: string): Promise<string> {
  return fetch(`${openAiCompatibleBaseUrl(engine.endpoint)}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: engine.models[0], messages: [{ role: "user", content: text }] }),
  }).then(async (response) => {
    const body = await response.json() as { choices: Array<{ message: { content: string } }> };
    return body.choices[0]!.message.content;
  });
}

function listen(handler: Parameters<typeof createServer>[0]): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("expected a tcp port");
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}
