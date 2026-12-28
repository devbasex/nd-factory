import { createServer } from "node:http";
import { createInterface } from "node:readline";

// 本物の Claude Code の相手をする偽物。結合のテスト（plugins.integration.test.ts）が、セッションのコンテナの中へ写して node で起こす。
// `api` は Claude の API で、利用者の文にある「call <道具> <JSON> END」の道具を 1 回だけ呼ばせる。`mcp` は、2 つの数を足す標準入出力の MCP サーバー

type Part = { readonly type: string; readonly text?: string; readonly content?: unknown };
type Message = { readonly role: string; readonly content: string | readonly Part[] };

const API_PORT = 8099;
const CALL = /call (\S+) (\{.*?\}) END/;

function serveApi(): void {
  createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    request.on("end", () => {
      if (!request.url?.startsWith("/v1/messages") || request.url.includes("count_tokens")) {
        response.writeHead(request.url?.includes("count_tokens") === true ? 200 : 404, { "content-type": "application/json" }).end('{"input_tokens":10}');
        return;
      }
      const { messages, model } = JSON.parse(body) as { messages: readonly Message[]; model: string };
      // 利用者の文の後に、Claude Code が案内を別のメッセージで足すことがある
      const parts = messages.slice(messages.findLastIndex(({ role }) => role === "assistant") + 1).flatMap(({ content }): readonly Part[] => (typeof content === "string" ? [{ type: "text", text: content }] : content));
      const call = parts.some((part) => part.type === "tool_result") ? null : CALL.exec(parts.map((part) => part.text ?? "").join("\n"));
      const block = call === null ? { type: "text", text: "" } : { type: "tool_use", id: `toolu_${Date.now()}`, name: call[1], input: {} };
      const delta = call === null ? { type: "text_delta", text: "DONE" } : { type: "input_json_delta", partial_json: call[2] };
      const send = (type: string, data: object) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      response.writeHead(200, { "content-type": "text/event-stream" });
      // 会話の長さは、利用者の文でなく、使った量の申告で決まる
      const usage = { input_tokens: 10, cache_read_input_tokens: Number(process.env["USED_TOKENS"] ?? 0), cache_creation_input_tokens: 0, output_tokens: 1 };
      send("message_start", { message: { id: `msg_${Date.now()}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage } });
      send("content_block_start", { index: 0, content_block: block });
      send("content_block_delta", { index: 0, delta });
      send("content_block_stop", { index: 0 });
      send("message_delta", { delta: { stop_reason: call === null ? "end_turn" : "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } });
      send("message_stop", {});
      response.end();
    });
  }).listen(API_PORT, "127.0.0.1");
}

type Request = { readonly id?: number; readonly method: string; readonly params?: { readonly protocolVersion?: string; readonly arguments?: { readonly a: number; readonly b: number } } };

function resultOf({ method, params }: Request): object {
  if (method === "initialize") return { protocolVersion: params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "adder", version: "1.0.0" } };
  if (method === "tools/list") return { tools: [{ name: "add", description: "2 つの数を足す", inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } } } }] };
  if (method === "tools/call") return { content: [{ type: "text", text: String((params?.arguments?.a ?? 0) + (params?.arguments?.b ?? 0)) }] };
  return {};
}

function serveMcp(): void {
  createInterface({ input: process.stdin }).on("line", (line) => {
    const request = JSON.parse(line) as Request;
    if (request.id !== undefined) process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: resultOf(request) })}\n`);
  });
}

if (process.argv[2] === "api") serveApi();
else serveMcp();
