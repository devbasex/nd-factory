import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, sep } from "node:path";
import { LOCAL_STATUS_MAX_BYTES } from "@nd-factory/contracts/local-session-status";
import { agentId, localRole, WRAPPER_ID_PATTERN } from "@nd-factory/contracts/rows/local";
import { utcDateTime } from "@nd-factory/contracts/values";
import { z } from "zod";
import { sessionProcess, type SessionProcess } from "./processes.ts";
import { exists } from "./questions.ts";
import { isErrno, orMissing } from "./state.ts";
import { sha256Hex } from "./tail.ts";

// 共有ディレクトリのセッションファイルと status のファイルを読み、会話ログのパスが読んでよい置き場の下かを確認する。
// 共有ディレクトリにも会話ログにも書かない（読み取りだけで開く）

const O_NOFOLLOW = constants.O_NOFOLLOW;
const SESSION_FILE_MAX_BYTES = 65_536;
const SUBAGENT_META_MAX_BYTES = 65_536;

/** セッションファイルの 1 件。`skipped` があるものは読まない側に回す（理由の種類だけを持つ） */
export type SessionNotice = {
  containerId: string;
  sessionId: string;
  name: string;
  role: z.infer<typeof localRole>;
  startedAt: string;
  ndfVersion?: string;
  transcriptPath: string;
  configDir?: string;
  /** `relay: false`（環境変数 `ND_RUNTIME_NO_RELAY`）。会話ログと status のファイルを開かず、ハートビートにも載せない */
  noRelay?: true;
  /** この会話の Claude Code のプロセス。前の版の hook が書いたものと、hook が調べられなかったものには無い */
  process?: SessionProcess;
  /** 中継（ndf relay）の子の会話が続きを受けた、前の会話の ID の並び（古い順）。続きでなければ空、中継の子でなければ無い */
  continues?: readonly string[];
  /** 作業の途中（`UserPromptSubmit` から `Stop` まで） */
  working?: true;
  /** 今の作業を始めた時刻（ミリ秒）。作業の途中でなければ無い */
  workingSince?: number;
  /** 最後に応答を終えたときに残っていた裏の作業の数と、最も早く見つけた時刻（ミリ秒）。残っていなければ無い */
  background?: BackgroundWork;
  skipped?: SessionSkipReason;
};

type BackgroundWork = { count: number; since: number };

type SessionSkipReason = "container_mismatch" | "read_error";

/** 読めなかったセッションファイル（形の違い・読めない）。理由の種類とラッパーの ID だけを持つ */
export type SkippedSession = { containerId: string; sessionId: string; skipped: SessionSkipReason };

/** 時刻のミリ秒。日時に直せる範囲だけを受ける */
const epochMs = z.int().min(0).max(8_640_000_000_000_000);

const sessionFileSchema = z.looseObject({
  session_id: z.string().regex(WRAPPER_ID_PATTERN),
  name: z.string().optional(),
  role: localRole,
  started_at: utcDateTime,
  ndf_version: z.string().optional(),
  container_id: z.string().optional(),
  transcript_path: z.string().min(1),
  config_dir: z.string().min(1).optional(),
  relay: z.boolean().optional(),
  // 形が違っても、会話は送る（状態が分からないものとして扱う）
  process: sessionProcess.optional().catch(undefined),
  continues: z.array(z.string().regex(WRAPPER_ID_PATTERN)).optional().catch(undefined),
  // 下の 3 つはファイルには無い。収集コンテナが、印（`workingPath`・`backgroundPath`）から載せて返す
  working: z.boolean().optional().catch(undefined),
  working_since: epochMs.optional().catch(undefined),
  background: z.object({ count: z.int().min(1), since: epochMs }).optional().catch(undefined),
});

/** 作業の途中の印（`UserPromptSubmit` の hook が置き、`Stop`・`Interrupt`・`StopFailure` の hook が消す）。中身は、作業を始めた時刻 */
export const workingPath = (relayDir: string, sessionId: string): string => join(relayDir, "sessions", `${sessionId}.working`);

/** 裏の作業の印（`Stop`・`Interrupt`・`StopFailure` の hook が書き、残っていなければ消す）。中身は、裏の作業の ID から、初めて見つけた時刻への対応 */
export const backgroundPath = (relayDir: string, sessionId: string): string => join(relayDir, "sessions", `${sessionId}.background`);

/** セッションの状態（`LocalSessionStatus`）のファイル。Claude Code の statusLine のコマンド（statusline.ts）が書く */
export const statusPath = (relayDir: string, sessionId: string): string => join(relayDir, "sessions", `${sessionId}.status.json`);

/** `ndf relay context resolve` で読んだ値の控え。statusline.ts が書く。中身は、読もうとした時刻と、読めた値 */
export const thresholdsPath = (relayDir: string, sessionId: string): string => join(relayDir, "sessions", `${sessionId}.thresholds`);

/** 中継が起動し直した会話で、短いセッション ID をまだ伝えていない印（hook.ts）。`SessionStart` の hook が置き、次の `UserPromptSubmit` の hook が伝えて消す */
export const numbersOwedPath = (relayDir: string, sessionId: string): string => join(relayDir, "sessions", `${sessionId}.numbers`);

/** 会話へ最後に伝えた、プロジェクトの設定の写しの要約の SHA-256 と、要約に入れた巡回の設定（session-project.ts の toldProject）。次の発言の hook が、写しが変わったかを見分けるのに使う */
export const projectToldPath = (relayDir: string, sessionId: string): string => join(relayDir, "sessions", `${sessionId}.project`);

/** 会話へ最後に伝えた進め方（guide-mode.ts）。次の発言の hook が、変わったかを見分けるのに使う */
export const guideToldPath = (relayDir: string, sessionId: string): string => join(relayDir, "sessions", `${sessionId}.guide`);

const backgroundSchema = z.record(z.string(), epochMs);

/** 裏の作業の印の中身。無い・読めない・形が違えば空 */
export async function readBackground(relayDir: string, sessionId: string): Promise<Readonly<Record<string, number>>> {
  const raw = await readSmallFile(backgroundPath(relayDir, sessionId), SESSION_FILE_MAX_BYTES);
  if (raw === null) return {};
  try {
    return backgroundSchema.parse(JSON.parse(raw.toString("utf8")));
  } catch {
    return {};
  }
}

/** 手元の印から、会話が何をしているかを読む */
async function readWork(relayDir: string, sessionId: string): Promise<Pick<SessionNotice, "working" | "workingSince" | "background">> {
  const path = workingPath(relayDir, sessionId);
  const working = await exists(path);
  const since = working ? epochMs.safeParse(Number((await readSmallFile(path, SESSION_FILE_MAX_BYTES))?.toString("utf8") || Number.NaN)).data : undefined;
  const found = Object.values(await readBackground(relayDir, sessionId));
  return {
    ...(working ? { working } : {}),
    ...(since === undefined ? {} : { workingSince: since }),
    ...(found.length === 0 ? {} : { background: { count: found.length, since: Math.min(...found) } }),
  };
}

const NAME_MAX = 128;
const VERSION_LABEL_MAX = 32;

/**
 * `sessions/*.json` のうち `*.status.json` を除くファイルを読み、形式の合うセッションファイルを、コンテナの ID を付けて返す。
 * 役割は `organizer` と `conductor` のどちらも返す。`relay` が `false` のものは `noRelay` を付けて返す。
 * ファイルに書かれたコンテナの ID が引数と違うものは、理由 `container_mismatch` を付けて読まない側に回す
 */
export async function listSessions(relayDir: string, containerId: string): Promise<readonly (SessionNotice | SkippedSession)[]> {
  const dir = join(relayDir, "sessions");
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) return [];
    throw error;
  }
  const result: (SessionNotice | SkippedSession)[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith(".json") || name.endsWith(".status.json")) continue;
    const idFromName = name.slice(0, -".json".length);
    if (!WRAPPER_ID_PATTERN.test(idFromName)) continue;
    const notice = await readSessionFile(join(dir, name), idFromName, containerId);
    result.push(isSkipped(notice) ? notice : { ...notice, ...(await readWork(relayDir, idFromName)) });
  }
  return result;
}

export function isSkipped(item: SessionNotice | SkippedSession): item is SkippedSession {
  return !("transcriptPath" in item);
}

async function readSessionFile(path: string, idFromName: string, containerId: string): Promise<SessionNotice | SkippedSession> {
  const unreadable: SkippedSession = { containerId, sessionId: idFromName, skipped: "read_error" };
  const raw = await readSmallFile(path, SESSION_FILE_MAX_BYTES);
  if (raw === null) return unreadable;
  let json: unknown;
  try {
    json = JSON.parse(raw.toString("utf8"));
  } catch {
    return unreadable;
  }
  return parseSessionFile(json, idFromName, containerId);
}

/**
 * セッションファイルの中身（JSON の値）を確かめて `SessionNotice` にする。形が違う・名前の ID と合わなければ `read_error`、
 * 書かれたコンテナの ID が `containerId` と違えば `container_mismatch`。収集コンテナが返した中身もこの関数で確かめ直す
 */
export function parseSessionFile(json: unknown, idFromName: string, containerId: string): SessionNotice | SkippedSession {
  const unreadable: SkippedSession = { containerId, sessionId: idFromName, skipped: "read_error" };
  const parsed = sessionFileSchema.safeParse(json);
  if (!parsed.success || parsed.data.session_id !== idFromName) return unreadable;
  const file = parsed.data;
  // 置かれたディレクトリの名前と合わなければ読まない
  const declared = file.container_id;
  if (declared !== undefined && declared !== containerId) return { containerId, sessionId: idFromName, skipped: "container_mismatch" };
  return {
    containerId,
    sessionId: file.session_id,
    name: (file.name ?? "").slice(0, NAME_MAX),
    role: file.role,
    startedAt: file.started_at,
    ...(file.ndf_version !== undefined && file.ndf_version.length > 0 && file.ndf_version.length <= VERSION_LABEL_MAX ? { ndfVersion: file.ndf_version } : {}),
    transcriptPath: file.transcript_path,
    ...(file.config_dir === undefined ? {} : { configDir: file.config_dir }),
    ...(file.relay === false ? { noRelay: true as const } : {}),
    ...(file.process === undefined ? {} : { process: file.process }),
    ...(file.continues === undefined ? {} : { continues: file.continues }),
    ...(file.working === true ? { working: true as const } : {}),
    ...(file.working_since === undefined ? {} : { workingSince: file.working_since }),
    ...(file.background === undefined ? {} : { background: file.background }),
  };
}

/** リンクをたどらずに開いて最大 `limit` バイトを読む。読めない・大きすぎるときは null */
async function readSmallFile(path: string, limit: number): Promise<Buffer | null> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const buffer = Buffer.alloc(limit + 1);
    const { bytesRead } = await handle.read(buffer, 0, limit + 1, 0);
    if (bytesRead > limit) return null;
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

export type StatusFileResult =
  | { ok: true; value: unknown; sha256: string }
  | { ok: false; reason: "missing" | "status_too_large" | "status_invalid" | "symlink" };

/** `sessions/<ラッパーの ID>.status.json` を `O_NOFOLLOW` で開き、`LOCAL_STATUS_MAX_BYTES` までを読み、JSON の物なら値と SHA-256 を返す。値は加工しない */
export async function readStatusFile(path: string): Promise<StatusFileResult> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | O_NOFOLLOW);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return { ok: false, reason: "missing" };
    if (isErrno(error, "ELOOP")) return { ok: false, reason: "symlink" };
    return { ok: false, reason: "status_invalid" };
  }
  try {
    const buffer = Buffer.alloc(LOCAL_STATUS_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, LOCAL_STATUS_MAX_BYTES + 1, 0);
    if (bytesRead > LOCAL_STATUS_MAX_BYTES) return { ok: false, reason: "status_too_large" };
    const bytes = buffer.subarray(0, bytesRead);
    let value: unknown;
    try {
      value = JSON.parse(bytes.toString("utf8"));
    } catch {
      return { ok: false, reason: "status_invalid" };
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) return { ok: false, reason: "status_invalid" };
    return { ok: true, value, sha256: sha256Hex(bytes) };
  } finally {
    await handle.close();
  }
}

async function realpathOrNull(path: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch {
    return null;
  }
}

export type TranscriptCheck =
  | { ok: true; fileId: string; dev: number; ino: number; size: number; path: string }
  | { ok: false; reason: "outside_projects" | "symlink" | "not_jsonl" | "missing" | "read_error" };

/**
 * 実パス（realpath）が `projectsRoots` のどれかの下の `.jsonl` で、リンクでない通常のファイルかを確認し、
 * ファイルの ID の前半（実パスの SHA-256 の先頭 16 字）と同一性（device と inode）、実パスを返す。世代の番号をつなぐのは呼ぶ側
 */
export async function checkTranscriptPath(path: string, projectsRoots: readonly string[]): Promise<TranscriptCheck> {
  if (!isAbsolute(path) || path.split(/[\\/]/).includes("..")) return { ok: false, reason: "outside_projects" };
  if (extname(path) !== ".jsonl") return { ok: false, reason: "not_jsonl" };
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return { ok: false, reason: "missing" };
    return { ok: false, reason: "read_error" };
  }
  if (info.isSymbolicLink()) return { ok: false, reason: "symlink" };
  const real = await realpathOrNull(path);
  if (real === null) return { ok: false, reason: "missing" };
  if (!projectsRoots.some((root) => real.startsWith(root + sep))) return { ok: false, reason: "outside_projects" };
  const target = await lstat(real).catch(() => null);
  if (target === null) return { ok: false, reason: "missing" };
  if (target.isSymbolicLink() || !target.isFile()) return { ok: false, reason: target.isSymbolicLink() ? "symlink" : "not_jsonl" };
  return { ok: true, fileId: sha256Hex(real).slice(0, 16), dev: target.dev, ino: target.ino, size: target.size, path: real };
}

/** 本体の会話ログに対応する、サブエージェントの会話ログの置き場（`<会話の ID>/subagents/`） */
const subagentsDir = (bodyPath: string): string => join(dirname(bodyPath), basename(bodyPath, ".jsonl"), "subagents");

export type SubagentLog = {
  agentId: string;
  /** 本体の中の呼び出し（Agent の tool_use）の ID。まだ分からなければ無い */
  toolUseId?: string;
  check: TranscriptCheck & { ok: true };
};

const subagentMetaSchema = z.looseObject({ toolUseId: z.string().min(1).max(128) });

/**
 * 本体の会話ログ（確認した実パス）の隣の `agent-<エージェントの ID>.jsonl` を並べる。本体と同じ確認（`checkTranscriptPath`）に加えて、
 * 途中のディレクトリがリンクのものも返さない。返さなかった理由の種類は `onRejected` に渡す。
 * 置き場が無ければ空で、あるのに読めなければ read_error を渡す
 */
export async function listSubagents(bodyPath: string, projectsRoots: readonly string[], onRejected: (reason: string) => void = () => undefined): Promise<SubagentLog[]> {
  const dir = subagentsDir(bodyPath);
  const logs: SubagentLog[] = [];
  const names = await orMissing(readdir(dir), []).catch(() => null);
  if (names === null) onRejected("read_error");
  for (const name of (names ?? []).sort()) {
    const id = /^agent-(.+)\.jsonl$/.exec(name)?.[1];
    if (id === undefined || !agentId.safeParse(id).success) continue;
    const path = join(dir, name);
    const check = await checkTranscriptPath(path, projectsRoots);
    if (!check.ok) {
      if (check.reason !== "missing") onRejected(check.reason);
      continue;
    }
    if (check.path !== path) {
      onRejected("symlink");
      continue;
    }
    const toolUseId = await readToolUseId(join(dir, `agent-${id}.meta.json`));
    logs.push({ agentId: id, check, ...(toolUseId === null ? {} : { toolUseId }) });
  }
  return logs;
}

/** 会話ログの隣の `agent-<エージェントの ID>.meta.json` の `toolUseId`。無い・読めない・形が違えば null */
async function readToolUseId(path: string): Promise<string | null> {
  const raw = await readSmallFile(path, SUBAGENT_META_MAX_BYTES).catch(() => null);
  if (raw === null) return null;
  try {
    return subagentMetaSchema.parse(JSON.parse(raw.toString("utf8"))).toolUseId;
  } catch {
    return null;
  }
}
