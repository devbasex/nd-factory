import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { createClock } from "@nd-factory/core/clock";
import type { LaneReport } from "@nd-factory/contracts/rows/local";
import { z } from "zod";
import { readOutdated, readSendTimes } from "./client.ts";
import type { Io } from "./io.ts";
import type { RunRepo } from "./ndf-runs.ts";
import { acquireLock, isErrno, lockOwnerAlive, readState, writeFileAtomic } from "./state.ts";

// 手元の状態の確認（`status`）と、マシンの全体で送るのを止める操作（`pause`・`resume`）。
// どれも `run` のロック（`lock`）を取らず、`run` と別のプロセスで打てる。`run` が回ごとに書く状態の写し（`runtime-status.json`）を読んで出すだけで、
// 会話の中身・token・proof・サーバーの nonce は持たず、出さない。
// 一時停止の記録（`pause-log.json`）は `pause`・`resume`・`run` の 3 つが書き換えるので、書き換えだけを短時間のロック（`pause-log.lock`）で 1 つずつにする

/** 在る間は一時停止（中身は止めた時刻） */
export const PAUSED_FILE = "paused";
export const PAUSE_LOG_FILE = "pause-log.json";
export const PAUSE_LOG_LOCK = "pause-log.lock";
export const RUNTIME_STATUS_FILE = "runtime-status.json";
export const LOG_DIR = "logs";
/** `pause-log.lock` を待つ長さ（ミリ秒）。持つのは 1 回の読み書きの間だけ */
const PAUSE_LOCK_WAIT_MS = 5_000;
const systemClock = createClock();

const pauseRecord = z.object({
  /** 止めた時刻（ミリ秒） */
  paused_at: z.number(),
  /** 再開の時刻（ミリ秒）。無ければまだ止めている */
  resumed_at: z.number().optional(),
  /** 送らない範囲へ変換を終えた置き場（`host` と開発コンテナの ID） */
  converted: z.array(z.string()),
});
export type PauseRecord = z.infer<typeof pauseRecord>;
const pauseLog = z.array(pauseRecord);

export type PauseDeps = {
  nowMs?: () => number;
  /** `pause-log.lock` を待つ長さ（既定 5 秒。テスト用） */
  lockWaitMs?: number;
};

/** `pause-log.json` を読む。無ければ空。形が違えば投げる（読めない記録を空とみなすと、止めていた間の会話を送ってしまう） */
export async function readPauseLog(dir: string): Promise<PauseRecord[]> {
  let text: string;
  try {
    text = await readFile(join(dir, PAUSE_LOG_FILE), "utf8");
  } catch (error) {
    if (isErrno(error, "ENOENT")) return [];
    throw error;
  }
  return pauseLog.parse(JSON.parse(text));
}

/** 記録が壊れている（JSON でない・形が違う）ための失敗か。権限などで読めないものは含めない */
const isMalformed = (error: unknown): boolean => error instanceof SyntaxError || error instanceof z.ZodError;

/**
 * `pause-log.json` を書き換えるただ 1 つの入口。短時間のロックを取り、ロックの中で読み直してから `change` の結果を書く。
 * 結果が空ならファイルを消す。ロックを取れなければ書かずに投げる。`malformed` を渡すと、壊れた記録をその並びとみなす（無ければ投げる）
 */
export async function updatePauseLog(
  dir: string,
  change: (records: readonly PauseRecord[]) => readonly PauseRecord[],
  opts: { lockWaitMs?: number; malformed?: readonly PauseRecord[] } = {},
): Promise<readonly PauseRecord[]> {
  const release = await acquireLock(dir, { name: PAUSE_LOG_LOCK, waitMs: opts.lockWaitMs ?? PAUSE_LOCK_WAIT_MS });
  try {
    const current = await readPauseLog(dir).catch((error: unknown) => {
      if (opts.malformed === undefined || !isMalformed(error)) throw error;
      return opts.malformed;
    });
    const next = change(current);
    const path = join(dir, PAUSE_LOG_FILE);
    if (next.length === 0) await rm(path, { force: true });
    else await writeFileAtomic(path, JSON.stringify(next) + "\n", 0o600);
    return next;
  } finally {
    await release();
  }
}

/** 一時停止の間か。`paused` があるか、再開の時刻の無い記録が残れば止めている（記録を読めなければ止めている側に倒す） */
export async function isPaused(dir: string, records?: readonly PauseRecord[]): Promise<boolean> {
  if ((await readPausedAt(dir)) !== null) return true;
  try {
    return (records ?? (await readPauseLog(dir))).some((r) => r.resumed_at === undefined);
  } catch {
    return true;
  }
}

/** `paused` の中身（止めた時刻の ISO 8601）。無ければ null。読めない中身は空の文字列 */
async function readPausedAt(dir: string): Promise<string | null> {
  try {
    return (await readFile(join(dir, PAUSED_FILE), "utf8")).trim();
  } catch (error) {
    if (isErrno(error, "ENOENT")) return null;
    throw error;
  }
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** `pause`: 記録に止めた時刻を足してから `paused` を置く。すでに止めていれば何もしない */
export async function pauseCommand(dir: string, io: Io, deps: PauseDeps = {}): Promise<number> {
  const now = deps.nowMs ?? systemClock.epochMs;
  try {
    if ((await readPausedAt(dir)) !== null) {
      io.out("すでに一時停止しています");
      return 0;
    }
  } catch (error) {
    io.err(`一時停止の印を読めません: ${reasonOf(error)}`);
    return 1;
  }
  const at = now();
  try {
    // 前の pause が印を置く前に落ちて、再開の時刻の無い記録が残っていれば、それを使う（記録を 2 つにしない）
    await updatePauseLog(dir, (records) => (records.some((r) => r.resumed_at === undefined) ? records : [...records, { paused_at: at, converted: [] }]), deps);
  } catch (error) {
    io.err(`一時停止の記録を書けません: ${reasonOf(error)}`);
    return 1;
  }
  try {
    await writeFileAtomic(join(dir, PAUSED_FILE), `${new Date(at).toISOString()}\n`, 0o600);
  } catch (error) {
    io.err(`一時停止の印を書けません: ${reasonOf(error)}`);
    return 1;
  }
  io.out("一時停止しました。再開するまで会話を送りません（マシンが動いていることだけを送ります）");
  return 0;
}

/**
 * `resume`: 記録に再開の時刻を書いてから `paused` を消す。止めていなければ何もしない。
 * 記録が壊れていれば、いつ止めたかが分からないので、時刻 0 から止めていた記録に置き換える（`run` は、まだ送っていない会話を送らない範囲にする）
 */
export async function resumeCommand(dir: string, io: Io, deps: PauseDeps = {}): Promise<number> {
  const now = deps.nowMs ?? systemClock.epochMs;
  let pausedAt: string | null;
  let open: boolean;
  let malformed = false;
  try {
    pausedAt = await readPausedAt(dir);
    open = await readPauseLog(dir).then(
      (records) => records.some((r) => r.resumed_at === undefined),
      (error: unknown) => {
        if (!isMalformed(error)) throw error;
        malformed = true;
        return true;
      },
    );
  } catch (error) {
    io.err(`一時停止の記録を読めません: ${reasonOf(error)}`);
    return 1;
  }
  if (pausedAt === null && !open) {
    io.out("一時停止していません");
    return 0;
  }
  const at = now();
  try {
    await updatePauseLog(
      dir,
      (records) => {
        if (records.some((r) => r.resumed_at === undefined)) return records.map((r) => (r.resumed_at === undefined ? { ...r, resumed_at: at } : r));
        // 印だけが残り記録が無い（記録を消された）ときも、止めていた期間を送らない範囲にできるよう、印の時刻で記録を作る（時刻を読めなければ 0 から）
        const from = pausedAt === null ? Number.NaN : Date.parse(pausedAt);
        return [...records, { paused_at: Number.isFinite(from) ? from : 0, resumed_at: at, converted: [] }];
      },
      { ...deps, malformed: [{ paused_at: 0, converted: [] }] },
    );
  } catch (error) {
    io.err(`一時停止の記録を書けません: ${reasonOf(error)}`);
    return 1;
  }
  try {
    await rm(join(dir, PAUSED_FILE), { force: true });
  } catch (error) {
    io.err(`一時停止の印を消せません: ${reasonOf(error)}`);
    return 1;
  }
  io.out(malformed ? "再開しました。一時停止の記録が壊れていたので、これまでに書かれてまだ送っていない会話は送りません" : "再開しました。止めていた間に書かれた会話は送りません");
  return 0;
}

// ---- 状態の写し ----

export type SnapshotSession = {
  container_id: string;
  container_name?: string;
  session_id: string;
  name?: string;
  role?: string;
  /** 送っている・送らない（ND_RUNTIME_NO_RELAY）・読めない */
  state: "sending" | "no_relay" | "rejected";
  /** 読めない理由の種類 */
  reason?: string;
  has_status?: boolean;
  /** 会話ログのパス（手元の確認にだけ使い、サーバーへ送らない） */
  transcript_path?: string;
};

export type SnapshotContainer = { container_id: string; container_name?: string; state: "running" | "stopped" | "removed"; changed_at: string };

/** `run` が回ごとに書く手元の状態の写し。会話の中身・token・proof・サーバーの nonce を持たない */
export type RuntimeSnapshot = {
  version: string;
  pid: number;
  started_at: string;
  paused: boolean;
  /** 量の上限の待ち（429）。待っていなければ null */
  limited: { kind: "request_limit" | "storage_limit"; until: string } | null;
  last_request_at: string | null;
  last_ok_at: string | null;
  sessions: SnapshotSession[];
  /** 収集コンテナの状態（`running`・`not_running`・`docker_unavailable`・`not_used`） */
  collector: string;
  containers: SnapshotContainer[];
  /** `ndf run` の進み具合を読むリポジトリごとの、送る件数と読めない理由 */
  run_repos: RunRepo[];
  /** 画面から流せない理由（流すことを許したリポジトリがあるときだけ調べる） */
  lane_problems: LaneReport["problems"];
  log_dir: string;
  /** ログを書けなかった */
  log_error: boolean;
  /** 止まった理由（止まるときだけ） */
  stopped?: { reason: string; exit_code: number };
};

/** 状態の写しを一時ファイルからの名前の変更で 0600 で書く。前と同じ中身なら書かない */
export async function writeRuntimeStatus(dir: string, snapshot: RuntimeSnapshot): Promise<void> {
  const text = JSON.stringify(snapshot, null, 2) + "\n";
  const path = join(dir, RUNTIME_STATUS_FILE);
  const before = await readFile(path, "utf8").catch(() => null);
  if (before === text) return;
  await writeFileAtomic(path, text, 0o600);
}

async function readRuntimeStatus(dir: string): Promise<RuntimeSnapshot | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(dir, RUNTIME_STATUS_FILE), "utf8"));
    return typeof parsed === "object" && parsed !== null ? (parsed as RuntimeSnapshot) : null;
  } catch {
    return null;
  }
}

const SESSION_STATE_LABEL: Record<SnapshotSession["state"], string> = { sending: "送っている", no_relay: "送らない（ND_RUNTIME_NO_RELAY）", rejected: "読めない" };
const CONTAINER_STATE_LABEL: Record<SnapshotContainer["state"], string> = { running: "動いている", stopped: "止まっている", removed: "消えた" };

const RUN_REJECT_LABEL: Record<RunRepo["rejected"][number]["reason"], string> = {
  repo_missing: "リポジトリのディレクトリが無い",
  not_found: "ndf が見つからない。NDF 12.2.2 以降を入れ、install を打ち直す",
  too_old: "ndf が古く、--status を知らない。NDF を 12.2.2 以降に上げる",
  timeout: "時間内に返らない",
  failed: "コマンドが失敗した。リポジトリで同じコマンドを打つと理由が出る",
  version: "知らない status_version。nd ランタイムを更新する",
  shape: "出力の形が、知っている形と違う",
};

const LANE_PROBLEM_LABEL: Record<LaneReport["problems"][number], string> = {
  tmux_missing: "tmux が見つからない。入れてから install を打ち直す",
  ndf_missing: "ndf が見つからない。NDF を入れ、install を打ち直す",
  ndf_too_old: "ndf が --detach か --stop を知らない。両方を持つ版の NDF に上げる",
  ndf_failed: "ndf が動かない。端末で ndf run --help を打つと理由が出る",
};

/** 常駐サービスの確かめ方（OS ごと） */
function serviceHint(io: Io): string {
  return io.platform === "darwin" ? `launchctl print gui/${io.uid}/nd-factory.nd-runtime` : "systemctl --user status nd-runtime";
}

/** `status`: 登録・常駐・一時停止・版・量の上限・送った時刻・置き場ごとのセッション・収集コンテナ・ログの置き場を出す */
export async function statusCommand(dir: string, opts: { json: boolean }, io: Io): Promise<number> {
  const state = await readState(dir);
  if (state?.machine_id === undefined) {
    io.err("まだ登録していません。init と register を打ってください");
    return 1;
  }
  const running = await lockOwnerAlive(dir);
  // run が動いていなければ写しは古いので、止まった理由のほかは使わない
  const snapshot = await readRuntimeStatus(dir);
  const live = running ? snapshot : null;
  // 止めているかは `run`（`isPaused`）と同じ規則で決める
  const pauseRecords = await readPauseLog(dir).catch(() => null);
  const markedAt = await readPausedAt(dir).catch(() => "");
  const openRecord = pauseRecords?.find((r) => r.resumed_at === undefined);
  const paused = markedAt !== null || pauseRecords === null || openRecord !== undefined;
  const pausedAt = markedAt || (openRecord === undefined ? "" : new Date(openRecord.paused_at).toISOString());
  const outdated = await readOutdated(dir);
  const sendTimes = (await readSendTimes(dir).catch(() => null)) ?? [];
  const lastSent = sendTimes.length > 0 ? new Date(sendTimes[sendTimes.length - 1] ?? 0).toISOString() : (live?.last_request_at ?? null);
  const nowMs = systemClock.epochMs();
  const limited = live?.limited !== null && live?.limited !== undefined && Date.parse(live.limited.until) > nowMs ? live.limited : null;
  const report = {
    registration: {
      machine_id: state.machine_id,
      api: state.api ?? null,
      machine_state: state.machine_state ?? null,
      key_storage: state.key_storage ?? null,
    },
    runtime: { running, version: live?.version ?? null, started_at: live?.started_at ?? null, stopped: running ? null : (snapshot?.stopped ?? null) },
    send_declined: state.send_declined === true,
    paused: paused ? { paused_at: pausedAt } : null,
    pause_log_unreadable: pauseRecords === null ? join(dir, PAUSE_LOG_FILE) : null,
    outdated: outdated === null ? null : { min_version: outdated },
    limited,
    last_request_at: lastSent,
    last_ok_at: live?.last_ok_at ?? null,
    sessions: live?.sessions ?? [],
    collector: { state: live?.collector ?? null, containers: live?.containers ?? [] },
    run_repos: live?.run_repos ?? [],
    // 許したリポジトリは、run が動いていなくても出す
    lane_repos: state.lane_repos ?? [],
    lane_problems: live?.lane_problems ?? [],
    log_dir: join(dir, LOG_DIR),
    log_error: live?.log_error ?? false,
  };
  if (opts.json) {
    io.out(JSON.stringify(report, null, 2));
    return 0;
  }

  const r = report.registration;
  io.out(`登録: マシン ${r.machine_id}・接続先 ${r.api ?? "（無し）"}・マシンの状態 ${r.machine_state ?? "（不明）"}・キーの保存先 ${r.key_storage ?? "（無し）"}`);
  if (running) {
    io.out(`常駐: 動いています（版 ${report.runtime.version ?? "（不明）"}${report.runtime.started_at === null ? "" : `、起動 ${report.runtime.started_at}`}）`);
  } else {
    io.out(`常駐: nd ランタイムが動いていません。常駐サービスを確かめてください: ${serviceHint(io)}`);
    if (report.runtime.stopped !== null) io.out(`  止まった理由: ${report.runtime.stopped.reason}（終了コード ${report.runtime.stopped.exit_code}）`);
  }
  io.out(report.paused === null ? "一時停止: していません" : `一時停止: 一時停止中（止めた時刻 ${report.paused.paused_at || "（不明）"}）。再開は resume`);
  if (report.pause_log_unreadable !== null) io.out(`一時停止の記録を読めないので、送るのを止めています: ${report.pause_log_unreadable}（記録が壊れているときは resume で再開できます）`);
  if (report.send_declined) io.out("会話の送信: しない（register で「続けない」を選んでいます。送るには --yes を付けて register を打ち直してください）");
  if (report.outdated !== null) io.out(`更新: nd ランタイムを更新してください（必要な版 ${report.outdated.min_version}）`);
  if (limited !== null) io.out(`量の上限: 送る量の上限で待っています（${limited.kind}、再開 ${limited.until}）`);
  io.out(`最後に送った時刻: ${report.last_request_at ?? "（まだ無い）"}・最後にサービスが受けた時刻: ${report.last_ok_at ?? "（まだ無い）"}`);
  if (running) {
    io.out("セッション:");
    const places = [...new Set(report.sessions.map((s) => s.container_id))];
    if (places.length === 0) io.out("  （無し）");
    for (const place of places) {
      const inPlace = report.sessions.filter((s) => s.container_id === place);
      const name = inPlace.find((s) => s.container_name !== undefined)?.container_name;
      io.out(place === "host" ? "  ホスト:" : `  コンテナ ${place}${name === undefined ? "" : `（${name}）`}:`);
      for (const s of inPlace) {
        const label = s.state === "rejected" ? `${SESSION_STATE_LABEL.rejected}（${s.reason ?? "不明"}）` : SESSION_STATE_LABEL[s.state];
        const who = [s.name, s.role].filter((v) => v !== undefined && v !== "").join("・");
        // 開発コンテナの読めない分は、ラッパーの ID が分からないことがある
        io.out(`    ${s.session_id || "（ID なし）"}${who === "" ? "" : `（${who}）`}: ${label}${s.has_status === true ? "・status あり" : ""}`);
      }
    }
    io.out(`収集コンテナ: ${report.collector.state ?? "（不明）"}`);
    for (const c of report.collector.containers) {
      io.out(`  ${c.container_id}${c.container_name === undefined ? "" : `（${c.container_name}）`}: ${CONTAINER_STATE_LABEL[c.state]}（最後に変わった時刻 ${c.changed_at}）`);
    }
    if (report.run_repos.length > 0) io.out("ndf run の進み具合:");
    for (const repo of report.run_repos) {
      io.out(`  ${repo.path}: ${repo.sending} 件を送る`);
      for (const r of repo.rejected) io.out(`    ${r.item}: 送らない（${RUN_REJECT_LABEL[r.reason]}）`);
    }
  }
  if (report.lane_repos.length > 0) {
    io.out("画面から流すことを許したリポジトリ:");
    for (const { path, repo, concurrency } of report.lane_repos) io.out(`  ${repo}（${path}）: 同時の数 ${concurrency ?? "NDF の設定のまま"}`);
    for (const problem of report.lane_problems) io.out(`  今は流せません: ${LANE_PROBLEM_LABEL[problem]}`);
  }
  io.out(`ログ: ${report.log_dir}${report.log_error ? "（ログを書けません）" : ""}`);
  return 0;
}
