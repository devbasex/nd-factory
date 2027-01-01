import type { MachineStorage } from "@nd-factory/contracts/rows/local";
import { createClock } from "@nd-factory/core/clock";
import { createLogger } from "@nd-factory/core/log";
import type { HttpResponse } from "@nd-factory/core/dispatch";
import { describe, expect, it } from "vitest";
import { noticeSilentMachines } from "../../src/modules/machines/storage-alerts.ts";
import { bodyOf, type Env, heartbeatBody, machineRowNow, MCH, newEnv, NOW, OWNER, send, serverNonceOf } from "./machine-harness.ts";

// 所有PC のストレージの通知（#1763。docs/nd-factory/disk-space.md の「知らせ方」「連絡が途絶えたとき」）。
// ハートビートを本物の要求の照合とマシンの API の関数の権限の表で通し、通知の行・見張りの行・記録の行を偽の表で見る

const MIN = 60_000;
const storageOf = (stage: MachineStorage["stage"], free = 20_000_000_000): MachineStorage => ({
  stage,
  reasons: stage === "normal" ? [] : ["free"],
  kind: "docker_desktop_mac",
  free_bytes: free,
  total_bytes: 500_000_000_000,
  forecast_seconds: stage === "normal" ? null : 7_200,
  top: [
    { name: "outside", bytes: 300_000_000_000 },
    { name: "docker:Images", bytes: 90_000_000_000 },
    { name: "docker:Build Cache", bytes: 40_000_000_000 },
    { name: "docker:Local Volumes", bytes: 10_000_000_000 },
  ],
  measured_at: new Date(NOW).toISOString(),
});

// 1 分ごとのハートビートを続けて送る。時刻は e.clock を進めてから送る
function pc(e: Env) {
  let last: HttpResponse | null = null;
  return async (over: Record<string, unknown>, atMs?: number): Promise<Record<string, unknown>> => {
    if (atMs !== undefined) e.clock.ms = atMs;
    const response = last === null ? await send(e, { body: heartbeatBody(over, e.key) }) : await send(e, { body: heartbeatBody(over), token: String(bodyOf(last)["token"]), nonce: serverNonceOf(last) });
    expect(response.statusCode, response.body).toBe(200);
    last = response;
    return bodyOf(response);
  };
}

const noticesOf = (e: Env) => e.table.rows("notices").filter((row) => row["kind"] === "storage");
const noticeKinds = (e: Env) => noticesOf(e).map((row) => (row["storage"] as { notice: string }).notice);
const watchOf = (e: Env) => e.table.row("local", { pk: `MACHINE#${MCH}`, sk: "STORAGE_WATCH" });
const recordsOf = (e: Env) => e.table.rows("local").filter((row) => String(row["sk"]).startsWith("STORAGE_LOG#"));

describe("ハートビートでのストレージの通知", () => {
  it("注意に入ると持ち主へ 1 回知らせ、PC の名前・空き・見込み・上位 3 つを文の材料に持ち、見張りの行を置く", async () => {
    const e = await newEnv();
    const beat = pc(e);
    await beat({ storage: storageOf("attention") });
    expect(noticesOf(e)).toEqual([
      expect.objectContaining({
        pk: `USER#${OWNER}`,
        user_id: OWNER,
        kind: "storage",
        target_id: MCH,
        storage: { notice: "attention", machine_name: "acme-pc", free_bytes: 20_000_000_000, forecast_seconds: 7_200, top: storageOf("attention").top.slice(0, 3) },
        deliveries: {},
      }),
    ]);
    expect(noticesOf(e)[0]).not.toHaveProperty("project_id");
    expect(noticesOf(e)[0]?.["expire_at"]).toBe(Math.floor(Date.parse(String(noticesOf(e)[0]?.["occurred_at"])) / 1000) + 90 * 86_400);
    expect(watchOf(e)).toMatchObject({ machine_id: MCH, user_id: OWNER, purge_pending: "1" });
    expect(machineRowNow(e)).toMatchObject({ storage_alert: { level: "attention", acknowledged_at: null, normal_since: null }, storage_watched: true });
  });

  it("外の欄で届いた残りの数を、マシンの行の置き場と通知の文の材料に入れる。届かない報告は断らず、残りの数を持たせない（#3688）", async () => {
    const e = await newEnv();
    const beat = pc(e);
    await beat({ storage: storageOf("attention") });
    expect(noticesOf(e)[0]?.["storage"]).not.toHaveProperty("top_remaining");
    expect(machineRowNow(e)?.["storage"]).toEqual(storageOf("attention"));
    await beat({ storage: storageOf("throttle"), storage_top_remaining: 6 }, NOW + MIN);
    // 報告で切った 6 件と、通知で切った 1 件
    expect(noticesOf(e).map((row) => (row["storage"] as { top_remaining?: number }).top_remaining).sort()).toEqual([7, undefined]);
    expect(machineRowNow(e)?.["storage"]).toEqual({ ...storageOf("throttle"), top_remaining: 6 });
  });

  it("注意は繰り返さず、段階が上がれば知らせ、境目で下がって上がり直しても同じ段階を続けて知らせない", async () => {
    const e = await newEnv();
    const beat = pc(e);
    await beat({ storage: storageOf("attention") });
    await beat({ storage: storageOf("attention") }, NOW + 5 * 60 * MIN);
    expect(noticeKinds(e)).toEqual(["attention"]);
    await beat({ storage: storageOf("throttle") }, NOW + 5 * 60 * MIN + MIN);
    await beat({ storage: storageOf("attention") }, NOW + 5 * 60 * MIN + 2 * MIN);
    await beat({ storage: storageOf("throttle") }, NOW + 5 * 60 * MIN + 3 * MIN);
    expect(noticeKinds(e)).toEqual(["attention", "throttle"]);
  });

  it("停止は確認されるまで 30 分ごとに繰り返し、確認されたら繰り返さず、応答で確認された段階を PC に渡す", async () => {
    const e = await newEnv();
    const beat = pc(e);
    await beat({ storage: storageOf("stop", 3_000_000_000) });
    await beat({ storage: storageOf("stop", 3_000_000_000) }, NOW + 29 * MIN);
    expect(noticeKinds(e)).toEqual(["stop"]);
    await beat({ storage: storageOf("stop", 3_000_000_000) }, NOW + 30 * MIN);
    expect(noticeKinds(e)).toEqual(["stop", "stop"]);
    // 帯の「確認した」と同じ値を行に置く（操作そのものは machines.test.ts）
    const row = machineRowNow(e) as Record<string, { acknowledged_at: string | null }>;
    e.table.seed("local", { ...row, storage_alert: { ...row["storage_alert"], acknowledged_at: new Date(NOW + 31 * MIN).toISOString() } });
    const reply = await beat({ storage: storageOf("stop", 3_000_000_000) }, NOW + 61 * MIN);
    expect(noticeKinds(e)).toEqual(["stop", "stop"]);
    expect(reply["storage_acknowledged"]).toBe("stop");
  });

  it("前の版の nd ランタイムが macOS の許可の待ちを送っても、ハートビートを受け、知らせず、送った出来事は記録に残す（#1912）", async () => {
    const e = await newEnv();
    const line = { type: "os_notice", at: new Date(NOW).toISOString(), notice: "docker_settings_blocked", result: "shown" };
    await pc(e)({ docker_settings_blocked: true, storage_log: [line] });
    expect(noticesOf(e)).toEqual([]);
    expect(machineRowNow(e)).not.toHaveProperty("docker_settings_blocked");
    expect(recordsOf(e)).toEqual([expect.objectContaining({ source: "machine", lines: [line] })]);
  });

  it("予備タンクが無いことは、段階が平常でも停止と同じに知らせる", async () => {
    const e = await newEnv();
    const beat = pc(e);
    await beat({ storage: storageOf("normal", 90_000_000_000), reserve_missing: true });
    expect(noticeKinds(e)).toEqual(["reserve_missing"]);
    expect(machineRowNow(e)).toMatchObject({ reserve_missing: true });
  });

  it("平常に戻ると見張りの行を消し、1 時間とどまったら満杯のまとめを終えて、次の注意をまた知らせる", async () => {
    const e = await newEnv();
    const beat = pc(e);
    await beat({ storage: storageOf("attention") });
    await beat({ storage: storageOf("normal", 90_000_000_000) }, NOW + MIN);
    expect(watchOf(e)).toBeUndefined();
    expect(machineRowNow(e)).toMatchObject({ storage_alert: { level: "attention", normal_since: new Date(NOW + MIN).toISOString() }, storage_watched: false });
    await beat({ storage: storageOf("normal", 90_000_000_000) }, NOW + 61 * MIN);
    expect(machineRowNow(e)?.["storage_alert"]).toBeNull();
    await beat({ storage: storageOf("attention") }, NOW + 62 * MIN);
    expect(noticeKinds(e)).toEqual(["attention", "attention"]);
  });

  it("ストレージを載せない前の版の nd ランタイムからは、知らせも見張りも動かさない", async () => {
    const e = await newEnv();
    const beat = pc(e);
    await beat({});
    await beat({}, NOW + MIN);
    expect(noticesOf(e)).toEqual([]);
    expect(watchOf(e)).toBeUndefined();
    expect(machineRowNow(e)).not.toHaveProperty("storage_alert");
  });

  it("推移と出来事の行を追記の行に残して受けたと返し、求められたら持ち主の言語とマシンの名前を返す", async () => {
    const e = await newEnv();
    const beat = pc(e);
    const lines = [
      { type: "sample", at: new Date(NOW - 10 * MIN).toISOString(), free_bytes: 9_000_000_000, total_bytes: 500_000_000_000, stage: "throttle" },
      { type: "os_notice", at: new Date(NOW - 9 * MIN).toISOString(), notice: "throttle", result: "shown" },
    ];
    const reply = await beat({ storage: storageOf("throttle"), storage_log: lines, owner_wanted: true });
    expect(reply).toMatchObject({ storage_log_seen: true, owner: { language: "ja", machine_name: "acme-pc" } });
    expect(recordsOf(e)).toEqual([expect.objectContaining({ pk: `MACHINE#${MCH}`, source: "machine", lines, expire_at: Math.floor(NOW / 1000) + 90 * 86_400 })]);
    const quiet = await beat({ storage: storageOf("throttle") }, NOW + MIN);
    expect(quiet).not.toHaveProperty("storage_log_seen");
    expect(quiet).not.toHaveProperty("owner");
  });
});

describe("連絡が途絶えたとき", () => {
  const log = createLogger({ request_id: "scheduled", fn: "test", endpoint: "scheduled" }, () => {});
  // 定期ジョブの 1 回（索引から引いた見張りの行を渡す）
  const sweep = (e: Env, atMs: number) => {
    const watched = e.table.rows("local").filter((row) => row["sk"] === "STORAGE_WATCH");
    return noticeSilentMachines({ db: e.userDb, clock: createClock(() => atMs), log }, watched, () => false);
  };

  it("注意以上のまま理由の知らせなく 15 分ハートビートが無いと、途絶えの知らせを 1 回だけ出す", async () => {
    const e = await newEnv();
    const beat = pc(e);
    await beat({ storage: storageOf("throttle", 12_000_000_000) });
    await sweep(e, NOW + 14 * MIN);
    expect(noticeKinds(e)).toEqual(["throttle"]);
    await sweep(e, NOW + 15 * MIN);
    await sweep(e, NOW + 25 * MIN);
    expect(noticeKinds(e)).toEqual(["throttle", "silent"]);
    expect(noticesOf(e)[1]?.["storage"]).toMatchObject({ notice: "silent", free_bytes: 12_000_000_000 });
    expect(machineRowNow(e)).toMatchObject({ storage_silence: { since: new Date(NOW).toISOString(), ended_at: null, cause: "unknown", acknowledged_at: null } });
  });

  it.each(["user_stopped", "sleep", "shutdown"])("途絶える前に理由（%s）を知らせてきたら、知らせを出さない", async (reason) => {
    const e = await newEnv();
    const beat = pc(e);
    await beat({ storage: storageOf("stop", 3_000_000_000), offline_reason: reason });
    await sweep(e, NOW + 60 * MIN);
    expect(noticeKinds(e)).toEqual(["stop"]);
    expect(machineRowNow(e)?.["offline_reason"]).toBe(reason);
  });

  it("理由は次のハートビートで消え、直前の段階が平常なら途絶えても知らせない", async () => {
    const e = await newEnv();
    const beat = pc(e);
    await beat({ storage: storageOf("attention"), offline_reason: "sleep" });
    await beat({ storage: storageOf("normal", 90_000_000_000) }, NOW + MIN);
    expect(machineRowNow(e)?.["offline_reason"]).toBeNull();
    await sweep(e, NOW + 60 * MIN);
    expect(noticeKinds(e)).toEqual(["attention"]);
  });

  it("つながり直して届いた推移で満杯で止まっていたと分かれば、「止まっていました」を新しく知らせ、直したことを記録に残す", async () => {
    const e = await newEnv();
    const beat = pc(e);
    await beat({ storage: storageOf("throttle") });
    await sweep(e, NOW + 20 * MIN);
    const gap = [
      { type: "sample", at: new Date(NOW + 10 * MIN).toISOString(), free_bytes: 2_000_000_000, total_bytes: 500_000_000_000, stage: "stop" },
      { type: "sample", at: new Date(NOW + 40 * MIN).toISOString(), free_bytes: 30_000_000_000, total_bytes: 500_000_000_000, stage: "attention" },
    ];
    await beat({ storage: storageOf("attention", 30_000_000_000), storage_log: gap }, NOW + 45 * MIN);
    expect(noticeKinds(e)).toEqual(["throttle", "silent", "was_full"]);
    expect(machineRowNow(e)).toMatchObject({ storage_silence: { since: new Date(NOW).toISOString(), ended_at: new Date(NOW + 45 * MIN).toISOString(), cause: "storage" } });
    expect(recordsOf(e).map((row) => row["source"]).sort()).toEqual(["machine", "server"]);
  });

  it("推移からスリープしていたと分かれば理由を直すが、新しく知らせない。推移が届かなければ理由は分からないまま", async () => {
    const e = await newEnv();
    const beat = pc(e);
    await beat({ storage: storageOf("attention") });
    await sweep(e, NOW + 20 * MIN);
    await beat({ storage: storageOf("attention"), storage_log: [{ type: "asleep", at: new Date(NOW + 50 * MIN).toISOString(), from: new Date(NOW + 2 * MIN).toISOString() }] }, NOW + 51 * MIN);
    expect(noticeKinds(e)).toEqual(["attention", "silent"]);
    expect(machineRowNow(e)).toMatchObject({ storage_silence: { cause: "sleep", ended_at: new Date(NOW + 51 * MIN).toISOString() } });

    const other = await newEnv();
    const again = pc(other);
    await again({ storage: storageOf("attention") });
    await sweep(other, NOW + 20 * MIN);
    await again({ storage: storageOf("attention") }, NOW + 30 * MIN);
    expect(machineRowNow(other)).toMatchObject({ storage_silence: { cause: "unknown", ended_at: new Date(NOW + 30 * MIN).toISOString() } });
  });
});
