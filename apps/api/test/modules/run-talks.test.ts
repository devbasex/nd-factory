import { createHash } from "node:crypto";
import type { SessionReport } from "@nd-factory/contracts/machine-endpoint";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { queuesHeartbeat, sessionInstructions, sessionReportsCreate } from "../../src/modules/local/containers.ts";
import { readInputs } from "../../src/modules/local/inputs.ts";
import { readSessions } from "../../src/modules/local/rows.ts";
import { markTalkViewed, runTalkChunkCreate, runTalkViewed } from "../../src/modules/local/run-talks.ts";
import { bodyOf, heartbeatBody, MCH as ENDPOINT_MCH, newEnv, send } from "./machine-harness.ts";
import { delegation, human, MCH, MEMBER, OWNER, PRJ, world } from "./world.ts";

// 実行の会話の会話ログ（#1458。session-queues.md の「実行の会話の履歴」）。開いた会話だけを受け、手元の会話とは別の行に置き、
// 進捗のパネルの読み出し（run_talk_messages.list）のほかには出ない

const TALK = "0b6c1f0e-1d2a-4c3b-9e8f-7a6b5c4d3e2f";
const LIMIT = 1024 * 1024 * 1024;

const setup = () => {
  const w = world();
  w.machine(MCH, OWNER, { containers: "ready" });
  const machineRow = () => w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` }) as unknown as MachineRow;
  const running = async (): Promise<Id<"ses">> => {
    const created = await w.call(human(OWNER), "session_containers.create", { project_id: PRJ, machine_id: MCH, repository: "acme/web" });
    const session = created.item["session_id"] as Id<"ses">;
    const generation = (await sessionInstructions(w.db, machineRow(), { withTeams: false, withSecrets: true, withConsultations: true, withRuns: true, withClis: false, nowMs: w.now.ms })).instructions.find((i) => i.session_id === session)?.generation ?? 1;
    expect(await sessionReportsCreate(w.db, MCH, [{ session_id: session, generation, kind: "running" } as SessionReport], w.now.ms)).toEqual(["recorded"]);
    return session;
  };
  const readTalk = (session_id: string, principal = human(OWNER), more: object = {}) => w.read(principal, "run_talk_messages.list", { machine_id: MCH, session_id, talk: TALK, ...more });
  // nd ランタイムが送るチャンク 1 つ
  const chunk = (session_id: string, offset: number, text: string) => {
    const bytes = Buffer.from(text);
    return { session_id, talk: TALK, offset, length: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), body: bytes.toString("base64") };
  };
  // チャンクを照らし、受けたら書く（エンドポイントがマシンの行の照合と 1 回で書く書き込み）
  const deliver = async (body: unknown) => {
    const result = await runTalkChunkCreate(w.db, machineRow(), body, w.now.ms, LIMIT);
    if (result.kind === "ok") for (const item of result.writes) await w.db.transactWrite([item]);
    return result;
  };
  return { ...w, machineRow, running, readTalk, chunk, deliver };
};

const LINE = `${JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "設計を書きました" }] } })}\n`;
// 会話ログの位置はバイトで数える
const BYTES = Buffer.byteLength(LINE);

describe("実行の会話の会話ログ（#1458）", () => {
  it("持ち主が開いた会話だけを受け、続きの位置を照らし、読み出しで古い順に返す", async () => {
    const at = setup();
    const ses = await at.running();
    // 開いていない会話は受けない
    expect(await at.deliver(at.chunk(ses, 0, LINE))).toMatchObject({ kind: "ok", result: { result: "closed", next_offset: 0 } });
    expect((await at.readTalk(ses)).items).toEqual([]);
    expect(await runTalkViewed(at.db, MCH, at.now.ms)).toEqual({ session_id: ses, talk: TALK, offset: 0 });

    expect(await at.deliver(at.chunk(ses, 0, LINE))).toMatchObject({ kind: "ok", result: { result: "stored", next_offset: BYTES } });
    expect(await at.deliver(at.chunk(ses, 0, LINE))).toMatchObject({ result: { result: "duplicate", next_offset: BYTES } });
    expect(await at.deliver(at.chunk(ses, BYTES + 5, LINE))).toMatchObject({ result: { result: "offset_gap", next_offset: BYTES } });
    expect(await at.deliver(at.chunk(ses, BYTES, LINE))).toMatchObject({ result: { result: "stored" } });
    expect(await runTalkViewed(at.db, MCH, at.now.ms)).toEqual({ session_id: ses, talk: TALK, offset: BYTES * 2 });

    const read = await at.readTalk(ses);
    expect(read.items.map((row) => [row["offset"], Buffer.from(String(row["body"]), "base64").toString()])).toEqual([
      [0, LINE],
      [BYTES, LINE],
    ]);
    // 続きから読む
    expect((await at.readTalk(ses, human(OWNER), { cursor: String(BYTES) })).items.map((row) => row["offset"])).toEqual([BYTES]);
  });

  it("本文の長さか SHA-256 がメタデータと合わないチャンクは、形の誤りとして断る", async () => {
    const at = setup();
    const ses = await at.running();
    await markTalkViewed(at.db, MCH, ses, TALK, at.now.ms);
    expect(await at.deliver({ ...at.chunk(ses, 0, LINE), sha256: "0".repeat(64) })).toEqual({ kind: "invalid" });
    expect(await at.deliver({ ...at.chunk(ses, 0, LINE), length: BYTES + 1 })).toEqual({ kind: "invalid" });
  });

  it("開いてから 60 秒読まなければ、閉じたものとして受けない", async () => {
    const at = setup();
    const ses = await at.running();
    await at.readTalk(ses);
    at.now.ms += 61_000;
    expect(await runTalkViewed(at.db, MCH, at.now.ms)).toBeNull();
    expect(await at.deliver(at.chunk(ses, 0, LINE))).toMatchObject({ result: { result: "closed" } });
  });

  it("持ち主でない人には、会話があることも見せず、委任の読み出しでは送らせない", async () => {
    const at = setup();
    const ses = await at.running();
    await markTalkViewed(at.db, MCH, ses, TALK, at.now.ms);
    await at.deliver(at.chunk(ses, 0, LINE));
    at.now.ms += 61_000;
    expect((await at.readTalk(ses, human(MEMBER))).items).toEqual([]);
    // 範囲に自分の手元のマシンを選んだ委任は読めるが、nd ランタイムに送らせない
    const scoped = delegation(OWNER);
    expect((await at.readTalk(ses, { ...scoped, scope: { ...(scoped as { scope: object }).scope, localMachines: true } } as typeof scoped)).items).toHaveLength(1);
    expect(await runTalkViewed(at.db, MCH, at.now.ms)).toBeNull();
  });

  it("実行の会話は、セッションの一覧・検索・通知・承認待ち・問い合わせの頼む先・セッションの数が読む手元の会話の行と入力に出ない", async () => {
    const at = setup();
    const ses = await at.running();
    await at.readTalk(ses);
    await at.deliver(at.chunk(ses, 0, LINE));
    await queuesHeartbeat(at.db, MCH, [{ session_id: ses, queue: { command: "supervisor", status_version: "1", state: "running", concurrency: 1, running: 0, items: [], runs: [], talks: [{ form: "secretary", session: TALK, steps: ["judge"], started_at: "2026-01-02T00:00:00.000Z", ended_at: null, keep_until: null, transcript: true, fallback: null }] } }], at.now.ms);
    expect((await at.readTalk(ses)).items).toHaveLength(1);
    // 手元の会話の行（一覧・検索・通知・承認待ち・頼む先・セッションの数はこの行から引く）は作らない
    expect(await readSessions(at.db, MCH)).toEqual([]);
    expect((await at.read(human(OWNER), "local_sessions.list", {})).items).toEqual([]);
    expect((await at.read(human(OWNER), "local_sessions.list", { state: "active" })).items).toEqual([]);
    // 会話への入力（頼む先への文）も作らない
    expect(await readInputs(at.db, MCH, at.now.ms)).toEqual([]);
    // 承認待ちの数も増えない
    expect((await at.read(human(OWNER), "approvals.list", {})).items).toEqual([]);
    // 手元の会話を読む操作からは、会話の ID を知っていても読めない
    expect(await at.call(human(OWNER), "local_messages.list", { machine_id: MCH, container_id: ses, session_id: TALK }, false)).toMatchObject({ ok: false, status: 404 });
    // 実行の会話の行は TALK# の行だけで、SESSION# の行は無い
    const sks = at.table.rows("local").map((row) => String(row["sk"]));
    expect(sks.filter((sk) => sk.startsWith("TALK#"))).toHaveLength(1);
    expect(sks.filter((sk) => sk.startsWith("SESSION#"))).toEqual([]);
  });

  it("セッションを削除すると、実行の会話の会話ログも消える", async () => {
    const at = setup();
    const ses = await at.running();
    await at.readTalk(ses);
    await at.deliver(at.chunk(ses, 0, LINE));
    expect(at.table.rows("local").filter((row) => String(row["sk"]).startsWith("TALK#"))).toHaveLength(1);
    const generation = (await sessionInstructions(at.db, at.machineRow(), { withTeams: false, withSecrets: true, withConsultations: true, withRuns: true, withClis: false, nowMs: at.now.ms })).instructions.find((i) => i.session_id === ses)?.generation ?? 1;
    await at.call(human(OWNER), "session_containers.delete", { machine_id: MCH, session_id: ses }, false);
    const next = (await sessionInstructions(at.db, at.machineRow(), { withTeams: false, withSecrets: true, withConsultations: true, withRuns: true, withClis: false, nowMs: at.now.ms })).instructions.find((i) => i.session_id === ses)?.generation ?? generation;
    await sessionReportsCreate(at.db, MCH, [{ session_id: ses, generation: next, kind: "deleted" } as SessionReport], at.now.ms);
    expect(at.table.rows("local").filter((row) => String(row["sk"]).startsWith("TALK#"))).toEqual([]);
  });

  it("HTTP の経路で、ハートビートの応答に開いている会話と次に受ける位置を載せ、会話ログのチャンクを受ける", async () => {
    const session_id = `ses_0193${"0".repeat(4)}-7c2a-7d10-8f3e-0000000a7777`;
    const unopened = await newEnv();
    expect(bodyOf(await send(unopened, { body: heartbeatBody({}, unopened.key) }))["run_talk_viewed"]).toBeUndefined();
    const e = await newEnv();
    await markTalkViewed(e.userDb, ENDPOINT_MCH, session_id, TALK, e.clock.ms);
    const heartbeat = await send(e, { body: heartbeatBody({}, e.key) });
    expect(heartbeat.statusCode).toBe(200);
    expect(bodyOf(heartbeat)["run_talk_viewed"]).toEqual({ session_id, talk: TALK, offset: 0 });
  });
});
