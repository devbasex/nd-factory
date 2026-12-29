import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { HOST_CONTAINER_ID, keyStorage, machineState, containerId } from "@nd-factory/contracts/rows/local";
import { heartbeatSession, readableSessionsOf } from "@nd-factory/contracts/machine-endpoint";
import { z } from "zod";

// 状態ディレクトリの中の `state.json` と、ロックのファイル。状態ディレクトリは 0700、ファイルは 0600 にする。
// 項目はあとのコマンド（init・register・run）が足すので、知らない項目を読み書きで落とさない（looseObject）

/** 会話ログ（コンテナの ID・ラッパーの ID・実パスの組）ごとの送信の記録（設計書の決定 12・23。`run` が書く） */
const transcriptRecordSchema = z.looseObject({
  container_id: z.string(),
  /** 会話ログの実パス */
  path: z.string(),
  /** ラッパーの ID */
  session_id: z.string(),
  /** サブエージェントの会話ログだけが持つ、エージェントの ID */
  agent_id: z.string().optional(),
  /** 会話ログの ID（実パスの SHA-256 の先頭 16 字と世代。`continuesFrom` で引き継いだときは前の値） */
  file_id: z.string(),
  generation: z.number().int().min(0),
  dev: z.number(),
  ino: z.number(),
  sent_offset: z.number().int().min(0),
  /** 送信済みのオフセットの直前の 4 KB の要約値（「欠落範囲」のマーカーの `prev_tail_sha256` に使う） */
  tail_sha256: z.string(),
  last_sent_at: z.number(),
});
export type TranscriptRecord = z.infer<typeof transcriptRecordSchema>;

/** 手元の会話（コンテナの ID とラッパーの ID の組）ごとに最後に送った status のファイルの SHA-256 */
const statusRecordSchema = z.looseObject({ container_id: z.string(), session_id: z.string(), sha256: z.string() });
export type StatusRecord = z.infer<typeof statusRecordSchema>;

/** ハートビートで最後に知らせた手元の会話と、そのときの手元の様子（`run` が書く） */
const reportedSessionSchema = z.object({ session: heartbeatSession, signature: z.string() });
export type ReportedSession = z.infer<typeof reportedSessionSchema>;

/**
 * 一時停止で送らない範囲（設計書の決定 26。`run` が一時停止の記録を変換して書く）。会話ログごと（コンテナの ID とファイル名の組）に持つので、
 * 別のラッパーが同じ会話を開き直して 0 から送るときも当たる
 */
const pausedRangeSchema = z.looseObject({
  container_id: z.string(),
  /** 会話ログのファイル名 */
  name: z.string(),
  start: z.number().int().min(0),
  /** 終わり（この位置を含まない）。会話ログの大きさをまだ見られていない間は null で、`start` から後ろを送らない */
  end: z.number().int().min(0).nullable(),
  /** 会話ログの記録の無いパス（止めている間に一度も見つけられなかった会話ログ）。会話ログが無くなったかを見るのに使う */
  paths: z.array(z.string()).optional(),
});
export type PausedRange = z.infer<typeof pausedRangeSchema>;

/** 開発コンテナの会話の表示の選び。やめた後も残し、もう一度始めたときに同じ場所に続ける */
const devContainerChoiceSchema = z.object({
  /** 作り直しても同じコンテナとみなす単位（dev-containers.ts の `unitOf`） */
  unit: z.string(),
  /** 会話のコンテナの ID。作り直しても変えない */
  container_id: containerId,
  shown: z.boolean(),
  /** 最後に設置した Docker のコンテナの ID と名前。まだなら null */
  installed: z.object({ docker_container_id: z.string(), name: z.string() }).nullable(),
});
export type DevContainerChoice = z.infer<typeof devContainerChoiceSchema>;

export const runtimeStateSchema = z.looseObject({
  transcripts: z.array(transcriptRecordSchema).optional(),
  status_sent: z.array(statusRecordSchema).optional(),
  paused_ranges: z.array(pausedRangeSchema).optional(),
  /** 別の版が書いた形なら捨てる（登録の値まで読めなくしない） */
  reported_sessions: z.array(reportedSessionSchema).optional().catch(undefined),
  /** 一度でも一覧に出た開発コンテナの Docker の ID と、最後に会話を集めていたか（`run` が書く。dev-containers.ts） */
  dev_containers: z.array(z.object({ docker_container_id: z.string(), shown: z.boolean() })).optional().catch(undefined),
  /** フロントで選んだ、開発コンテナの会話の表示（`run` が書く。dev-container-relay.ts） */
  dev_container_choices: z.array(devContainerChoiceSchema).optional().catch(undefined),
  /** クラウドの 1 時間の証明を入れ替えるセッションと、置いた証明の期限（ミリ秒。空にしたら null）。証明は残さない（`run` が書く。session-cloud-tokens.ts） */
  cloud_tokens: z.array(z.object({ session_id: z.string(), generation: z.number().int().min(1), expires_at_ms: z.number().nullable() })).optional().catch(undefined),
  /** ミッションの証明を頼んでいるセッションの ID。証明は残さない（`run` が書く。session-mission-tokens.ts） */
  mission_token_sessions: z.array(z.string()).optional().catch(undefined),
  /** コネクタの証明を頼んでいるセッションの ID。証明は残さない（`run` が書く。session-connector-proofs.ts） */
  connector_proof_sessions: z.array(z.string()).optional().catch(undefined),
  /** セッションごとの、最後に受けた指示の世代（`run` が書く。session-generations.ts） */
  session_generations: z.array(z.object({ session_id: z.string(), generation: z.number().int().min(1) })).optional().catch(undefined),
  /** 0.2 台までの `install --config-dir` が足した設定のディレクトリ。前に足した hook を探すのにだけ使い、`run` が消す */
  extra_config_dirs: z.array(z.string()).optional(),
  /** 接続先（API の origin。`register --api` の値） */
  api: z.string().optional(),
  machine_id: z.string().optional(),
  token: z.string().optional(),
  /** 最後に受けたマシンの状態。`sendSigned` が応答ごとに書く（`register` の直後は `pending`） */
  machine_state: machineState.optional(),
  /** 端末キーの保管庫と、公開鍵・フィンガープリント（`init` が書く）。秘密鍵は持たない */
  key_storage: keyStorage.optional(),
  key_jwk: z.record(z.string(), z.unknown()).optional(),
  key_fingerprint: z.string().optional(),
  /** 応答で受けたサーバーの nonce・WebSocket の URL・リクエストの間隔（秒） */
  server_nonce: z.string().optional(),
  socket_url: z.string().optional(),
  /** 応答の署名の検証で固定した配布キーのフィンガープリントと、切り替える前のもの。無ければ、署名の無い応答も受ける */
  response_trust: z.object({ key: z.string(), previous: z.object({ key: z.string(), switched_at: z.number() }).optional() }).optional(),
  /** 検証できない応答を受け、まだ報告していない */
  response_unverified: z.literal(true).optional(),
  request_interval_seconds: z.number().optional(),
  /** 消したコンテナのディレクトリの後片付け（`sweepOnce`）が最後に成功した時刻（ミリ秒） */
  last_sweep_at: z.number().optional(),
  /** `register` で「続けない」を選んだ。`run` は会話ログを送らない */
  send_declined: z.boolean().optional(),
  /** 最後に受けた、トグル `self_diagnosis` の値。起きてから最初のハートビートが通るまで使う */
  self_diagnosis: z.boolean().optional().catch(undefined),
  /** 同じく、トグル `stopped_session_reading` の値 */
  stopped_session_reading: z.boolean().optional().catch(undefined),
  /** 最後に受けた、セッションごとの読んでよい相手（応答の `readable_sessions`）と、受けた時刻（ミリ秒） */
  readable_sessions: z.object({ at: z.number(), of: z.array(readableSessionsOf) }).optional().catch(undefined),
});

export type RuntimeState = z.infer<typeof runtimeStateSchema>;

/** 0.2 台までが書いた、PC の会話の記録と `install` の設定と、会話のタイトルをやめる前の版が書いたタイトルとその設定を除く。`run` が起動のときに使う */
export function withoutHostRecords(state: RuntimeState): RuntimeState {
  const { extra_config_dirs: _dirs, run_repos: _repos, tools: _tools, transcripts, status_sent, paused_ranges, reported_sessions, titles: _titles, session_titles: _sessionTitles, ...rest } = state;
  const inContainer = ({ container_id }: { container_id: string }): boolean => container_id !== HOST_CONTAINER_ID;
  return {
    ...rest,
    ...(transcripts === undefined ? {} : { transcripts: transcripts.filter(inContainer) }),
    ...(status_sent === undefined ? {} : { status_sent: status_sent.filter(inContainer) }),
    ...(paused_ranges === undefined ? {} : { paused_ranges: paused_ranges.filter(inContainer) }),
    ...(reported_sessions === undefined ? {} : { reported_sessions: reported_sessions.filter(({ session }) => inContainer(session)) }),
  };
}

export const STATE_FILE = "state.json";
const LOCK_RETRY_MS = 20;

/** 状態ディレクトリ。Linux・WSL2 は `$XDG_STATE_HOME/nd-runtime/`（既定 `~/.local/state/nd-runtime/`）、macOS は `~/Library/Application Support/nd-runtime/` */
export function stateDir(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string {
  if (platform === "linux") {
    // XDG の決まりに従い、絶対パスでない値は無いものとして扱う
    const xdg = env.XDG_STATE_HOME;
    const base = xdg !== undefined && xdg.startsWith("/") ? xdg : join(home, ".local", "state");
    return join(base, "nd-runtime");
  }
  if (platform === "darwin") return join(home, "Library", "Application Support", "nd-runtime");
  throw new Error(`対応していない OS です: ${platform}`);
}

/** `state.json` を読む。無いときと、JSON か形が違うときは null を返す */
export async function readState(dir: string): Promise<RuntimeState | null> {
  const text = await readTextOrNull(join(dir, STATE_FILE));
  if (text === null) return null;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = runtimeStateSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

/** 一時ファイルへ 0600 で書いてリネームする。ディレクトリが無ければ 0700 で作る */
export async function writeState(dir: string, state: RuntimeState): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFileAtomic(join(dir, STATE_FILE), JSON.stringify(state, null, 2) + "\n", 0o600);
}

/** `state.json` を読み、`mutate` で直して書く。状態が無ければ何もしない。送っている間に別のコマンドが書いた値を落とさないための読み直し */
export async function updateState(dir: string, mutate: (state: RuntimeState) => RuntimeState): Promise<RuntimeState | null> {
  const current = await readState(dir);
  if (current === null) return null;
  const next = mutate(current);
  await writeState(dir, next);
  return next;
}

let tmpCounter = 0;

/** 小さな覚え書きを置き換える。ディレクトリが無ければ作り、満杯などで書けなければ偽を返す（覚えるのはメモリだけになる） */
export async function writeSmall(path: string, content: string): Promise<boolean> {
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFileAtomic(path, content, 0o600);
    return true;
  } catch {
    return false;
  }
}

/** 同じディレクトリの一時ファイルへ書き、名前の変更で入れ替える。読む側は書きかけを見ない */
export async function writeFileAtomic(path: string, content: string | Uint8Array, mode: number): Promise<void> {
  tmpCounter += 1;
  const tmp = `${path}.${process.pid}.${tmpCounter}.tmp`;
  try {
    const handle = await open(tmp, "wx", mode);
    try {
      await handle.writeFile(content);
      // umask が緩い・厳しいのどちらでも、指定どおりの権限にする
      await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

export type AcquireLockOptions = {
  /** ロックのファイルの名前（既定 `lock`） */
  name?: string;
  /** 取れないときに待つ長さ（既定 0） */
  waitMs?: number;
  /** テスト用。古いロックだと判定した後、回収に入る前に呼ばれる（判定と回収の間に別のプロセスが割り込む順序を作る） */
  beforeReclaim?: () => Promise<void>;
};

/**
 * ロックを取り、解く関数を返す。ロックのファイルは `wx` で作る（中身はプロセスの ID）。
 * 持ち主のプロセスが無い古いロックは、回収用のファイル（`<name>.reclaim`）を `wx` で作れたプロセスだけが回収する。
 * 回収用のファイルを持つ間にロックを読み直し、判定したのと同じ動いていないプロセスの ID のときだけ消す。
 * 判定の後に別のプロセスが回収して取り直していれば、その新しいロックを消さない
 */
export async function acquireLock(dir: string, opts: AcquireLockOptions = {}): Promise<() => Promise<void>> {
  const name = opts.name ?? "lock";
  const lockPath = join(dir, name);
  const reclaimPath = `${lockPath}.reclaim`;
  const ownText = String(process.pid);
  await mkdir(dir, { recursive: true, mode: 0o700 });

  const tryCreate = async (): Promise<boolean> => {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(ownText);
      } finally {
        await handle.close();
      }
      return true;
    } catch (error) {
      if (isErrno(error, "EEXIST")) return false;
      throw error;
    }
  };

  const release = async (): Promise<void> => {
    // 回収されて別のプロセスが取り直したロックは消さない
    if ((await readLockText(lockPath)) === ownText) await rm(lockPath, { force: true });
  };

  const attempts = Math.floor((opts.waitMs ?? 0) / LOCK_RETRY_MS) + 1;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) await sleep(LOCK_RETRY_MS);
    if (await tryCreate()) return release;
    const text = await staleLockText(lockPath);
    if (text === null) continue; // 動いているプロセスのロック（か、直前に消えた）
    await opts.beforeReclaim?.();
    if (await reclaim(lockPath, reclaimPath, text)) {
      if (await tryCreate()) return release;
    }
  }
  throw new Error(`ロックを取れません（別の nd ランタイムが動いています）: ${lockPath}`);
}

/** ロックが古い（持ち主がいない）なら、判定したときの中身を返す。動いている・消えた・判定できないなら null */
async function staleLockText(lockPath: string): Promise<string | null> {
  let text = await readLockText(lockPath);
  if (text === null) return null;
  if (text === "") {
    // 作った直後で、まだ中身を書いていないかもしれない。1 回待って読み直し、まだ空なら途中で落ちたロックとみなす
    await sleep(LOCK_RETRY_MS);
    text = await readLockText(lockPath);
    if (text === null) return null;
  }
  return isProcessAlive(text) ? null : text;
}

/** 回収用のファイルを取れたときだけ、判定した中身と同じ古いロックを消す。取れて消した（か、すでに無い）とき true */
async function reclaim(lockPath: string, reclaimPath: string, judgedText: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(reclaimPath, "wx", 0o600);
  } catch (error) {
    if (isErrno(error, "EEXIST")) return false;
    throw error;
  }
  try {
    await handle.writeFile(String(process.pid));
    await handle.close();
    handle = undefined;
    const current = await readLockText(lockPath);
    if (current === judgedText) {
      await rm(lockPath, { force: true });
      return true;
    }
    // 判定の後でロックが消えていたなら、作り直してよい
    if (current === null) return true;
    // 別のプロセスがもう回収して取り直した。新しいロックは消さない
    return false;
  } finally {
    await handle?.close();
    await rm(reclaimPath, { force: true });
  }
}

async function readLockText(path: string): Promise<string | null> {
  return (await readTextOrNull(path))?.trim() ?? null;
}

/** ロックのファイルがあり、その持ち主のプロセスが動いているか（`status` が `run` の動きを確かめる。ロックは取らない） */
export async function lockOwnerAlive(dir: string, name = "lock"): Promise<boolean> {
  return (await lockOwner(dir, name)) !== null;
}

/** ロックの持ち主の、動いているプロセスの ID。無いか、動いていなければ null */
export async function lockOwner(dir: string, name = "lock"): Promise<number | null> {
  const text = await readLockText(join(dir, name));
  return text !== null && isProcessAlive(text) ? Number(text) : null;
}

/** ロックの中身（プロセスの ID）のプロセスが動いているか。数でない中身は動いていないものとして扱う */
export function isProcessAlive(text: string): boolean {
  if (!/^\d+$/.test(text)) return false;
  const pid = Number(text);
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // 権限が無いのはプロセスがある印
    return isErrno(error, "EPERM");
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;
}

/** ファイルが無い失敗だけを `missing` に替える。ほかの失敗は投げる */
export async function orMissing<T, M>(work: Promise<T>, missing: M): Promise<T | M> {
  try {
    return await work;
  } catch (error) {
    if (isErrno(error, "ENOENT")) return missing;
    throw error;
  }
}

export async function readTextOrNull(path: string): Promise<string | null> {
  return await orMissing(readFile(path, "utf8"), null);
}
