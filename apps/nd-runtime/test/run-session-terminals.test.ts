import { PassThrough } from "node:stream";
import type { SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import { createRelayEndpoint, RELAY_KINDS } from "@nd-factory/core/editor-relay";
import { decodeTerminalReply } from "@nd-factory/core/terminal-relay";
import { afterEach, beforeEach, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import type { Harness } from "./fixtures/run-harness.ts";
import { createStridedHarness } from "./fixtures/strided-harness.ts";

// ターミナルパネルの、API とのやり取り（docs/nd-factory/terminal-panel.md の「API の操作」）。シェルの動きは session-terminals.test.ts にある

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000b1";
const TERMINAL = "trm_01890a5d-ac96-774b-bcce-000000000001";
const TYPED = "acme-typed-marker";

let h: Harness;
let relay: WebSocketServer;
beforeEach(async () => {
  h = await createStridedHarness({ server: { interval: 2 } });
  relay = new WebSocketServer({ port: 0, host: "127.0.0.1" });
});
afterEach(async () => {
  for (const client of relay.clients) client.terminate();
  relay.close();
  await h.cleanup();
});

it("ターミナルの指示を読めると知らせ、開いている ID をハートビートに載せる。中継が切れたらすぐ指示を読み、close を受けた ID を載せなくする", { timeout: 30_000 }, async () => {
  const editor = { session_id: SES, editor_id: "edt_01890a5d-ac96-774b-bcce-000000000001", repository: "acme/web", relay_url: "wss://relay.example.com/acme-test-ws", ticket: "T".repeat(43) };
  const give = (body: object): void => void h.server.fixed.set("session_instructions/list", { status: 200, body: { instructions: [], request_interval_seconds: 2, ...body } });
  const sent = (path: string): Record<string, unknown>[] => h.server.http.requests.filter((req) => req.path.endsWith(path)).map(({ body }) => JSON.parse(body.toString("utf8")) as Record<string, unknown>);
  const reported = () => (sent("/heartbeats/create").at(-1)?.["terminals"] as { ids: string[] } | undefined)?.ids;

  const replies: unknown[] = [];
  relay.once("connection", (ws) => {
    const made = createRelayEndpoint("browser", { send: (text) => ws.send(text) }, (items) => replies.push(...items.filter(({ kind }) => kind === RELAY_KINDS.terminal).map(({ data }) => decodeTerminalReply(data))));
    ws.on("message", (data: Buffer) => void made.then((endpoint) => endpoint.receive(data.toString("utf8"))));
    void made.then((endpoint) => {
      endpoint.start();
      for (const body of [{ op: "open", terminal_id: TERMINAL, cols: 80, rows: 24 }, { op: "input", data: TYPED }]) endpoint.send({ channel: 1, kind: RELAY_KINDS.terminal, data: new TextEncoder().encode(JSON.stringify(body)) });
    });
  });
  give({ editors: [editor], terminals: [{ session_id: SES, terminal_id: TERMINAL, action: "open" }] });
  // 中身の無い止める指示で、始めの指示を読ませる
  h.server.sessionInstructions = [{ session_id: SES, generation: 1, kind: "stop", repository: "acme/web", branch: null, confirmed: null } as unknown as SessionInstruction];
  h.start({
    // Docker の接続先が引けないので、シェルは起きない
    sessionDocker: async (args) => ({ code: args[0] === "context" ? 1 : 0, stdout: args[0] === "info" ? "{}" : "", stderr: "" }),
    editorConnect: () => new WebSocket(`ws://127.0.0.1:${(relay.address() as { port: number }).port}`),
    editorExec: async () => ({ stream: new PassThrough(), kill: () => undefined }),
  });
  await h.runUntil(() => replies.length > 0 && reported()?.includes(TERMINAL) === true);
  expect(sent("/session_instructions/list").at(-1)).toMatchObject({ editors: true, terminals: true });

  h.server.sessionInstructions = [];
  await h.runUntil(() => h.server.http.requests.at(-1)?.path.endsWith("/heartbeats/create") === true);
  const asked = sent("/session_instructions/list").length;
  give({ terminals: [{ session_id: SES, terminal_id: TERMINAL, action: "close" }] });
  for (const client of relay.clients) client.terminate();
  // 応答にも合図にも has_session_instructions は無く、切れたことだけで読みに行く
  await h.runUntil(() => sent("/session_instructions/list").length > asked && reported()?.length === 0);

  expect([...h.io.err, ...h.io.out, ...h.server.http.requests.map(({ body }) => body.toString("utf8"))].join("\n")).not.toContain(TYPED);
});
