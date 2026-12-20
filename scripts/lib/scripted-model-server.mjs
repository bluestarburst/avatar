// A minimal OpenAI-compatible model server for native E2E. The caller decides
// every reply from the request alone, so Hermes' real agent loop calls its real
// tools with no model nondeterminism.
import { createServer } from "node:http";

export const SCRIPTED_MODEL = "avatar-e2e-scripted";

/** Plain text of one OpenAI message, whether its content is a string or parts. */
export function messageText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("");
}

/**
 * `respond(body)` returns `{ content }`, `{ toolCalls: [{ name, arguments }] }`
 * or either with `delayMs` / a `hold` promise that settles before answering.
 */
export async function startScriptedModelServer({ respond, onRequest, port = 0, models = [SCRIPTED_MODEL] } = {}) {
  const requests = [];
  let sequence = 0;
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, "http://127.0.0.1").pathname;
    if (request.method === "GET" && (path === "/v1/models" || path === "/models")) {
      return json(response, 200, {
        object: "list",
        data: models.map(id => ({ id, object: "model", owned_by: "e2e", context_length: 131072 })),
      });
    }
    if (request.method !== "POST" || !path.endsWith("/chat/completions")) {
      return json(response, 404, { error: { message: "not found" } });
    }
    let raw = "";
    for await (const chunk of request) raw += chunk;
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return json(response, 400, { error: { message: "invalid JSON" } });
    }
    const record = { index: ++sequence, receivedAt: Date.now(), body };
    requests.push(record);
    let reply;
    try {
      reply = (await respond(body, record)) ?? { content: "ready" };
      if (reply.delayMs) await new Promise((done) => setTimeout(done, reply.delayMs));
      if (reply.hold) await reply.hold;
    } catch (error) {
      return json(response, 500, { error: { message: String(error?.message ?? error) } });
    }
    record.reply = { content: reply.content, toolCalls: reply.toolCalls };
    onRequest?.(record);
    if (response.destroyed) return undefined;
    const id = `chatcmpl-e2e-${record.index}`;
    const toolCalls = (reply.toolCalls ?? []).map((call, index) => ({
      index,
      id: `call_e2e_${record.index}_${index}`,
      type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
    }));
    const finish = toolCalls.length ? "tool_calls" : "stop";
    const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
    const base = { id, created: Math.floor(Date.now() / 1000), model: body.model ?? SCRIPTED_MODEL };
    if (!body.stream) {
      return json(response, 200, {
        ...base,
        object: "chat.completion",
        choices: [{
          index: 0,
          finish_reason: finish,
          message: {
            role: "assistant",
            content: reply.content ?? null,
            ...(toolCalls.length ? { tool_calls: toolCalls.map(({ index, ...call }) => call) } : {}),
          },
        }],
        usage,
      });
    }
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const send = (choices, extra = {}) => response.write(
      `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices, ...extra })}\n\n`,
    );
    send([{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }]);
    if (reply.content) send([{ index: 0, delta: { content: reply.content }, finish_reason: null }]);
    if (toolCalls.length) send([{ index: 0, delta: { tool_calls: toolCalls }, finish_reason: null }]);
    send([{ index: 0, delta: {}, finish_reason: finish }]);
    if (body.stream_options?.include_usage) send([], { usage });
    response.end("data: [DONE]\n\n");
    return undefined;
  });
  await new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(port, "127.0.0.1", done);
  });
  const bound = server.address().port;
  return {
    port: bound,
    baseUrl: `http://127.0.0.1:${bound}/v1`,
    requests,
    close: () => new Promise((done) => {
      server.closeAllConnections();
      server.close(done);
    }),
  };
}

function json(response, status, value) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}
