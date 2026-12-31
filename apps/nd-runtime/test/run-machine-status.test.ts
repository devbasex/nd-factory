import { machineStatus } from "@nd-factory/contracts/machine-status";
import type { SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import { createRelayEndpoint, RELAY_KINDS } from "@nd-factory/core/editor-relay";
import { afterEach, beforeEach, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import type { Harness } from "./fixtures/run-harness.ts";
import { createStridedHarness } from "./fixtures/strided-harness.ts";

// 「ステータス」パネルの中継の、API とのやり取り（docs/nd-factory/detail/machine-status.md）。測り方は machine-status.test.ts にある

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

it("指示で受けた中継へつなぎ、測った値を中継だけで返す。API へは送らない", { timeout: 30_000 }, async () => {
  const replies: string[] = [];
  relay.once("connection", (ws) => {
    const made = createRelayEndpoint("browser", { send: (text) => ws.send(text) }, (items) => replies.push(...items.filter(({ kind }) => kind === RELAY_KINDS.status).map(({ data }) => new TextDecoder().decode(data))));
    ws.on("message", (data: Buffer) => void made.then((endpoint) => endpoint.receive(data.toString("utf8"))));
    void made.then((endpoint) => {
      endpoint.start();
      endpoint.send({ channel: 1, kind: RELAY_KINDS.status, data: new TextEncoder().encode(JSON.stringify({ op: "measure" })) });
    });
  });
  const status = { editor_id: "edt_01890a5d-ac96-774b-bcce-000000000001", relay_url: "wss://relay.example.com/acme-test-ws", ticket: "T".repeat(43) };
  h.server.fixed.set("session_instructions/list", { status: 200, body: { instructions: [], machine_statuses: [status], request_interval_seconds: 2 } });
  // 中身の無い止める指示で、始めの指示を読ませる
  h.server.sessionInstructions = [{ session_id: "ses_01890a5d-ac96-774b-bcce-0000000000b1", generation: 1, kind: "stop", repository: "acme/web", branch: null, confirmed: null } as unknown as SessionInstruction];
  h.start({
    // Docker の接続先が引けないので、コンテナの一覧は読めない
    sessionDocker: async (args) => ({ code: args[0] === "context" ? 1 : 0, stdout: args[0] === "info" ? "{}" : "", stderr: "" }),
    editorConnect: () => new WebSocket(`ws://127.0.0.1:${(relay.address() as { port: number }).port}`),
  });
  await h.runUntil(() => replies.length > 0);

  expect(machineStatus.parse(JSON.parse(replies[0]!))).toMatchObject({ sessions: null, other_containers: null });
  const bodies = h.server.http.requests.map(({ path, body }) => ({ path, text: body.toString("utf8") }));
  expect(JSON.parse(bodies.find(({ path }) => path.endsWith("/session_instructions/list"))!.text)).toMatchObject({ machine_statuses: true });
  expect(bodies.filter(({ text }) => text.includes("next_after_seconds"))).toEqual([]);
});

it("ハートビートの応答で頼まれたら 1 回測り、並んだ頼みの全部に、次の間隔を待たずに 1 回だけ返す", { timeout: 30_000 }, async () => {
  const READS = ["01890a5d-ac96-774b-bcce-0000000000d1", "01890a5d-ac96-774b-bcce-0000000000d2"];
  await h.cleanup();
  h = await createStridedHarness({ server: { interval: 60 } });
  h.server.machineStatusWanted = [...READS];
  h.start({ sessionDocker: async (args) => ({ code: args[0] === "context" ? 1 : 0, stdout: args[0] === "info" ? "{}" : "", stderr: "" }) });
  const startedAt = h.clock.now();
  const results = () => h.server.heartbeats.flatMap(({ machine_status_result: result }) => (result === undefined ? [] : [result]));
  await h.runUntil(() => results().length > 0);
  expect(h.clock.now() - startedAt).toBeLessThan(60_000);
  expect(results()).toMatchObject([{ read_ids: READS, status: { sessions: null, other_containers: null } }]);
  const count = h.server.heartbeats.length;
  await h.runUntil(() => h.server.heartbeats.length >= count + 2);
  expect(results()).toHaveLength(1);
});
