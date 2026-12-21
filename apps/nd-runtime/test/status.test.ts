import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OUTDATED_FILE } from "../src/client.ts";
import { readState, writeState } from "../src/state.ts";
import {
  confirmServiceReached,
  PAUSE_LOG_FILE,
  PAUSE_LOG_LOCK,
  PAUSED_FILE,
  pauseCommand,
  readPauseLog,
  resumeCommand,
  RUNTIME_STATUS_FILE,
  statusCommand,
  updatePauseLog,
  writeRuntimeStatus,
  type PauseRecord,
  type RuntimeSnapshot,
} from "../src/status.ts";
import { fakeIo, MACHINE_ID, TOKEN } from "./support.ts";

let root: string;
let dir: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-runtime-status-"));
  dir = join(root, "state");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** 動いていない（使われていない）プロセスの ID */
const DEAD_PID = "99999999";
const CONVERSATION = "会話の中身の見本の文";

async function registered(): Promise<void> {
  await writeState(dir, {
    api: "https://api.example.com",
    token: TOKEN,
    machine_id: MACHINE_ID,
    machine_state: "online",
    key_storage: "file",
    server_nonce: "server-nonce-0001",
  });
}

/** `run` が動いている形（ロックの持ち主がこのプロセス）にする */
async function runAlive(): Promise<void> {
  await writeFile(join(dir, "lock"), String(process.pid), { mode: 0o600 });
}

function sampleSnapshot(over: Partial<RuntimeSnapshot> = {}): RuntimeSnapshot {
  return {
    version: "0.1.0",
    pid: process.pid,
    started_at: "2026-12-10T01:00:00.000Z",
    paused: false,
    limited: null,
    last_request_at: "2026-12-10T01:05:00.000Z",
    last_ok_at: "2026-12-10T01:05:00.000Z",
    sessions: [
      { container_id: "c0-aaaaaa", session_id: "w-org", name: "オーガナイザー", role: "organizer", state: "sending", has_status: true, transcript_path: "/nd-relay/c0-aaaaaa/projects/p/a.jsonl" },
      { container_id: "c0-aaaaaa", session_id: "w-quiet", name: "秘密の作業", role: "conductor", state: "no_relay" },
      { container_id: "c0-aaaaaa", session_id: "w-bad", state: "rejected", reason: "outside_volume" },
      { container_id: "c1-aaaaaa", container_name: "開発 1", session_id: "w-c1", name: "実装", role: "conductor", state: "sending", has_status: false },
    ],
    collector: "running",
    containers: [{ container_id: "c1-aaaaaa", container_name: "開発 1", state: "running", changed_at: "2026-12-10T01:04:00.000Z" }],
    log_dir: join(dir, "logs"),
    log_error: false,
    ...over,
  };
}

describe("statusCommand", () => {
  it("置き場ごとに送っている・送らない（ND_RUNTIME_NO_RELAY）・読めない（理由）のセッションと、収集コンテナの状態と、最後に送った時刻を出し、会話の中身と token を出さない", async () => {
    await registered();
    await runAlive();
    await writeRuntimeStatus(dir, sampleSnapshot());
    const fake = fakeIo({ home: root });
    expect(await statusCommand(dir, { json: false }, fake.io)).toBe(0);
    const text = fake.out.join("\n");
    expect(text).toContain(MACHINE_ID);
    expect(text).toContain("キーの保存先 file");
    expect(text).toContain("常駐: 動いています（バージョン 0.1.0");
    expect(text).toContain("コンテナ c0-aaaaaa:");
    expect(text).toContain("w-org（オーガナイザー・organizer）: 送っている・status あり");
    expect(text).toContain("w-quiet（秘密の作業・conductor）: 送らない（ND_RUNTIME_NO_RELAY）");
    expect(text).toContain("w-bad: 読めない（outside_volume）");
    expect(text).toContain("コンテナ c1-aaaaaa（開発 1）:");
    expect(text).toContain("収集コンテナ: running");
    expect(text).toContain("c1-aaaaaa（開発 1）: 動いている（最後に変わった時刻 2026-12-10T01:04:00.000Z）");
    expect(text).toContain("最終送信: 2026-12-10T01:05:00.000Z・サービスの最終受信: 2026-12-10T01:05:00.000Z");
    expect(text).toContain(`ログ: ${join(dir, "logs")}`);
    expect(text).not.toContain(TOKEN.split(".")[2]!);
    expect(text).not.toContain("server-nonce-0001");
    expect(text).not.toContain(CONVERSATION);
  });

  it("開発コンテナの、ラッパーの ID の分からない読めない分は「（ID なし）」で出す", async () => {
    await registered();
    await runAlive();
    await writeRuntimeStatus(dir, sampleSnapshot({ sessions: [{ container_id: "c1-aaaaaa", session_id: "", state: "rejected", reason: "outside_volume" }] }));
    const fake = fakeIo({ home: root });
    await statusCommand(dir, { json: false }, fake.io);
    expect(fake.out.join("\n")).toContain("    （ID なし）: 読めない（outside_volume）");
  });

  it("現状固定（#1413）: 動いている間の出力の行を、この順に出す", async () => {
    await registered();
    await runAlive();
    await writeRuntimeStatus(dir, sampleSnapshot());
    const fake = fakeIo({ home: root });
    expect(await statusCommand(dir, { json: false }, fake.io)).toBe(0);
    expect(fake.out).toEqual([
      `登録: PC ${MACHINE_ID}・接続先 https://api.example.com・PC の状態 online・キーの保存先 file`,
      "常駐: 動いています（バージョン 0.1.0、起動 2026-12-10T01:00:00.000Z）",
      "一時停止: していません",
      "最終送信: 2026-12-10T01:05:00.000Z・サービスの最終受信: 2026-12-10T01:05:00.000Z",
      "セッション:",
      "  コンテナ c0-aaaaaa:",
      "    w-org（オーガナイザー・organizer）: 送っている・status あり",
      "    w-quiet（秘密の作業・conductor）: 送らない（ND_RUNTIME_NO_RELAY）",
      "    w-bad: 読めない（outside_volume）",
      "  コンテナ c1-aaaaaa（開発 1）:",
      "    w-c1（実装・conductor）: 送っている",
      "収集コンテナ: running",
      "  c1-aaaaaa（開発 1）: 動いている（最後に変わった時刻 2026-12-10T01:04:00.000Z）",
      `ログ: ${join(dir, "logs")}`,
    ]);
  });

  it("現状固定（#1413）: --json の欄をこの順に出す", async () => {
    await registered();
    await runAlive();
    await writeRuntimeStatus(dir, sampleSnapshot());
    const fake = fakeIo({ home: root });
    expect(await statusCommand(dir, { json: true }, fake.io)).toBe(0);
    expect(Object.keys(JSON.parse(fake.out.join("\n")) as object)).toEqual([
      "registration",
      "runtime",
      "send_declined",
      "paused",
      "rest",
      "pause_log_unreadable",
      "outdated",
      "limited",
      "last_request_at",
      "last_ok_at",
      "signing_failed",
      "sessions",
      "collector",
      "log_dir",
      "log_error",
    ]);
  });

  it("--json は同じ中身を JSON で出す", async () => {
    await registered();
    await runAlive();
    const snapshot = sampleSnapshot();
    await writeRuntimeStatus(dir, snapshot);
    const fake = fakeIo({ home: root });
    expect(await statusCommand(dir, { json: true }, fake.io)).toBe(0);
    const report = JSON.parse(fake.out.join("\n")) as Record<string, unknown>;
    expect(report["registration"]).toEqual({ machine_id: MACHINE_ID, api: "https://api.example.com", machine_state: "online", key_storage: "file" });
    expect(report["runtime"]).toMatchObject({ running: true, version: "0.1.0" });
    expect(report["sessions"]).toEqual(snapshot.sessions);
    expect(report["collector"]).toEqual({ state: "running", containers: snapshot.containers });
    expect(report["last_ok_at"]).toBe("2026-12-10T01:05:00.000Z");
    expect(report["paused"]).toBeNull();
    expect(JSON.stringify(report)).not.toContain(TOKEN.split(".")[2]!);
  });

  it("一時停止の間は「一時停止中」と止めた時刻を出す", async () => {
    await registered();
    await runAlive();
    await writeRuntimeStatus(dir, sampleSnapshot({ paused: true }));
    await pauseCommand(dir, fakeIo({ home: root }).io, { nowMs: () => Date.parse("2026-12-10T02:00:00Z") });
    const fake = fakeIo({ home: root });
    await statusCommand(dir, { json: false }, fake.io);
    expect(fake.out.join("\n")).toContain("一時停止: 一時停止中（止めた時刻 2026-12-10T02:00:00.000Z）");
  });

  it("印が無くても再開の時刻の無い記録が残れば「一時停止中」と記録の止めた時刻を出す（run と同じ判定）", async () => {
    await registered();
    await updatePauseLog(dir, () => [{ paused_at: Date.parse("2026-12-10T02:00:00Z"), converted: [] }]);
    const fake = fakeIo({ home: root });
    await statusCommand(dir, { json: false }, fake.io);
    expect(fake.out.join("\n")).toContain("一時停止: 一時停止中（止めた時刻 2026-12-10T02:00:00.000Z）");
  });

  it("一時停止の記録を読めなければ、送るのを止めていることと記録のパスを出す", async () => {
    await registered();
    await writeFile(join(dir, PAUSE_LOG_FILE), "{壊れた");
    const fake = fakeIo({ home: root });
    expect(await statusCommand(dir, { json: false }, fake.io)).toBe(0);
    expect(fake.out.join("\n")).toContain(`一時停止の記録を読めないので、送るのを止めています: ${join(dir, PAUSE_LOG_FILE)}`);
  });

  it("register で「続けない」を選んだ状態では、会話を送らないことと直し方を出す", async () => {
    await registered();
    const state = await readState(dir);
    await writeState(dir, { ...state!, send_declined: true });
    const fake = fakeIo({ home: root });
    await statusCommand(dir, { json: false }, fake.io);
    expect(fake.out.join("\n")).toContain("会話の送信: しない（register で「続けない」を選んでいます");
    const json = fakeIo({ home: root });
    await statusCommand(dir, { json: true }, json.io);
    expect(JSON.parse(json.out.join("\n"))).toMatchObject({ send_declined: true });
  });

  it("outdated.json があれば更新の案内と最小の版を、429 の待ちの間は上限の種類と再開の時刻を出す", async () => {
    await registered();
    await runAlive();
    const until = new Date(Date.now() + 3_600_000).toISOString();
    await writeRuntimeStatus(dir, sampleSnapshot({ limited: { kind: "storage_limit", until } }));
    await writeFile(join(dir, OUTDATED_FILE), JSON.stringify({ min_version: "0.2.0" }));
    const fake = fakeIo({ home: root });
    await statusCommand(dir, { json: false }, fake.io);
    const text = fake.out.join("\n");
    expect(text).toContain("nd ランタイムを更新してください（必要なバージョン 0.2.0）");
    expect(text).toContain(`送る量の上限で待っています（storage_limit、再開 ${until}）`);
  });

  it.each([
    ["secure_enclave", "画面にログインしていない間は使えません", "--key-storage file"],
    ["tpm", "/dev/tpmrm0", "--key-storage file"],
    ["file", "device-key.jwk", "読めるか"],
  ] as const)("端末キー（%s）で署名できなければ、署名できないことと理由と直し方を出す（#1129）", async (store, hint, fix) => {
    await registered();
    await runAlive();
    const failure = { at: "2026-12-10T01:06:00.000Z", key_storage: store, detail: "終了コード 1: CryptoTokenKit Code=-3" };
    await writeRuntimeStatus(dir, sampleSnapshot({ last_ok_at: null, signing_failed: failure }));
    const fake = fakeIo({ home: root });
    await statusCommand(dir, { json: false }, fake.io);
    const text = fake.out.join("\n");
    expect(text).toContain(`署名: 端末キー（${store}）で署名できないので、要求を送れません（最後に失敗 2026-12-10T01:06:00.000Z。理由: 終了コード 1: CryptoTokenKit Code=-3）`);
    expect(text).toContain(hint);
    expect(text).toContain(fix);
    const json = fakeIo({ home: root });
    await statusCommand(dir, { json: true }, json.io);
    expect(JSON.parse(json.out.join("\n"))).toMatchObject({ signing_failed: failure });
  });

  describe("confirmServiceReached（登録の最後の確かめ。#1129）", () => {
    const SINCE = Date.parse("2026-12-10T01:00:00.000Z");
    const confirm = async (snapshot: RuntimeSnapshot | null, opts: { alive?: boolean } = {}) => {
      await registered();
      if (opts.alive === true) await runAlive();
      if (snapshot !== null) await writeRuntimeStatus(dir, snapshot);
      const fake = fakeIo({ home: root });
      let at = SINCE;
      const waits: number[] = [];
      const ok = await confirmServiceReached(dir, SINCE, fake.io, { nowMs: () => at, sleep: async (ms) => void (waits.push(ms), (at += ms)), waitMs: 10_000 });
      return { ok, text: [...fake.out, ...fake.err].join("\n"), err: fake.err.join("\n"), waits };
    };

    it("確かめ始めた後にサービスが受けていれば true", async () => {
      const result = await confirm(sampleSnapshot({ last_ok_at: "2026-12-10T01:00:05.000Z" }), { alive: true });
      expect(result.ok).toBe(true);
      expect(result.text).toContain("常駐サービスからの要求がサービスに届きました");
    });

    it("署名できなければ、待たずに、署名できないことと直し方を出して false", async () => {
      const failure = { at: "2026-12-10T01:00:03.000Z", key_storage: "secure_enclave" as const, detail: "終了コード 1: CryptoTokenKit Code=-3" };
      const result = await confirm(sampleSnapshot({ last_ok_at: null, signing_failed: failure }), { alive: true });
      expect(result.ok).toBe(false);
      expect(result.waits).toEqual([]);
      expect(result.err).toContain("署名: 端末キー（secure_enclave）で署名できないので、要求を送れません");
      expect(result.err).toContain("--key-storage file");
    });

    it("確かめ始めた後に起きた常駐が止まっていれば、止まった理由を出して false", async () => {
      const result = await confirm(sampleSnapshot({ started_at: "2026-12-10T01:00:01.000Z", last_ok_at: null, stopped: { reason: "reregister", exit_code: 3 } }));
      expect(result.ok).toBe(false);
      expect(result.err).toContain("常駐サービスが止まりました: reregister（終了コード 3）");
    });

    it("前の回に受けた時刻と止まった記録では決めず、待っても届かなければ status を案内して false", async () => {
      const result = await confirm(sampleSnapshot({ started_at: "2026-12-10T00:00:00.000Z", last_ok_at: "2026-12-10T00:59:00.000Z", stopped: { reason: "signal", exit_code: 0 } }));
      expect(result.ok).toBe(false);
      expect(result.waits.length).toBeGreaterThan(0);
      expect(result.err).toContain("10 秒待っても、常駐サービスからの要求がサービスに届きません。status で理由を確認してください");
    });
  });

  it("署名の失敗が無ければ、署名の行を出さない", async () => {
    await registered();
    await runAlive();
    await writeRuntimeStatus(dir, sampleSnapshot());
    const fake = fakeIo({ home: root });
    await statusCommand(dir, { json: false }, fake.io);
    expect(fake.out.join("\n")).not.toContain("署名:");
  });

  it("登録の前は終了コード 1", async () => {
    const fake = fakeIo({ home: root });
    expect(await statusCommand(dir, { json: false }, fake.io)).toBe(1);
    expect(fake.err.join("\n")).toContain("まだ登録していません");
  });

  it("run が動いていなければ「動いていません」と常駐サービスの確かめ方を出し、古い写しのセッションを出さない", async () => {
    await registered();
    await writeFile(join(dir, "lock"), DEAD_PID);
    await writeRuntimeStatus(dir, sampleSnapshot({ stopped: { reason: "outdated", exit_code: 4 } }));
    const fake = fakeIo({ home: root });
    expect(await statusCommand(dir, { json: false }, fake.io)).toBe(0);
    const text = fake.out.join("\n");
    expect(text).toContain("nd ランタイムが動いていません");
    expect(text).toContain("systemctl --user status nd-runtime");
    expect(text).toContain("止まった理由: outdated（終了コード 4）");
    expect(text).not.toContain("w-org");
    const mac = fakeIo({ home: root, platform: "darwin" });
    await statusCommand(dir, { json: false }, mac.io);
    expect(mac.out.join("\n")).toContain("launchctl print gui/1000/nd-factory.nd-runtime");
  });
});

describe("writeRuntimeStatus", () => {
  it("0600 で書き、前と同じ中身なら書き直さない", async () => {
    await registered();
    await writeRuntimeStatus(dir, sampleSnapshot());
    const path = join(dir, RUNTIME_STATUS_FILE);
    const first = await stat(path);
    expect(first.mode & 0o777).toBe(0o600);
    await writeRuntimeStatus(dir, sampleSnapshot());
    expect((await stat(path)).ino).toBe(first.ino);
    await writeRuntimeStatus(dir, sampleSnapshot({ paused: true }));
    expect((await stat(path)).ino).not.toBe(first.ino);
  });
});

describe("pauseCommand・resumeCommand", () => {
  it("paused ができて消え、pause-log.json に止めた時刻と再開の時刻の組が 1 つ残る。ファイルは 0600", async () => {
    const io = fakeIo({ home: root }).io;
    expect(await pauseCommand(dir, io, { nowMs: () => 1_000 })).toBe(0);
    const paused = await stat(join(dir, PAUSED_FILE));
    expect(paused.mode & 0o777).toBe(0o600);
    expect((await readFile(join(dir, PAUSED_FILE), "utf8")).trim()).toBe(new Date(1_000).toISOString());
    expect(await readPauseLog(dir)).toEqual([{ paused_at: 1_000, converted: [] }]);
    expect(await resumeCommand(dir, io, { nowMs: () => 5_000 })).toBe(0);
    await expect(stat(join(dir, PAUSED_FILE))).rejects.toThrow();
    expect(await readPauseLog(dir)).toEqual([{ paused_at: 1_000, resumed_at: 5_000, converted: [] }]);
    expect((await stat(join(dir, PAUSE_LOG_FILE))).mode & 0o777).toBe(0o600);
  });

  it("2 回続けて打っても記録は 1 つ", async () => {
    const io = fakeIo({ home: root }).io;
    await pauseCommand(dir, io, { nowMs: () => 1_000 });
    await pauseCommand(dir, io, { nowMs: () => 2_000 });
    expect(await readPauseLog(dir)).toEqual([{ paused_at: 1_000, converted: [] }]);
    await resumeCommand(dir, io, { nowMs: () => 3_000 });
    const second = fakeIo({ home: root });
    expect(await resumeCommand(dir, second.io, { nowMs: () => 4_000 })).toBe(0);
    expect(second.out.join("\n")).toContain("一時停止していません");
    expect(await readPauseLog(dir)).toEqual([{ paused_at: 1_000, resumed_at: 3_000, converted: [] }]);
  });

  it("一時停止の記録が壊れていれば、resume は時刻 0 から止めていた記録に置き換え、pause は書き換えずに終了コード 1", async () => {
    await mkdirState();
    await writeFile(join(dir, PAUSE_LOG_FILE), "{壊れた");
    const fake = fakeIo({ home: root });
    expect(await pauseCommand(dir, fake.io, { nowMs: () => 2_000 })).toBe(1);
    expect(await readFile(join(dir, PAUSE_LOG_FILE), "utf8")).toBe("{壊れた");
    expect(await resumeCommand(dir, fake.io, { nowMs: () => 3_000 })).toBe(0);
    expect(fake.out.join("\n")).toContain("これまでに書かれてまだ送っていない会話は送りません");
    expect(await readPauseLog(dir)).toEqual([{ paused_at: 0, resumed_at: 3_000, converted: [] }]);
  });

  it("書けない場所では終了コード 1", async () => {
    await writeFile(join(root, "file"), "");
    const fake = fakeIo({ home: root });
    expect(await pauseCommand(join(root, "file", "state"), fake.io)).toBe(1);
    expect(await resumeCommand(join(root, "file", "state"), fake.io)).toBe(1);
    expect(fake.err).toHaveLength(2);
  });

  it("pause-log.lock を別のプロセスが持ったままなら、待った後に終了コード 1 で、paused を変えない", async () => {
    const io = fakeIo({ home: root });
    await pauseCommand(dir, io.io, { nowMs: () => 1_000 });
    await writeFile(join(dir, PAUSE_LOG_LOCK), String(process.pid));
    const fake = fakeIo({ home: root });
    expect(await resumeCommand(dir, fake.io, { nowMs: () => 2_000, lockWaitMs: 60 })).toBe(1);
    expect(fake.err.join("\n")).toContain("一時停止の記録を書けません");
    // 記録に書けなかったので、paused を消さない
    await expect(stat(join(dir, PAUSED_FILE))).resolves.toBeDefined();
    expect(await readPauseLog(dir)).toEqual([{ paused_at: 1_000, converted: [] }]);
    await rm(join(dir, PAUSE_LOG_LOCK));
    await rm(join(dir, PAUSED_FILE));
    await rm(join(dir, PAUSE_LOG_FILE));
    await writeFile(join(dir, PAUSE_LOG_LOCK), String(process.pid));
    expect(await pauseCommand(dir, fake.io, { lockWaitMs: 60 })).toBe(1);
    await expect(stat(join(dir, PAUSED_FILE))).rejects.toThrow();
  });
});

describe("updatePauseLog", () => {
  it("run の変換が読み直した直後に pause が記録を足そうとすると、pause は書き戻しの後まで待ち、両方の結果が残る。続く resume は新しい記録に再開の時刻を付ける", async () => {
    const io = fakeIo({ home: root }).io;
    await updatePauseLog(dir, () => [{ paused_at: 1_000, resumed_at: 1_500, converted: [] }]);
    let pausing: Promise<number> | null = null;
    // run の変換: 記録を読み直した直後（change の中）に、別の pause が始まる
    await updatePauseLog(dir, (records) => {
      pausing = pauseCommand(dir, io, { nowMs: () => 2_000 });
      return records.filter((r) => r.paused_at !== 1_000);
    });
    expect(await pausing!).toBe(0);
    expect(await readPauseLog(dir)).toEqual([{ paused_at: 2_000, converted: [] }]);
    expect(await resumeCommand(dir, io, { nowMs: () => 3_000 })).toBe(0);
    expect(await readPauseLog(dir)).toEqual([{ paused_at: 2_000, resumed_at: 3_000, converted: [] }]);
  });

  it("記録の追加・再開の時刻・変換を 20 回ずつ並行して走らせても、記録が欠けず、同じ記録が 2 つにならない", async () => {
    const add = (i: number) => updatePauseLog(dir, (records) => [...records, { paused_at: i, converted: [] }]);
    const resume = (i: number) => updatePauseLog(dir, (records) => records.map((r) => (r.resumed_at === undefined ? { ...r, resumed_at: 1_000 + i } : r)));
    const convert = () => updatePauseLog(dir, (records) => records.map((r): PauseRecord => (r.resumed_at !== undefined && !r.converted.includes("c0-aaaaaa") ? { ...r, converted: [...r.converted, "c0-aaaaaa"] } : r)));
    const jobs: Promise<unknown>[] = [];
    for (let i = 0; i < 20; i += 1) jobs.push(add(i), resume(i), convert());
    await Promise.all(jobs);
    const records = await readPauseLog(dir);
    expect(records.map((r) => r.paused_at).sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i));
    for (const record of records) expect(new Set(record.converted).size).toBe(record.converted.length);
  });

  it("結果が空ならファイルを消し、持ち主のプロセスの無い pause-log.lock は取り直す", async () => {
    await mkdirState();
    await writeFile(join(dir, PAUSE_LOG_LOCK), DEAD_PID);
    await updatePauseLog(dir, () => [{ paused_at: 1, converted: [] }]);
    expect(await readPauseLog(dir)).toHaveLength(1);
    await updatePauseLog(dir, () => []);
    await expect(stat(join(dir, PAUSE_LOG_FILE))).rejects.toThrow();
    await expect(stat(join(dir, PAUSE_LOG_LOCK))).rejects.toThrow();
  });

  it("持ち主のプロセスが動いているロックでは、待った後に投げ、pause-log.json を変えない", async () => {
    await updatePauseLog(dir, () => [{ paused_at: 1, converted: [] }]);
    await writeFile(join(dir, PAUSE_LOG_LOCK), String(process.pid));
    await expect(updatePauseLog(dir, () => [], { lockWaitMs: 60 })).rejects.toThrow();
    expect(await readPauseLog(dir)).toEqual([{ paused_at: 1, converted: [] }]);
  });
});

async function mkdirState(): Promise<void> {
  await registered();
}
