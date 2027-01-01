import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { displayVersion } from "@nd-factory/contracts/version";
import { createClock } from "@nd-factory/core/clock";
import { z } from "zod";
import { readOutdated, readSendTimes } from "./client.ts";
import { DEV_RELAY_DIR, RELAY_ROOT } from "./collect.ts";
import { DELETED_HINT } from "./deleted-machine.ts";
import { DEV_DIR } from "./dev-container-relay.ts";
import type { Io } from "./io.ts";
import type { KeyStoreKind } from "./keystore.ts";
import type { NetworkFailure } from "./network-failure.ts";
import { readStopMark } from "./pc-stops.ts";
import { RELAY_VOLUME } from "./session-containers.ts";
import { COLLECTOR_IMAGE } from "./session-image.ts";
import { acquireLock, readTextOrNull, lockOwnerAlive, readState, type RuntimeState, sleep, writeFileAtomic } from "./state.ts";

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
  /** 送らない範囲へ変換を終えた置き場（コンテナの ID） */
  converted: z.array(z.string()),
});
export type PauseRecord = z.infer<typeof pauseRecord>;
export const pauseLog = z.array(pauseRecord);

export type PauseDeps = {
  nowMs?: () => number;
  /** `pause-log.lock` を待つ長さ（既定 5 秒。テスト用） */
  lockWaitMs?: number;
};

/** `pause-log.json` を読む。無ければ空。形が違えば投げる（読めない記録を空とみなすと、止めていた間の会話を送ってしまう） */
export async function readPauseLog(dir: string): Promise<PauseRecord[]> {
  const text = await readTextOrNull(join(dir, PAUSE_LOG_FILE));
  return text === null ? [] : pauseLog.parse(JSON.parse(text));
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
  return (await readTextOrNull(join(dir, PAUSED_FILE)))?.trim() ?? null;
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** `pause`: 記録に止めた時刻を足してから `paused` を置く。すでに止めていれば何もしない */
export async function pauseCommand(dir: string, io: Io, deps: PauseDeps = {}): Promise<number> {
  const now = deps.nowMs ?? systemClock.epochMs;
  try {
    if ((await readPausedAt(dir)) !== null) {
      io.out("すでに送信の一時停止をしています");
      return 0;
    }
  } catch (error) {
    io.err(`送信の一時停止を示すファイルを読めません: ${reasonOf(error)}`);
    return 1;
  }
  const at = now();
  try {
    // 前の pause が印を置く前に落ちて、再開の時刻の無い記録が残っていれば、それを使う（記録を 2 つにしない）
    await updatePauseLog(dir, (records) => (records.some((r) => r.resumed_at === undefined) ? records : [...records, { paused_at: at, converted: [] }]), deps);
  } catch (error) {
    io.err(`送信の一時停止の記録を書けません: ${reasonOf(error)}`);
    return 1;
  }
  try {
    await writeFileAtomic(join(dir, PAUSED_FILE), `${new Date(at).toISOString()}\n`, 0o600);
  } catch (error) {
    io.err(`送信の一時停止を示すファイルを書けません: ${reasonOf(error)}`);
    return 1;
  }
  io.out("送信の一時停止をしました。再開するまで会話を送りません（PC が動いていることだけを送ります）");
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
    io.err(`送信の一時停止の記録を読めません: ${reasonOf(error)}`);
    return 1;
  }
  if (pausedAt === null && !open) {
    io.out("送信の一時停止をしていません");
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
    io.err(`送信の一時停止の記録を書けません: ${reasonOf(error)}`);
    return 1;
  }
  try {
    await rm(join(dir, PAUSED_FILE), { force: true });
  } catch (error) {
    io.err(`送信の一時停止を示すファイルを消せません: ${reasonOf(error)}`);
    return 1;
  }
  io.out(malformed ? "再開しました。送信の一時停止の記録が壊れていたので、これまでに書かれてまだ送っていない会話は送りません" : "再開しました。止めていた間に書かれた会話は送りません");
  return 0;
}

// ---- 状態の写し ----

/** 端末キーで署名できなかった失敗（#1129）。`detail` は保管庫の標準エラーの先頭か失敗の種類で、署名や鍵の材料を含まない */
type SigningFailure = { at: string; key_storage: KeyStoreKind; detail: string };

/** 署名できないときの直し方（保管庫ごと） */
const SIGNING_HINTS: Readonly<Record<KeyStoreKind, string>> = {
  secure_enclave:
    "Secure Enclave のキーは、この OS ユーザーが画面にログインしていない間は使えません（LaunchDaemon や SSH だけで動かす常駐など）。" +
    "この OS ユーザーで画面にログインして install を実行するか、画面ログインの無い常駐で使うなら、フロントで登録を解除して uninstall --purge を実行し、" +
    "フロントのコマンドに --key-storage file を付けて登録し直してください（キーをファイルに置きます）",
  tpm:
    "TPM で署名できません。この OS ユーザーが /dev/tpmrm0 を読み書きできるか（tss グループ）と、openssl の tpm2 プロバイダを確認してください。" +
    "直せないときは、フロントで登録を解除して uninstall --purge を実行し、フロントのコマンドに --key-storage file を付けて登録し直してください",
  file: "端末キーのファイル（状態ディレクトリの device-key.jwk）を読めません。ファイルがあり、この OS ユーザーが読めるかを確認してください",
};

/** 署名できないことと直し方の 2 行（`status` と、登録の最後の確かめが出す） */
function signingFailureLines(failure: SigningFailure): [string, string] {
  return [`署名: 端末キー（${failure.key_storage}）で署名できないので、要求を送れません（最後に失敗 ${failure.at}。理由: ${failure.detail}）`, `  直し方: ${SIGNING_HINTS[failure.key_storage]}`];
}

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
  /** 動いていた最後の時刻（1 分ごとと、止まるとき）。この項目ができる前の版が書いた写しには無い */
  alive_at?: string;
  paused: boolean;
  /** 量の上限の待ち（429）。待っていなければ null */
  limited: { kind: "request_limit" | "storage_limit"; until: string } | null;
  last_request_at: string | null;
  last_ok_at: string | null;
  /** 端末キーで署名できなかった最後の失敗。要求が通ったら null。この項目ができる前の版が書いた写しには無い */
  signing_failed?: SigningFailure | null;
  /** 要求の最後の失敗。`reason` はログの `send_failed` と同じ値、`network` はつながらなかったときの別。要求が通ったら null。`nd-runtime diagnose` だけが読む */
  last_failure?: { at: string; reason: string; network?: NetworkFailure } | null;
  sessions: SnapshotSession[];
  /** 上限で切って `sessions` に載せなかった数。切ったときだけ書く。この項目ができる前の版が書いた写しには無い */
  sessions_remaining?: number;
  /** 収集コンテナの状態（`running`・`not_running`・`docker_unavailable`・`not_used`・`opening`） */
  collector: string;
  containers: SnapshotContainer[];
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

export async function readRuntimeStatus(dir: string): Promise<RuntimeSnapshot | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(dir, RUNTIME_STATUS_FILE), "utf8"));
    return typeof parsed === "object" && parsed !== null ? (parsed as RuntimeSnapshot) : null;
  } catch {
    return null;
  }
}

/** 登録の最後に、常駐から要求が届いたかを待つ長さ（ミリ秒）。常駐は起きてすぐハートビートを送る（間隔の上限は 70 秒） */
const REACH_WAIT_MS = 90_000;
const REACH_POLL_MS = 2_000;

export type ReachDeps = {
  nowMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** 待つ長さ（既定 90 秒。テスト用） */
  waitMs?: number;
};

/**
 * 登録の最後（`setup`・`install`）に、常駐の側から `sinceMs` の後の要求がサービスに届いたかを確かめる（#1129）。
 * 状態の写しを読み、届けば true。署名できない・常駐が止まった・待っても届かないときは、理由と直し方を出して false
 */
export async function confirmServiceReached(dir: string, sinceMs: number, io: Io, deps: ReachDeps = {}): Promise<boolean> {
  const now = deps.nowMs ?? systemClock.epochMs;
  const wait = deps.sleep ?? sleep;
  const deadline = now() + (deps.waitMs ?? REACH_WAIT_MS);
  const after = (iso: string | null | undefined): boolean => iso !== null && iso !== undefined && Date.parse(iso) >= sinceMs;
  io.out("常駐サービスからの最初の要求がサービスに届くのを待っています");
  for (;;) {
    const snapshot = await readRuntimeStatus(dir);
    if (after(snapshot?.last_ok_at)) {
      io.out("常駐サービスからの要求がサービスに届きました");
      return true;
    }
    const signing = snapshot?.signing_failed;
    if (signing !== null && signing !== undefined && after(signing.at)) {
      for (const line of signingFailureLines(signing)) io.err(line);
      return false;
    }
    if (snapshot?.stopped !== undefined && after(snapshot.started_at) && !(await lockOwnerAlive(dir))) {
      io.err(`常駐サービスが止まりました: ${snapshot.stopped.reason}（終了コード ${snapshot.stopped.exit_code}）。常駐サービスを確認してください: ${serviceHint(io)}`);
      return false;
    }
    if (now() >= deadline) {
      io.err(
        `${Math.round((deps.waitMs ?? REACH_WAIT_MS) / 1000)} 秒待っても、常駐サービスからの要求がサービスに届きません。` +
          `status で理由を確認してください。常駐サービスの確認: ${serviceHint(io)}`,
      );
      return false;
    }
    await wait(REACH_POLL_MS);
  }
}

const SESSION_STATE_LABEL: Record<SnapshotSession["state"], string> = { sending: "送っている", no_relay: "送らない（ND_RUNTIME_NO_RELAY）", rejected: "読めない" };
const CONTAINER_STATE_LABEL: Record<SnapshotContainer["state"], string> = { running: "動いている", stopped: "止まっている", removed: "消えた" };

/** 常駐サービスの確かめ方（OS ごと） */
function serviceHint(io: Io): string {
  return io.platform === "darwin" ? `launchctl print gui/${io.uid}/nd-factory.nd-runtime` : "systemctl --user status nd-runtime";
}

/** `status`: 登録・常駐・一時停止・版・量の上限・送った時刻・置き場ごとのセッション・収集コンテナ・ログの置き場を出す */
export async function statusCommand(dir: string, opts: { json: boolean }, io: Io): Promise<number> {
  const state = await readState(dir);
  if (state?.machine_id === undefined) {
    io.err("まだ登録していません。init と register を実行してください");
    return 1;
  }
  const report = await statusReport(dir, { ...state, machine_id: state.machine_id });
  if (opts.json) {
    io.out(JSON.stringify(report, null, 2));
    return 0;
  }
  printStatus(report, io);
  return 0;
}

type StatusReport = Awaited<ReturnType<typeof statusReport>>;

/** status が出す中身。登録した後の状態と、run が書いた状態の写しと、一時停止・更新・送った時刻の記録から作る */
export async function statusReport(dir: string, state: RuntimeState & { machine_id: string }) {
  const running = await lockOwnerAlive(dir);
  // run が動いていなければ写しは古いので、止まった理由のほかは使わない
  const snapshot = await readRuntimeStatus(dir);
  const live = running ? snapshot : null;
  const pause = await pauseState(dir);
  const outdated = await readOutdated(dir);
  const sendTimes = (await readSendTimes(dir).catch(() => null)) ?? [];
  const fromLive = liveFields(live, systemClock.epochMs());
  const lastSent = sendTimes.length > 0 ? new Date(sendTimes[sendTimes.length - 1] ?? 0).toISOString() : fromLive.last_request_at;
  return {
    registration: {
      machine_id: state.machine_id,
      api: state.api ?? null,
      machine_state: state.machine_state ?? null,
      key_storage: state.key_storage ?? null,
    },
    runtime: { running, version: fromLive.version, started_at: fromLive.started_at, stopped: running ? null : (snapshot?.stopped ?? null) },
    send_declined: state.send_declined === true,
    paused: pause.paused,
    // 休ませた印。読めなければ、休ませている側に倒して印の場所を出す
    rest: await readStopMark(dir).then(
      (mark) => (mark === null ? null : { kind: mark.kind, stopped_at: mark.stopped_at, phase: mark.phase, sessions: mark.sessions.length, left: mark.left }),
      () => ({ unreadable: true as const }),
    ),
    pause_log_unreadable: pause.unreadable,
    outdated: outdated === null ? null : { min_version: outdated },
    limited: fromLive.limited,
    last_request_at: lastSent,
    last_ok_at: fromLive.last_ok_at,
    signing_failed: fromLive.signing_failed,
    sessions: fromLive.sessions,
    // 切っていなければ undefined で、--json にも出ない
    sessions_remaining: fromLive.sessions_remaining,
    collector: { state: fromLive.collector, containers: fromLive.containers },
    log_dir: join(dir, LOG_DIR),
    log_error: fromLive.log_error,
  };
}

/** 止めているか。`run`（`isPaused`）と同じ規則で決める。記録を読めなければ、止めているとして記録のパスを返す */
async function pauseState(dir: string): Promise<{ paused: { paused_at: string } | null; unreadable: string | null }> {
  const pauseRecords = await readPauseLog(dir).catch(() => null);
  const markedAt = await readPausedAt(dir).catch(() => "");
  const openRecord = pauseRecords?.find((r) => r.resumed_at === undefined);
  const paused = markedAt !== null || pauseRecords === null || openRecord !== undefined;
  const pausedAt = markedAt || (openRecord === undefined ? "" : new Date(openRecord.paused_at).toISOString());
  return { paused: paused ? { paused_at: pausedAt } : null, unreadable: pauseRecords === null ? join(dir, PAUSE_LOG_FILE) : null };
}

/**
 * 動いている run の写しから出す値。run が動いていなければ（null）、どれも無い値にする。量の上限は再開の時刻の前だけ出す。
 * 写しは形を照らさずに読むので、欠けた欄も無い値にする
 */
/** status の「休ませる」の行 */
function restLine(rest: { unreadable: true } | { kind: string; stopped_at: string; phase: string; sessions: number; left: string[] }): string {
  if ("unreadable" in rest) return "休ませる: 止めた印を読めないので、休ませているとみなしています。戻すには start";
  if (rest.phase === "starting") return `休ませる: 戻している途中（止めたセッション ${rest.sessions} 個を、サーバーに接続すると再開します）`;
  const left = rest.left.length > 0 ? `・止まらなかったコンテナ ${rest.left.join(", ")}` : "";
  return `${rest.kind === "quit" ? "終了する" : "休ませる"}: ${rest.phase === "stopped" ? (rest.kind === "quit" ? "終了しました" : "休止中") : "止めている途中"}（${rest.stopped_at} から。止めたセッション ${rest.sessions} 個${left}）。戻すには start`;
}

function liveFields(live: RuntimeSnapshot | null, nowMs: number) {
  const l: Partial<RuntimeSnapshot> = live ?? {};
  return {
    version: l.version ?? null,
    started_at: l.started_at ?? null,
    limited: l.limited !== null && l.limited !== undefined && Date.parse(l.limited.until) > nowMs ? l.limited : null,
    last_request_at: l.last_request_at ?? null,
    last_ok_at: l.last_ok_at ?? null,
    signing_failed: l.signing_failed ?? null,
    sessions: l.sessions ?? [],
    sessions_remaining: l.sessions_remaining,
    collector: l.collector ?? null,
    containers: l.containers ?? [],
    log_error: l.log_error ?? false,
  };
}

/** status の中身を人が読む行にして出す */
function printStatus(report: StatusReport, io: Io): void {
  printRuntime(report, io);
  io.out(report.paused === null ? "送信の一時停止: していません" : `送信の一時停止: しています（止めた時刻 ${report.paused.paused_at || "（不明）"}）。再開は resume`);
  if (report.rest !== null) io.out(restLine(report.rest));
  if (report.pause_log_unreadable !== null) io.out(`送信の一時停止の記録を読めないので、送るのを止めています: ${report.pause_log_unreadable}（記録が壊れているときは resume で再開できます）`);
  if (report.send_declined) io.out("会話の送信: しない（register で「続けない」を選んでいます。送るには --yes を付けて register をもう一度実行してください）");
  if (report.outdated !== null) io.out(`更新: nd ランタイムを更新してください（必要なバージョン ${displayVersion(report.outdated.min_version)}）`);
  if (report.limited !== null) io.out(`量の上限: 送る量の上限で待っています（${report.limited.kind}、再開 ${report.limited.until}）`);
  io.out(`最終送信: ${report.last_request_at ?? "（まだ無い）"}・サービスの最終受信: ${report.last_ok_at ?? "（まだ無い）"}`);
  if (report.signing_failed !== null) for (const line of signingFailureLines(report.signing_failed)) io.out(line);
  if (report.runtime.running) printSessions(report, io);
  io.out(`ログ: ${report.log_dir}${report.log_error ? "（ログを書けません）" : ""}`);
}

/** 登録と常駐の行。常駐が止まっていれば、確かめ方と止まった理由を出す */
function printRuntime(report: StatusReport, io: Io): void {
  const r = report.registration;
  const { runtime } = report;
  io.out(`登録: PC ${r.machine_id}・接続先 ${r.api ?? "（なし）"}・PC の状態 ${r.machine_state ?? "（不明）"}・キーの保存先 ${r.key_storage ?? "（なし）"}`);
  if (r.machine_state === "deleted") io.out(DELETED_HINT);
  if (runtime.running) {
    io.out(`常駐: 動いています（バージョン ${displayVersion(runtime.version ?? "（不明）")}${runtime.started_at === null ? "" : `、起動 ${runtime.started_at}`}）`);
    return;
  }
  io.out(`常駐: nd ランタイムが動いていません。常駐サービスを確認してください: ${serviceHint(io)}`);
  if (runtime.stopped !== null) io.out(`  止まった理由: ${runtime.stopped.reason}（終了コード ${runtime.stopped.exit_code}）`);
}

/** セッションファイルだけを探す `find` の条件（`listSessions` が読むものと同じ） */
const FIND_SESSION_FILES = "-path '*/sessions/*.json' ! -name '*.status.json'";

/**
 * 写しに載せなかったセッションの数と、全部を見る方法。載せなかった分は手元の写しに無いので、セッションファイルの置き場を直に見るコマンドを出す。
 * 収集コンテナは nd ランタイムのコンテナに置き換わると消えるので、どちらの名前にも頼らず、ボリュームを読むだけのコンテナを 1 回起こす
 */
function remainingLines(remaining: number): string[] {
  return [
    `  ほかに ${remaining} 件あります。全部は、PC で次のコマンドを実行すると、セッションファイル（<コンテナの ID>/sessions/<会話の ID>.json）の一覧で確認できます`,
    `    セッションのコンテナ: docker run --rm -v ${RELAY_VOLUME}:${RELAY_ROOT}:ro ${COLLECTOR_IMAGE} find ${RELAY_ROOT} ${FIND_SESSION_FILES}`,
    `    会話を表示している自分で作成したコンテナ（コンテナごとに実行）: docker exec <コンテナの名前> find ${DEV_DIR}/${DEV_RELAY_DIR} ${FIND_SESSION_FILES}`,
  ];
}

/** 置き場ごとのセッションと、収集コンテナが見ているコンテナを出す。run が動いている間だけ出す */
function printSessions(report: StatusReport, io: Io): void {
  io.out("セッション:");
  const places = [...new Set(report.sessions.map((s) => s.container_id))];
  if (places.length === 0) io.out("  （なし）");
  for (const place of places) {
    const inPlace = report.sessions.filter((s) => s.container_id === place);
    const name = inPlace.find((s) => s.container_name !== undefined)?.container_name;
    io.out(`  コンテナ ${place}${name === undefined ? "" : `（${name}）`}:`);
    for (const s of inPlace) {
      const label = s.state === "rejected" ? `${SESSION_STATE_LABEL.rejected}（${s.reason ?? "不明"}）` : SESSION_STATE_LABEL[s.state];
      const who = [s.name, s.role].filter((v) => v !== undefined && v !== "").join("・");
      // 開発コンテナの読めない分は、ラッパーの ID が分からないことがある
      io.out(`    ${s.session_id || "（ID なし）"}${who === "" ? "" : `（${who}）`}: ${label}${s.has_status === true ? "・status あり" : ""}`);
    }
  }
  if (report.sessions_remaining !== undefined) for (const line of remainingLines(report.sessions_remaining)) io.out(line);
  io.out(`収集コンテナ: ${report.collector.state ?? "（不明）"}`);
  for (const c of report.collector.containers) {
    io.out(`  ${c.container_id}${c.container_name === undefined ? "" : `（${c.container_name}）`}: ${CONTAINER_STATE_LABEL[c.state]}（最後に変わった時刻 ${c.changed_at}）`);
  }
}
