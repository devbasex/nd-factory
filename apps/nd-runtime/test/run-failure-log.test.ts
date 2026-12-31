import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createClock } from "@nd-factory/core/clock";
import { makeInstallation } from "../../../packages/core/test/fakes/response-keys.ts";
import type { CommandRunner } from "../src/command.ts";
import { pauseCommand, readRuntimeStatus } from "../src/status.ts";
import { CONTAINER_ID, createHarness, type Harness } from "./fixtures/run-harness.ts";
import { jsonlLine, writeSessionFile } from "./fixtures/sessions.ts";
import { startSocketServer, type FakeSocketServer } from "./fixtures/websocket.ts";
import { waitUntil } from "./fixtures/wait.ts";

// サーバーへの要求の失敗と、起こす合図の切断の理由を、ログの行に残す（docs/nd-factory/runtime-log-reading.md の「今のログに足りない行」）

let h: Harness;
let ws: FakeSocketServer | undefined;
afterEach(async () => {
  await h.cleanup();
  await ws?.close();
  ws = undefined;
});

type Line = Readonly<Record<string, unknown>>;
const HEARTBEAT = "heartbeats/create";
const RESULTS = "approval_answer_results/create";
const SES_A = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const SES_B = "ses_01890a5d-ac96-774b-bcce-0000000000b2";
const UNAVAILABLE = { status: 503, body: { type: "about:blank", status: 503, reason: "unavailable" } };

const lines = (name: string, kind?: string): Line[] => h.io.err.flatMap((text) => (text.startsWith("{") ? [JSON.parse(text) as Line] : [])).filter((line) => line["msg"] === name && (kind === undefined || line["kind"] === kind));
const sent = (route: string): number => h.server.paths.filter((path) => path.endsWith(route)).length;
const at = (line: Line): number => Date.parse(String(line["ts"] ?? line["time"]));

/** 動いていないセッションへの承認の答え。渡せなかった結果を、そのセッションの分として送る */
const answerFor = (container_id: `ses_${string}`, tail: string) =>
  ({ kind: "approval", answer_id: `01890a5d-ac96-774b-bcce-0000000000${tail}`, container_id, repository: "acme/web", issue: 12, digest: "0".repeat(64), word: "approved", reason: null }) as const;
const sessionDocker: CommandRunner = async (args) => ({ code: ["version", "ps", "image"].includes(args[0] ?? "") ? 0 : 1, stdout: args[0] === "version" ? "29.0.0" : "", stderr: "" });

describe("要求の失敗の行", { timeout: 30_000 }, () => {
  it("503 が続くと理由・始まった時刻・続いた回数を残し、通ると続いた長さと回数を残す。同じ行は 1 分に 1 回までで、間引いた失敗も数える", async () => {
    h = await createHarness({ server: { interval: 60 } });
    h.server.fixed.set(HEARTBEAT, UNAVAILABLE);
    h.start();
    await h.runUntil(() => sent(HEARTBEAT) >= 1);
    await h.runFor(200_000);
    const failed = lines("send_failed", "heartbeat");
    expect(failed[0]).toMatchObject({ reason: "503", status: 503, api_reason: "unavailable", failures: 1 });
    const since = failed[0]!["since"];
    expect(new Date(String(since)).toISOString()).toBe(since);
    expect(new Set(failed.map((line) => line["since"]))).toEqual(new Set([since]));

    // 200 秒に 1 分に 1 回までなら、多くて 4 行。間引いた分だけ、行の数より回数が大きい
    expect(failed.length).toBeGreaterThanOrEqual(2);
    expect(failed.length).toBeLessThanOrEqual(4);
    expect(failed.at(-1)!["failures"]).toBeGreaterThan(failed.length);

    expect((await readRuntimeStatus(h.dir))?.last_failure).toMatchObject({ reason: "503" });

    const failures = sent(HEARTBEAT);
    h.server.fixed.delete(HEARTBEAT);
    await h.runUntil(() => lines("send_recovered").length > 0);
    await h.settle();
    expect((await readRuntimeStatus(h.dir))?.last_failure).toBeNull();
    const [recovered] = lines("send_recovered", "heartbeat");
    expect(recovered).toMatchObject({ since, failures });
    expect(recovered!["lasted_ms"]).toBeGreaterThanOrEqual(200_000);
    expect(recovered).not.toHaveProperty("session_id");
  });

  it("API の署名のある 503 と、署名の無い 503 を、署名の有無で見分けられる", async () => {
    const api = await makeInstallation(createClock(() => h.clock.now()));
    h = await createHarness({ server: { interval: 60 } });
    h.server.signer = api.sign;
    h.start();
    await h.runUntil(() => sent(HEARTBEAT) >= 1);
    h.server.fixed.set(HEARTBEAT, UNAVAILABLE);
    await h.runUntil(() => lines("send_failed", "heartbeat").length === 1);
    h.server.signer = null;
    h.server.fixed.set(HEARTBEAT, { status: 503, body: { message: "Service Unavailable" } });
    await h.runUntil(() => lines("send_failed", "heartbeat").length === 2);
    expect(lines("send_failed", "heartbeat")).toEqual([
      expect.objectContaining({ status: 503, signed: true, api_reason: "unavailable" }),
      expect.objectContaining({ status: 503, signed: false, api_reason: null }),
    ]);
  });

  it("セッションの分を運ぶ要求の失敗は、運んだセッションごとに ID を持ち、PC 全体の要求の失敗は持たない", async () => {
    h = await createHarness({ server: { interval: 60 } });
    h.server.answers.push(answerFor(SES_A, "a1"), answerFor(SES_B, "b2"));
    h.server.fixed.set(RESULTS, UNAVAILABLE);
    h.start({ sessionDocker });
    await h.runUntil(() => new Set(lines("send_failed", "answer_results").map((line) => line["session_id"])).size === 2);
    h.server.fixed.set(HEARTBEAT, UNAVAILABLE);
    await h.runUntil(() => lines("send_failed", "heartbeat").length > 0);
    expect(new Set(lines("send_failed", "answer_results").map((line) => line["session_id"]))).toEqual(new Set([SES_A, SES_B]));
    for (const line of lines("send_failed", "heartbeat")) expect(line).not.toHaveProperty("session_id");

    h.server.fixed.clear();
    await h.runUntil(() => lines("send_recovered", "answer_results").length === 2);
    expect(new Set(lines("send_recovered", "answer_results").map((line) => line["session_id"]))).toEqual(new Set([SES_A, SES_B]));
  });

  it.each([
    ["パス", "/home/alice/.claude/projects/app.jsonl"],
    ["文", "会話の中身がここに入った"],
    ["認証の値", "ndm_AbCdEf0123456789AbCdEf0123456789AbCdEf01234"],
    ["長い値", "a".repeat(65)],
  ])("応答の理由が名前の形でなければ（%s）、本文のどの値も残さない", async (_name, reason) => {
    h = await createHarness({ server: { interval: 60 } });
    h.server.fixed.set(HEARTBEAT, { status: 503, body: { type: "about:blank", status: 503, reason, detail: "本文の詳しい文" } });
    h.start();
    await h.runUntil(() => lines("send_failed", "heartbeat").length > 0);
    h.server.fixed.delete(HEARTBEAT);
    await h.runUntil(() => lines("send_recovered").length > 0);
    expect(lines("send_failed", "heartbeat")[0]).toMatchObject({ status: 503, api_reason: null });
    const all = h.io.err.join("\n");
    expect(all).not.toContain(reason);
    expect(all).not.toContain("本文の詳しい文");
  });
});

describe("会話の送信が途切れた行", { timeout: 30_000 }, () => {
  const CHUNKS = "local_messages/create";
  /** 会話が 1 つあり、送れている nd ランタイム。返す関数は、会話ログに 1 行足す */
  const startTalk = async (): Promise<() => Promise<void>> => {
    h = await createHarness({ server: { interval: 2 } });
    const path = join(h.fake.projects, "-work-app", "talk.jsonl");
    await writeFile(path, jsonlLine(1));
    await writeSessionFile(h.fake.relay, { id: "w-talk", containerId: CONTAINER_ID, role: "organizer", transcriptPath: path });
    h.start();
    await h.runUntil(() => sent(CHUNKS) >= 1);
    return async () => await appendFile(path, jsonlLine(2));
  };

  it.each([
    ["503 が続く", "backoff", UNAVAILABLE],
    ["量の上限に当たる", "limited", { status: 429, body: { type: "about:blank", status: 429, reason: "storage_limit" } }],
  ])("%sと、始まった時刻・長さ・理由を残し、送れたら終わりを残す", async (_name, reason, answer) => {
    const say = await startTalk();
    h.server.fixed.set(CHUNKS, answer);
    const since = h.clock.now();
    await say();
    await h.runFor(100_000);
    const during = lines("chunks_held");
    expect(during.length).toBeGreaterThanOrEqual(1);
    expect(during.length).toBeLessThanOrEqual(2);
    expect(during[0]).toMatchObject({ session_id: CONTAINER_ID, reason, ended: false });
    expect(Date.parse(String(during[0]!["since"])) - since).toBeLessThanOrEqual(5_000);

    h.server.fixed.clear();
    await h.runUntil(() => lines("chunks_held").some((line) => line["ended"] === true));
    expect(lines("chunks_held").at(-1)).toMatchObject({ reason, since: during[0]!["since"] });
    expect(lines("chunks_held").at(-1)!["lasted_ms"]).toBeGreaterThanOrEqual(95_000);
    expect(JSON.stringify(lines("chunks_held"))).not.toContain("jsonl");
  });

  it("送れなかった分が残ったまま一時停止すると、一時停止を理由に残す", async () => {
    const say = await startTalk();
    h.server.fixed.set(CHUNKS, UNAVAILABLE);
    await say();
    await h.runUntil(() => lines("send_failed", "chunk").length > 0);
    await pauseCommand(h.dir, h.io.io, { nowMs: h.clock.now });
    await h.runFor(60_000);
    expect(lines("chunks_held")).toMatchObject([{ session_id: CONTAINER_ID, reason: "paused", ended: false }]);
  });

  it("ふだんの間隔で送れているときと、送るものが無いときは残さない", async () => {
    const say = await startTalk();
    for (let i = 0; i < 4; i += 1) {
      await say();
      await h.runFor(40_000);
    }
    expect(sent(CHUNKS)).toBeGreaterThanOrEqual(5);
    expect(lines("chunks_held")).toEqual([]);
  });
});

describe("起こす合図の切断の行", { timeout: 30_000 }, () => {
  const connect = async (deps: Parameters<Harness["start"]>[0] = {}): Promise<FakeSocketServer> => {
    ws = await startSocketServer();
    h = await createHarness({ server: { interval: 60, socketUrl: ws.url } });
    h.start(deps);
    await h.runUntil(() => ws!.open() === 1 && lines("wake_connected").length === 1);
    return ws;
  };
  const firstClosed = async (): Promise<Line> => {
    await waitUntil(() => lines("wake_closed").length > 0);
    return lines("wake_closed")[0]!;
  };

  it("相手が終了の番号を付けて切ると、番号と時刻を残す", async () => {
    (await connect()).closeAll(1001);
    const line = await firstClosed();
    expect(line).toMatchObject({ reason: "closed", close_code: 1001 });
    expect(at(line)).not.toBeNaN();
  });

  it("回線の誤りで切れると、誤りの名前だけを残し、接続先は残さない", async () => {
    const server = await connect();
    server.resetAll();
    expect(await firstClosed()).toMatchObject({ error: "ECONNRESET" });
    await server.close();
    await h.runUntil(() => lines("wake_closed").some((line) => line["reason"] === "error"));
    expect(lines("wake_closed").find((line) => line["reason"] === "error")).toMatchObject({ error: "ECONNREFUSED" });
    expect(JSON.stringify(lines("wake_closed"))).not.toContain("127.0.0.1");
  });

  it("応えなくなると、相手から切られたときと違う理由を残す", async () => {
    (await connect({ pingMs: 20, pongTimeoutMs: 40 })).silenceAll();
    expect(await firstClosed()).toMatchObject({ reason: "pong_timeout" });
  });

  it("握手を拒まれると、また違う理由と状態コードを残す", async () => {
    ws = await startSocketServer();
    ws.rejectWith(503);
    h = await createHarness({ server: { interval: 60, socketUrl: ws.url } });
    h.start();
    await h.runUntil(() => lines("wake_closed").length > 0);
    expect(lines("wake_closed")[0]).toMatchObject({ reason: "rejected", status: 503 });
  });
});
