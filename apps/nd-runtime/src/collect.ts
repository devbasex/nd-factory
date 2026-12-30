import { constants } from "node:fs";
import { lstat, open, readdir, readFile, realpath, rm } from "node:fs/promises";
import { join, sep } from "node:path";
import type { Readable, Writable } from "node:stream";
import { collectRequest, collectResponse, type CollectRequest, type CollectResponse, type MessageState, type SessionMessage } from "@nd-factory/contracts/machine-endpoint";
import { BATCH_BODY_LIMIT, containerId } from "@nd-factory/contracts/rows/local";
import { createClock } from "@nd-factory/core/clock";
import { z } from "zod";
import { createCommandRunner, type CommandResult, type CommandRunner } from "./command.ts";
import { endOfLog, hasLanded } from "./message-landing.ts";
import { type ImageFile, pruneImages, putImage } from "./message-images.ts";
import { cancelMessage, handedMessage, listMessages, messagesDir, putMessage } from "./messages.ts";
import { listQuestions, putAnswer, type QuestionAnswer } from "./questions.ts";
import { parseProcStat } from "./processes.ts";
import { listChangedLogs, type LogProbe } from "./pause-ranges.ts";
import { checkTranscriptPath, isSkipped, listSessions, listSubagents, readStatusFile, statusPath, type SessionNotice } from "./sessions.ts";
import { isErrno } from "./state.ts";
import { RpcRefusal, RpcUnanswered } from "./rpc-peer.ts";
import { readChunk, sha256Hex, tailDigest } from "./tail.ts";

// 開発コンテナの会話ログを集める部分（設計書の決定 13・23・24）。
// ホストの `run` は、名前つきボリューム nd-relay をマウントした収集コンテナへ、送る回ごとに `docker exec` を 1 回だけ打つ（collectOnce）。
// 収集コンテナの中では、同じ配布物が `collect` として動き、/nd-relay の下のコンテナごとのセッションファイルと会話ログの増えた分を返す
// （collectCommand）。`docker` のコマンドは引数の実行器（DockerRunner）で呼び、テストは偽の実行器に差し替える。
// 会話ログには書かない。共有ディレクトリに書くのは、問いへの答え（answer）と、会話へ渡す文（message）と添えた画像（image。7 日で消す）と、消したコンテナのディレクトリの後片付け（sweep）だけ

/** 収集コンテナの既定の名前（環境変数 `ND_RUNTIME_COLLECTOR` で変える） */
const COLLECTOR_DEFAULT_NAME = "nd-relay-collector";
/** 収集コンテナの中で、名前つきボリューム nd-relay をマウントする場所 */
export const RELAY_ROOT = "/nd-relay";
/** 収集コンテナの中の配布物の置き先 */
const COLLECTOR_BUNDLE_DIR = "/opt/nd-runtime";
/** `docker exec` の打ち切り（ミリ秒） */
export const COLLECT_TIMEOUT_MS = 10_000;
/** 消したコンテナのディレクトリを残す日数 */
const SWEEP_AFTER_DAYS = 30;
/** 後片付けの間隔（ミリ秒） */
export const SWEEP_EVERY_MS = 86_400_000;

// フロントから表示を始めた開発コンテナに置くもの（dev-container-relay.ts が置く）。配布物と同じディレクトリに並べる
/** コンテナの ID のファイル */
export const DEV_CONTAINER_ID_FILE = "container-id";
/** 共有ディレクトリの親。`<動かした利用者の番号>/<コンテナの ID>/` を、hook が作る */
export const DEV_RELAY_DIR = "relay";
/** 共有ディレクトリの中の、会話ログの置き場へのリンク。hook が書く */
export const PROJECTS_LINKS = "projects-links";

const DAY_MS = 86_400_000;
const CONTAINER_JSON_MAX_BYTES = 4_096;
/** セッションの共有ディレクトリから 1 回に読むファイルの上限。引継ぎ文書の写し（64 KB が 16 個）は、JSON の書き方で膨らんでも収まる */
const RELAY_FILE_MAX_BYTES = 8 * 1_048_576;
const ACCOUNT_NAME_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,63}$/;

export type DockerResult = CommandResult;
/** `docker` を引数で打つ */
export type DockerRunner = CommandRunner;

export type CollectorContext = {
  docker: DockerRunner;
  /** 収集コンテナの名前 */
  name: string;
  /** ホストの配布物（状態ディレクトリの `nd-runtime.mjs`） */
  bundlePath: string;
  /** 配布物の要約値と、収集コンテナに置いたと確かめた置き先（同じ回の中の確かめ直しを省く） */
  cache: { target?: string; placed?: string };
  /** nd ランタイムのコンテナの通り道。開いている間は、収集コンテナの代わりにここへ頼む（runtime-container.ts） */
  part?: CollectPart;
};

export type CollectPart = {
  /** 通り道が開いているか */
  open(): boolean;
  /** 収集コンテナを置き換え終えたか。通り道が切れている間は、収集コンテナが無いことを「使っていない」とみなさない */
  replaced(): boolean;
  /** 置き換えた後で、起動の直後か、コンテナの部分の入れ替えのために、通り道が開くのを待っているか。開けなかった・切れた後と、待ちすぎた後は偽 */
  opening(): boolean;
  /** `collectRequest` を 1 つ頼む。結果の形は確かめてある。失敗は投げる */
  collect(request: CollectRequest): Promise<CollectResponse>;
};

export type Cursor = Extract<CollectRequest, { op: "collect" }>["cursors"][number];
export type CollectResult = Extract<CollectResponse, { op: "collect" }>;
/** `opening` は、通り道が開くのを待っている（異常ではない）。サーバーへは送らない（run/heartbeat.ts） */
export type CollectorUnavailable = "not_running" | "docker_unavailable" | "not_used" | "opening";
/**
 * 集められなかった理由の種類（ログに残す）。stopped は収集コンテナが止まっている、not_open は通り道が開いていない、timed_out は時間切れ、refused は断られた、
 * output は応答の形の違い、mkdir・cp・exec は収集コンテナで打ったコマンドの失敗、error はほか（待つ間に通り道が切れた、など）
 */
type CollectFailure = "stopped" | "not_open" | "timed_out" | "refused" | "output" | "mkdir" | "cp" | "exec" | "error";
export type CollectUnavailable = { unavailable: Exclude<CollectorUnavailable, "not_running"> } | { unavailable: "not_running"; failure: CollectFailure };

export function createCollectorContext(docker: DockerRunner, env: NodeJS.ProcessEnv, bundlePath: string): CollectorContext {
  const name = env.ND_RUNTIME_COLLECTOR;
  return { docker, name: name !== undefined && name !== "" ? name : COLLECTOR_DEFAULT_NAME, bundlePath, cache: {} };
}

/** 本物の実行器。利用者の Docker の設定（context）をそのまま使う */
export const createDockerRunner = (): DockerRunner => createCommandRunner("docker");

/** 収集コンテナを使えない理由。使えれば null。`docker inspect` が「無い」なら not_used（置き換えた後なら opening か not_running）、止まっていれば not_running、`docker` を呼べなければ docker_unavailable */
async function inspectCollector(ctx: CollectorContext): Promise<CollectUnavailable | null> {
  if (ctx.part?.open() === true) return null;
  let result: DockerResult;
  try {
    result = await ctx.docker(["inspect", "--format", "{{.State.Running}}", ctx.name], { timeoutMs: COLLECT_TIMEOUT_MS });
  } catch {
    return { unavailable: "docker_unavailable" };
  }
  const missing = result.code !== 0;
  if (missing && !/no such (object|container)/i.test(`${result.stdout}${result.stderr}`)) return { unavailable: "docker_unavailable" };
  if (!missing && result.stdout.trim() === "true") return null;
  if (ctx.part?.opening() === true) return { unavailable: "opening" };
  if (!missing) return { unavailable: "not_running", failure: "stopped" };
  return ctx.part?.replaced() === true ? { unavailable: "not_running", failure: "not_open" } : { unavailable: "not_used" };
}

/** 収集コンテナの中の配布物のパス（`nd-runtime-<SHA-256 の先頭 12 字>.mjs`） */
async function bundleTarget(ctx: CollectorContext): Promise<string> {
  if (ctx.cache.target !== undefined) return ctx.cache.target;
  const digest = sha256Hex(await readFile(ctx.bundlePath)).slice(0, 12);
  ctx.cache.target = `${COLLECTOR_BUNDLE_DIR}/nd-runtime-${digest}.mjs`;
  return ctx.cache.target;
}

class CollectorFailure extends Error {
  readonly kind: CollectFailure;
  /** `cause` は、応答の形が違うときの、合わなかった所 */
  constructor(kind: CollectFailure, cause?: z.ZodError) {
    super(kind, { cause });
    this.kind = kind;
  }
}

/** 失敗の種類。誤りの文は、パスや中身を含みうるので使わない */
function failureOf(error: unknown): CollectFailure {
  if (error instanceof CollectorFailure) return error.kind;
  if (error instanceof RpcRefusal) return "refused";
  return (error instanceof RpcUnanswered && error.reason === "timed_out") || isErrno(error, "ETIMEDOUT") ? "timed_out" : "error";
}

/**
 * 収集コンテナに配布物が無ければ、置き先を `mkdir -p` で作ってから `docker cp` で入れる（`docker cp` は置き先の親ディレクトリを作らない）。
 * 名前に要約値を入れるので、ホストの nd ランタイムを入れ直すと別の名前になり、古い版を使わない。失敗は投げる
 */
async function ensureCollectorBundle(ctx: CollectorContext): Promise<string> {
  const target = await bundleTarget(ctx);
  if (ctx.cache.placed === target) return target;
  const present = await ctx.docker(["exec", ctx.name, "test", "-f", target], { timeoutMs: COLLECT_TIMEOUT_MS });
  if (present.code !== 0) {
    const made = await ctx.docker(["exec", ctx.name, "mkdir", "-p", COLLECTOR_BUNDLE_DIR], { timeoutMs: COLLECT_TIMEOUT_MS });
    if (made.code !== 0) throw new CollectorFailure("mkdir");
    const copied = await ctx.docker(["cp", ctx.bundlePath, `${ctx.name}:${target}`], { timeoutMs: COLLECT_TIMEOUT_MS });
    if (copied.code !== 0) throw new CollectorFailure("cp");
  }
  ctx.cache.placed = target;
  return target;
}

const collected = collectResponse.options[0].shape;
/** `collect` の応答の並びごとの、1 件の形 */
const COLLECTED_ITEMS = {
  containers: collected.containers.element,
  sessions: collected.sessions.element,
  statuses: collected.statuses.element,
  reads: collected.reads.element,
  changed_logs: collected.changed_logs.unwrap().element,
  questions: collected.questions.unwrap().element,
  messages: collected.messages.unwrap().element,
} as const satisfies Record<Exclude<keyof CollectResult, "op">, z.ZodType>;
const ofContainer = z.looseObject({ container_id: containerId });

/** `collect` の応答から、形の合わない件だけを外す。外した件のコンテナは、消えたとみなさず、読めないセッション（`unreadable`）を持つものとして残す */
function dropUnfit(json: unknown): unknown {
  if (typeof json !== "object" || json === null) return json;
  const kept: Record<string, unknown> = { ...json };
  const unread = new Set<string>();
  for (const [name, item] of Object.entries(COLLECTED_ITEMS)) {
    const list = kept[name];
    if (!Array.isArray(list)) continue;
    kept[name] = list.flatMap((one: unknown) => {
      if (item.safeParse(one).success) return [one];
      const id = ofContainer.safeParse(one).data?.container_id;
      if (id === undefined) return [];
      unread.add(id);
      return name === "containers" ? [{ container_id: id, container_json: false, container_name: null, changed_at: null }] : [];
    });
  }
  if (Array.isArray(kept["sessions"])) kept["sessions"] = [...(kept["sessions"] as unknown[]), ...[...unread].map((container_id) => ({ container_id, skipped: "unreadable" }))];
  return kept;
}

/**
 * 応答の形を確かめる。中身はセッションから来るので、形の違うものは投げる。`collect` は、1 つのセッションの置き場の中身で
 * ほかのセッションまで読めなくならないよう、合わない件だけを外す
 */
export function parseCollected(request: CollectRequest, json: unknown): CollectResponse {
  const whole = collectResponse.safeParse(json);
  const parsed = !whole.success && request.op === "collect" ? collectResponse.safeParse(dropUnfit(json)) : whole;
  if (!parsed.success) throw new CollectorFailure("output", parsed.error);
  if (parsed.data.op !== request.op) throw new CollectorFailure("output");
  return parsed.data;
}

/**
 * 要求を 1 つ行う。nd ランタイムのコンテナの通り道が開いていればそこへ頼み、開いていなければ、収集コンテナの中で配布物を 1 回打つ。
 * 失敗は投げる（`code` が ENOENT なら docker が無い）
 */
async function execCollector(ctx: CollectorContext, request: CollectRequest): Promise<CollectResponse> {
  if (ctx.part?.open() === true) return await ctx.part.collect(request);
  const target = await ensureCollectorBundle(ctx);
  const result = await ctx.docker(["exec", "-i", ctx.name, "node", target, "collect"], { input: JSON.stringify(request), timeoutMs: COLLECT_TIMEOUT_MS });
  if (result.code !== 0) {
    // 収集コンテナを作り直すと置いた配布物が消えるので、次の回は確かめ直す
    ctx.cache.placed = undefined;
    throw new CollectorFailure("exec");
  }
  let json: unknown;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    throw new CollectorFailure("output");
  }
  return parseCollected(request, json);
}

/** 実行の会話の会話ログを、offset から 1 チャンク読ませる（#1458）。収集コンテナを使えないか読めなければ投げる */
export async function readTalkOnce(ctx: CollectorContext, containerId: string, path: string, offset: number): Promise<{ body: Uint8Array; missing: "gone" | "outside" | null }> {
  const response = await execCollector(ctx, { op: "talk", container_id: containerId, path, offset });
  if (response.op !== "talk") throw new CollectorFailure("output");
  return { body: new Uint8Array(Buffer.from(response.body, "base64")), missing: response.missing ?? null };
}

/**
 * 送る回ごとに 1 回呼ぶ。収集コンテナへ `collect` の `docker exec` を 1 回だけ打ち、すべてのコンテナのセッションファイルと、
 * `cursors` の会話ログの増えた分を受ける。`cursors` は呼ぶ側が最後に送った時刻の古い順に並べる。
 * 使えないときは理由を返し、呼ぶ側は開発コンテナの分の位置を進めない。`changedSince` を渡すと、その時刻から後に書かれた会話ログの一覧も受ける
 */
export async function collectOnce(
  ctx: CollectorContext,
  cursors: readonly Cursor[],
  maxBytes: number = BATCH_BODY_LIMIT,
  changedSince?: number,
): Promise<CollectResult | CollectUnavailable> {
  const unavailable = await inspectCollector(ctx);
  if (unavailable !== null) return unavailable;
  try {
    const response = await execCollector(ctx, {
      op: "collect",
      cursors: [...cursors],
      max_bytes: maxBytes,
      ...(changedSince === undefined ? {} : { changed_since: changedSince }),
    });
    return response as CollectResult;
  } catch (error) {
    if (isErrno(error, "ENOENT")) return { unavailable: "docker_unavailable" };
    // 待つ間に、本体がコンテナの部分を入れ替えるために閉じた
    if (ctx.part?.opening() === true) return { unavailable: "opening" };
    return { unavailable: "not_running", failure: failureOf(error) };
  }
}

/** 本文を読まずに大きさだけを見る `cursors` の位置。どの会話ログの大きさよりも後ろなので、収集コンテナは本文を返さない */
const SIZE_ONLY_OFFSET = Number.MAX_SAFE_INTEGER;

export const sizeCursor = (containerId: string, path: string): Cursor => ({ container_id: containerId, path, device: 0, inode: 0, offset: SIZE_ONLY_OFFSET });

/** `reads` を、大きさだけを見た結果（パスごと）と、増えた分を読んだ結果に分ける */
export function splitProbes(all: CollectResult["reads"]): { probes: Map<string, LogProbe>; reads: CollectResult["reads"] } {
  const probes = new Map<string, LogProbe>();
  for (const read of all) {
    if (read.offset !== SIZE_ONLY_OFFSET) continue;
    const missing = read.device === 0 && read.inode === 0 && read.size === 0;
    probes.set(read.path, missing ? { kind: "missing" } : { kind: "present", ino: read.inode, size: read.size });
  }
  return { probes, reads: all.filter((read) => read.offset !== SIZE_ONLY_OFFSET) };
}

/** `docker ps -a` を 1 回打ち、Docker のコンテナの ID ごとの状態を返す。`docker` を呼べなければ null */
export async function dockerContainerStates(ctx: CollectorContext): Promise<ReadonlyMap<string, "running" | "stopped" | "paused"> | null> {
  let result: DockerResult;
  try {
    result = await ctx.docker(["ps", "-a", "--no-trunc", "--format", "{{.ID}} {{.State}}"], { timeoutMs: COLLECT_TIMEOUT_MS });
  } catch {
    return null;
  }
  if (result.code !== 0) return null;
  const states = new Map<string, "running" | "stopped" | "paused">();
  for (const line of result.stdout.split("\n")) {
    const [id, state] = line.trim().split(/\s+/);
    if (id === undefined || id === "") continue;
    states.set(id, state === "running" || state === "paused" ? state : "stopped");
  }
  return states;
}

/**
 * 動いている開発コンテナへ `docker exec` を 1 回打ち、番号ごとに、プロセスの始まった時刻の印（無ければ null）を返す。番号はコンテナの中のもの。
 * `docker` を呼べない・exec が失敗したときは null（有無を確かめられない）。`dockerId` には、`dockerContainerStates` が返した ID だけを渡す
 */
export async function containerProcesses(ctx: CollectorContext, dockerId: string, pids: readonly number[]): Promise<ReadonlyMap<number, string | null> | null> {
  const script = 'for p; do cat "/proc/$p/stat" 2>/dev/null; done; echo end';
  let result: DockerResult;
  try {
    result = await ctx.docker(["exec", "--user", "0", dockerId, "sh", "-c", script, "sh", ...pids.map(String)], { timeoutMs: COLLECT_TIMEOUT_MS });
  } catch {
    return null;
  }
  // 最後まで動いたときだけ、載っていない番号を「無い」と読む
  const lines = result.stdout.trimEnd().split("\n");
  if (result.code !== 0 || lines.pop() !== "end") return null;
  const found = new Map(lines.flatMap((line) => parseProcStat(line) ?? []).map((p) => [p.pid, p.started]));
  return new Map(pids.map((pid) => [pid, found.get(pid) ?? null]));
}

/**
 * 1 日に 1 回、消したコンテナのディレクトリを収集コンテナに片付けさせる。前の成功から 24 時間たっていない・`docker` を使えない・
 * 失敗したときは null を返す（呼ぶ側は成功の時刻を書かない）。成功したら消したコンテナの ID の並びを返す
 */
export async function sweepOnce(ctx: CollectorContext, nowMs: number, lastSweptAtMs: number | null): Promise<readonly string[] | null> {
  if (lastSweptAtMs !== null && nowMs - lastSweptAtMs < SWEEP_EVERY_MS) return null;
  const states = await dockerContainerStates(ctx);
  if (states === null) return null;
  try {
    const response = await execCollector(ctx, { op: "sweep", docker_ids: [...states.keys()], now: nowMs });
    return response.op === "sweep" ? response.removed : null;
  } catch {
    return null;
  }
}

/** 開発コンテナの問いへ答えを置く（null なら確定した答えを片付ける）。収集コンテナを使えなければ false */
export async function answerOnce(ctx: CollectorContext, question: { container_id: string; session_id: string; question_id: string }, answer: QuestionAnswer | null): Promise<boolean> {
  try {
    const { container_id, session_id, question_id } = question;
    await execCollector(ctx, { op: "answer", container_id, session_id, question_id, answer });
    return true;
  } catch {
    return false;
  }
}

/** 開発コンテナの会話へ文を置き（null なら確定した文を片付ける）、置いた後の状態を返す。収集コンテナを使えなければ null */
export async function messageOnce(ctx: CollectorContext, session: { container_id: string; session_id: string }, message: SessionMessage | null): Promise<MessageState | null> {
  try {
    const response = await execCollector(ctx, { op: "message", container_id: session.container_id, session_id: session.session_id, message });
    return response.op === "message" ? response.state : null;
  } catch {
    return null;
  }
}

/** 会話へ置いた文を、hook が受け取る前なら外し、その後の状態を返す。収集コンテナを使えなければ null */
export async function cancelOnce(ctx: CollectorContext, session: { container_id: string; session_id: string }, inputId: string): Promise<MessageState | null> {
  try {
    const response = await execCollector(ctx, { op: "message", container_id: session.container_id, session_id: session.session_id, message: null, cancel: inputId });
    return response.op === "message" ? response.state : null;
  } catch {
    return null;
  }
}

/** 会話の文に添える画像を書き、コンテナの中の絶対パスを返す。会話が無いか、収集コンテナを使えなければ null */
export async function imageOnce(ctx: CollectorContext, { container_id, session_id, input_id }: { container_id: string; session_id: string; input_id: string }, image: ImageFile): Promise<string | null> {
  try {
    const response = await execCollector(ctx, { op: "image", container_id, session_id, input_id, ...image });
    return response.op === "image" ? response.path : null;
  } catch {
    return null;
  }
}

// ---- 収集コンテナの中 ----

/**
 * `<root>/<コンテナの ID>/projects` と、`<root>/<コンテナの ID>/accounts/<名前>/projects`（名前は形の中のもの、リンクでない実のディレクトリだけ）の
 * 実パスの並びを返す（決定 23）
 */
export async function containerProjectsRoots(root: string, containerId: string): Promise<readonly string[]> {
  const base = join(root, containerId);
  const roots: string[] = [];
  const projects = await realDirectory(join(base, "projects"));
  if (projects !== null) roots.push(projects);
  let names: string[];
  try {
    names = await readdir(join(base, "accounts"));
  } catch {
    return roots;
  }
  for (const name of names.sort()) {
    if (!ACCOUNT_NAME_PATTERN.test(name)) continue;
    const account = join(base, "accounts", name);
    const info = await lstat(account).catch(() => null);
    if (info === null || !info.isDirectory()) continue;
    const path = await realDirectory(join(account, "projects"));
    if (path !== null) roots.push(path);
  }
  return roots;
}

/** hook が残したリンクの指す、会話ログの置き場の実パス。開発コンテナの中で、Claude Code と同じ利用者で読むときだけ使う */
async function linkedProjectsRoots(root: string, containerId: string): Promise<readonly string[]> {
  const links = join(root, containerId, PROJECTS_LINKS);
  const roots = await Promise.all((await readdir(links).catch(() => [])).map((name) => realpath(join(links, name)).catch(() => null)));
  return roots.filter((path) => path !== null);
}

type ProjectsRoots = (root: string, containerId: string) => Promise<readonly string[]>;

/** リンクでない実のディレクトリなら実パス、ほかは null */
async function realDirectory(path: string): Promise<string | null> {
  const info = await lstat(path).catch(() => null);
  if (info === null || !info.isDirectory()) return null;
  return await realpath(path).catch(() => null);
}

/**
 * コンテナの部分が、`root` の下のセッションの共有ディレクトリのファイルを読む。中身はセッションが書くので、リンク・パイプ・上限を超えるものは読まない。
 * 無いか読めなければ null
 */
export async function readRelayFile(root: string, sessionId: string, file: string): Promise<string | null> {
  const dir = await realDirectory(join(root, sessionId));
  if (dir === null) return null;
  const handle = await open(join(dir, file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (handle === null) return null;
  try {
    const info = await handle.stat();
    return info.isFile() && info.size <= RELAY_FILE_MAX_BYTES ? await handle.readFile("utf8") : null;
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

type ContainerJson = { dockerContainerId: string | null; name: string | null };

/** `container.json` をリンクをたどらずに読む。無い・読めない・形が違えば null */
async function readContainerJson(dir: string): Promise<ContainerJson | null> {
  let handle;
  try {
    handle = await open(join(dir, "container.json"), constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const buffer = Buffer.alloc(CONTAINER_JSON_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > CONTAINER_JSON_MAX_BYTES) return null;
    const value: unknown = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const docker = record["docker_container_id"];
    const name = record["name"];
    return {
      dockerContainerId: typeof docker === "string" && docker !== "" ? docker : null,
      name: typeof name === "string" && name !== "" ? name.slice(0, 64) : null,
    };
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

/** ボリュームの下のコンテナのディレクトリの名前（リンクでないディレクトリで、コンテナの ID の形のもの） */
async function containerDirs(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory() && containerId.safeParse(entry.name).success)
    .map((entry) => entry.name)
    .sort();
}

/** 収集コンテナが返すセッションファイルの中身（確かめた値だけを、セッションファイルの項目の名前で並べ直したもの） */
function sessionFileOf(notice: SessionNotice): Record<string, unknown> {
  return {
    session_id: notice.sessionId,
    name: notice.name,
    role: notice.role,
    started_at: notice.startedAt,
    ...(notice.ndfVersion === undefined ? {} : { ndf_version: notice.ndfVersion }),
    container_id: notice.containerId,
    transcript_path: notice.transcriptPath,
    ...(notice.configDir === undefined ? {} : { config_dir: notice.configDir }),
    ...(notice.noRelay === true ? { relay: false } : {}),
    ...(notice.process === undefined ? {} : { process: notice.process }),
    ...(notice.continues === undefined ? {} : { continues: notice.continues }),
    ...(notice.working === true ? { working: true } : {}),
    ...(notice.workingSince === undefined ? {} : { working_since: notice.workingSince }),
    ...(notice.background === undefined ? {} : { background: notice.background }),
  };
}

const STATUS_SKIP = { status_too_large: "too_large", status_invalid: "invalid_json", symlink: "unreadable" } as const;

type CollectBody = Omit<CollectResult, "op"> & { questions: NonNullable<CollectResult["questions"]>; messages: NonNullable<CollectResult["messages"]> };

/** 1 つのコンテナのディレクトリを読み、セッションファイルと status を足す。読めなければ投げる（呼ぶ側がそのコンテナだけを読めない側に回す） */
async function collectContainer(root: string, id: string, out: CollectBody, rootsOf: ProjectsRoots): Promise<void> {
  const dir = join(root, id);
  const realDir = await realpath(dir);
  const listed = await listSessions(dir, id);
  const roots = await rootsOf(root, id);
  for (const item of listed) {
    if (isSkipped(item)) {
      out.sessions.push({ container_id: id, skipped: item.skipped === "container_mismatch" ? "rejected_path" : "unreadable" });
      continue;
    }
    // 会話ログの実パスがこのコンテナのディレクトリの外なら読まない（アカウントの projects をボリュームへ向けていない）
    const written = item.transcriptPath;
    const real = await realpath(written).catch(() => null);
    if (rootsOf === containerProjectsRoots && (!written.startsWith(realDir + sep) || (real !== null && !real.startsWith(realDir + sep)))) {
      out.sessions.push({ container_id: id, skipped: "outside_volume" });
      continue;
    }
    const check = await checkTranscriptPath(written, roots);
    if (!check.ok && check.reason !== "missing") {
      out.sessions.push({ container_id: id, skipped: "rejected_path" });
      continue;
    }
    // relay: false のセッションは、サブエージェントの会話ログも見ない
    let unreadSubagents = false;
    const subagents = check.ok && item.noRelay !== true ? await listSubagents(check.path, roots, (reason) => (unreadSubagents ||= reason === "read_error")) : [];
    // 読めなかったことをログに残させる。会話は残し、サブエージェントの会話ログは送った位置を覚えたまま、読めた回に続きを送る
    if (unreadSubagents) out.statuses.push({ container_id: id, session_id: item.sessionId, skipped: "unreadable" });
    out.sessions.push({
      container_id: id,
      file: sessionFileOf(item),
      subagents: subagents.map((s) => ({ path: s.check.path, agent_id: s.agentId, ...(s.toolUseId === undefined ? {} : { tool_use_id: s.toolUseId }) })),
    });
    // relay: false のセッションの status のファイルは開かない
    if (item.noRelay === true) continue;
    const status = await readStatusFile(statusPath(dir, item.sessionId));
    if (status.ok) out.statuses.push({ container_id: id, session_id: item.sessionId, status: status.value as Record<string, unknown> });
    else if (status.reason !== "missing") out.statuses.push({ container_id: id, session_id: item.sessionId, skipped: STATUS_SKIP[status.reason] });
  }
}

type CollectRead = CollectBody["reads"][number];

/**
 * `cursors` の会話ログを順に読み、合計が `maxBytes` を超える手前で止める。開けない・置き場の外のものは返さない。
 * 1 つの会話ログを読めなくても（属性は取れるが読む権限が無い、など）、その会話ログだけを返さずに次へ進む（ホストは位置を進めない）
 */
async function collectReads(root: string, cursors: readonly Cursor[], maxBytes: number, projectsRoots: ProjectsRoots): Promise<CollectBody["reads"]> {
  const reads: CollectBody["reads"] = [];
  const rootsOf = new Map<string, readonly string[]>();
  let total = 0;
  for (const cursor of cursors) {
    if (!containerId.safeParse(cursor.container_id).success) continue;
    let read: CollectRead | null;
    try {
      const roots = rootsOf.get(cursor.container_id) ?? (await projectsRoots(root, cursor.container_id));
      rootsOf.set(cursor.container_id, roots);
      read = await readCursor(cursor, roots);
    } catch {
      continue;
    }
    if (read === null) continue;
    const length = Buffer.byteLength(read.body, "base64");
    if (total + length > maxBytes) break;
    total += length;
    reads.push(read);
  }
  return reads;
}

/** 会話ごとの文の受け渡しの状態。hook が受け取った文には、会話ログに載ったかを添える */
async function collectMessages(root: string, id: string, rootsOf: ProjectsRoots): Promise<CollectBody["messages"]> {
  const dir = join(root, id);
  return await Promise.all(
    (await listMessages(dir)).map(async (state) => {
      const handed = state.handed === null ? null : await handedMessage(dir, state.session_id);
      return { container_id: id, ...state, ...(handed === null ? {} : { landed: await hasLanded(handed.text, handed.log, await rootsOf(root, id)) }) };
    }),
  );
}

/** 会話へ文を置くか、置いた文を外す。置くときは、載ったかを後で確かめるため、会話ログの今の終わりも残す */
async function placeMessage(root: string, { container_id, session_id, message, cancel }: Extract<CollectRequest, { op: "message" }>, rootsOf: ProjectsRoots): Promise<MessageState> {
  const dir = join(root, container_id);
  if (cancel !== undefined) return await cancelMessage(dir, session_id, cancel);
  const notice = message === null ? undefined : (await listSessions(dir, container_id)).find((one): one is SessionNotice => !isSkipped(one) && one.sessionId === session_id);
  const log = notice === undefined ? null : await endOfLog(notice.transcriptPath, await rootsOf(root, container_id));
  return await putMessage(dir, session_id, message, log);
}

/** 会話の文に添える画像を書く。文を受けたことのある会話でなければ null（同じコンテナの、ほかの利用者の置き場に書かない） */
async function placeImage(root: string, { container_id, session_id, input_id, number, extension, body }: Extract<CollectRequest, { op: "image" }>): Promise<string | null> {
  const dir = join(root, container_id);
  if (!(await containerDirs(root)).includes(container_id) || !(await listMessages(dir)).some((state) => state.session_id === session_id)) return null;
  return await putImage(dir, messagesDir(dir), input_id, { number, extension, body });
}

/** `cursors` の 1 つを読む。返さないときは null。読めなければ投げる（呼ぶ側がその会話ログだけを飛ばす） */
async function readCursor(cursor: Cursor, roots: readonly string[]): Promise<CollectRead | null> {
  const check = await checkTranscriptPath(cursor.path, roots);
  if (!check.ok) {
    // 消えた会話ログは、大きさ 0 として返す（ホストが「欠落範囲」のマーカーを送る）
    return check.reason === "missing" ? { path: cursor.path, device: 0, inode: 0, size: 0, offset: cursor.offset, body: "", prev_tail_sha256: "" } : null;
  }
  const base = { path: cursor.path, device: check.dev, inode: check.ino, offset: cursor.offset };
  // 置き換わった会話ログは読まない（ホストが「欠落範囲」のマーカーを送り、世代を進める）。同一性が 0 なら、ホストがまだ知らないので比べない
  const known = cursor.device !== 0 || cursor.inode !== 0;
  const replaced = cursor.offset > 0 && known && (cursor.device !== check.dev || cursor.inode !== check.ino);
  if (replaced || check.size < cursor.offset) return { ...base, size: check.size, body: "", prev_tail_sha256: "" };
  // 送信済みの位置の直前の要約値は、増えた分が無くても返す（ホストの記録の要約値を埋め直す）
  const prevTail = await tailDigest(check.path, cursor.offset);
  const chunk = check.size === cursor.offset ? null : await readChunk(check.path, cursor.offset);
  if (chunk === null || "shrunk" in chunk) return { ...base, size: chunk?.size ?? check.size, body: "", prev_tail_sha256: chunk === null ? prevTail : "" };
  return { ...base, size: chunk.size, body: Buffer.from(chunk.bytes).toString("base64"), prev_tail_sha256: prevTail };
}

/**
 * 実行の会話の会話ログを、offset から 1 チャンク読む（#1458）。パスはコンテナの会話ログの置き場（projects/ と NDF のアカウントごとの projects/）の下に限り、
 * 実パスがその外か、リンクか、.jsonl でなければ outside、無ければ gone を返す。増えていないか行の途中なら、本文を空で返す
 */
async function readTalk(root: string, { container_id, path, offset }: Extract<CollectRequest, { op: "talk" }>, rootsOf: ProjectsRoots): Promise<Extract<CollectResponse, { op: "talk" }>> {
  if (!(await containerDirs(root)).includes(container_id) || path.split("/").includes("..")) return { op: "talk", body: "", missing: "outside" };
  const roots = await rootsOf(root, container_id);
  let missing: "gone" | "outside" = "gone";
  for (const base of roots) {
    const check = await checkTranscriptPath(join(base, path), roots);
    if (!check.ok) {
      if (check.reason !== "missing") missing = "outside";
      continue;
    }
    const chunk = await readChunk(check.path, offset);
    return { op: "talk", body: chunk === null || "shrunk" in chunk ? "" : Buffer.from(chunk.bytes).toString("base64") };
  }
  return { op: "talk", body: "", missing };
}

/**
 * 収集コンテナの中でだけ動く。標準入力の `collectRequest` を読み、`op: "collect"` なら `root`（/nd-relay）の下のコンテナごとの
 * セッションファイル・status・問いと文の状態と `cursors` の会話ログの増えた分を、`op: "answer"` なら問いへ答えを置き、`op: "message"` なら会話へ文を置き、`op: "image"` なら文に添える画像を書き、`op: "sweep"` なら消したコンテナの ID を、標準出力へ書く。
 * 1 つのコンテナのディレクトリを読めなくても、そのコンテナのセッションに `unreadable` を付けて、ほかのコンテナは続ける。
 * `rootsOf` は、読んでよい会話ログの置き場の決め方。
 * 終了コード: 0 正常・2 入力の形の誤り
 */
export async function collectCommand(root: string, stdin: Readable, stdout: Writable, rootsOf: ProjectsRoots = containerProjectsRoots): Promise<number> {
  const request = await readRequest(stdin);
  if (request === null) return 2;
  await writeResponse(stdout, await collectResponseOf(root, request, rootsOf));
  return 0;
}

/** 1 つの要求を `root` の下で行い、応答を返す（collectCommand と、nd ランタイムのコンテナの部分が使う） */
export async function collectResponseOf(root: string, request: CollectRequest, rootsOf: ProjectsRoots = containerProjectsRoots): Promise<CollectResponse> {
  let response: CollectResponse;
  if (request.op === "sweep") {
    response = { op: "sweep", removed: [...(await sweepContainers(root, new Set(request.docker_ids), request.now))] };
  } else if (request.op === "answer") {
    // リンクのディレクトリへは書かない
    if ((await containerDirs(root)).includes(request.container_id)) await putAnswer(join(root, request.container_id), request.session_id, request.question_id, request.answer);
    response = { op: "answer" };
  } else if (request.op === "message") {
    const known = (await containerDirs(root)).includes(request.container_id);
    response = { op: "message", state: known ? await placeMessage(root, request, rootsOf) : null };
  } else if (request.op === "image") {
    response = { op: "image", path: await placeImage(root, request) };
  } else if (request.op === "talk") {
    response = await readTalk(root, request, rootsOf);
  } else {
    const body: CollectBody = { containers: [], sessions: [], statuses: [], reads: [], questions: [], messages: [] };
    for (const id of await containerDirs(root)) {
      // 消せなくても、会話は読む。次の回にまた消す
      await pruneImages(join(root, id), createClock().epochMs()).catch(() => undefined);
      const meta = await readContainerJson(join(root, id));
      const info = await lstat(join(root, id)).catch(() => null);
      body.containers.push({
        container_id: id,
        container_json: meta !== null,
        container_name: meta?.name ?? null,
        changed_at: info === null ? null : Math.floor(info.mtimeMs),
        ...(meta?.dockerContainerId == null ? {} : { docker_container_id: meta.dockerContainerId }),
      });
      try {
        await collectContainer(root, id, body, rootsOf);
        body.questions.push(...(await listQuestions(join(root, id))).map((question) => ({ container_id: id, ...question })));
        body.messages.push(...(await collectMessages(root, id, rootsOf)));
      } catch {
        body.sessions.push({ container_id: id, skipped: "unreadable" });
      }
    }
    body.reads = await collectReads(root, request.cursors, request.max_bytes, rootsOf);
    if (request.changed_since !== undefined) {
      body.changed_logs = [];
      for (const { container_id } of body.containers) {
        // 一覧を作れなかったコンテナは載せない（ホストはそのコンテナの分を送らずに、次の回に見直す）
        const logs = await listChangedLogs(await rootsOf(root, container_id), request.changed_since).catch(() => null);
        if (logs !== null) body.changed_logs.push({ container_id, logs });
      }
    }
    response = { op: "collect", ...body };
  }
  return response;
}

async function readRequest(stdin: Readable): Promise<CollectRequest | null> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  try {
    return collectRequest.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch {
    return null;
  }
}

const writeResponse = (stdout: Writable, response: CollectResponse): Promise<void> =>
  new Promise<void>((resolve, reject) => stdout.write(JSON.stringify(response), (error) => (error ? reject(error) : resolve())));

// ---- フロントから表示を始めた開発コンテナの中 ----

/** 利用者 1 人分の `collect --user-root <root>` を、その利用者で動かし、標準出力を返す。失敗は投げる */
export type RunAsUser = (owner: { uid: number; gid: number }, root: string, input: string) => string;

/** 開発コンテナの中で、Claude Code と同じ利用者で動く。hook が残した置き場の下の会話ログだけを開く */
export const collectUserCommand = (root: string, stdin: Readable, stdout: Writable): Promise<number> => collectCommand(root, stdin, stdout, linkedProjectsRoots);

/**
 * 開発コンテナの中で root で動き、共有ディレクトリ（`<base>/<利用者の番号>/`）ごとに、その利用者で読ませた結果を 1 つにつなぐ。
 * root のまま会話ログを開くと、その利用者に読めないファイルまで読めるため、利用者を替える。1 人分でも読めなければ投げる（ホストは前の値を保つ）。
 * 答えと文も、待っている hook の利用者で置く。終了コード: 0 正常・2 受けない要求
 */
export async function collectDevCommand(base: string, stdin: Readable, stdout: Writable, runAs: RunAsUser): Promise<number> {
  const request = await readRequest(stdin);
  // 実行の会話はセッションのコンテナにだけあり、開発コンテナでは読まない
  if (request === null || request.op === "sweep" || request.op === "talk") return 2;
  const responses: CollectResponse[] = [];
  for (const name of await readdir(base)) {
    const root = join(base, name);
    const info = await lstat(root);
    // ほかの利用者の名前で作られたディレクトリは読まない
    if (!info.isDirectory() || String(info.uid) !== name) continue;
    responses.push(collectResponse.parse(JSON.parse(runAs({ uid: info.uid, gid: info.gid }, root, JSON.stringify(request)))));
  }
  await writeResponse(stdout, joinResponses(request, responses));
  return 0;
}

/** 利用者ごとの結果を 1 つにつなぐ */
function joinResponses(request: Exclude<CollectRequest, { op: "sweep" | "talk" }>, responses: readonly CollectResponse[]): CollectResponse {
  if (request.op === "answer") return { op: "answer" };
  if (request.op === "image") return { op: "image", path: responses.flatMap((r) => (r.op === "image" && r.path !== null ? [r.path] : []))[0] ?? null };
  if (request.op === "message") {
    // 会話は 1 人の利用者のもの。ほかの利用者のディレクトリは、会話を知らないと答える
    const states = responses.flatMap((r) => (r.op === "message" && r.state !== null ? [r.state] : []));
    return { op: "message", state: states.find((s) => s.phase !== "closed" || s.message !== null || s.handed !== null) ?? states[0] ?? null };
  }
  const reads = responses.flatMap((r) => (r.op === "collect" ? [r] : []));
  return {
    op: "collect",
    containers: reads.flatMap((r) => r.containers),
    sessions: reads.flatMap((r) => r.sessions),
    statuses: reads.flatMap((r) => r.statuses),
    reads: reads.flatMap((r) => r.reads),
    questions: reads.flatMap((r) => r.questions ?? []),
    messages: reads.flatMap((r) => r.messages ?? []),
    ...(request.changed_since === undefined ? {} : { changed_logs: reads.flatMap((r) => r.changed_logs ?? []) }),
  };
}

/** ディレクトリの下（そのディレクトリを含む）のどのファイルとディレクトリの変更の時刻（`lstat`）も `before` より前か。リンクはたどらない */
async function allOlderThan(path: string, before: number): Promise<boolean> {
  const info = await lstat(path);
  if (info.mtimeMs >= before) return false;
  if (!info.isDirectory()) return true;
  for (const name of await readdir(path)) {
    if (!(await allOlderThan(join(path, name), before))) return false;
  }
  return true;
}

/**
 * `root` の下のコンテナのディレクトリのうち、`container.json` の Docker のコンテナの ID が `dockerIds` に無く、ディレクトリの下のどのファイルも
 * `SWEEP_AFTER_DAYS` 日より前に書かれたものだけを消し、消したコンテナの ID を返す。`container.json` の無い・読めないディレクトリは消さない。
 * シンボリックリンクはたどらず、リンクそのものを消す。消す途中で失敗したものは飛ばす
 */
export async function sweepContainers(root: string, dockerIds: ReadonlySet<string>, nowMs: number): Promise<readonly string[]> {
  const removed: string[] = [];
  const before = nowMs - SWEEP_AFTER_DAYS * DAY_MS;
  for (const id of await containerDirs(root)) {
    const dir = join(root, id);
    try {
      const meta = await readContainerJson(dir);
      if (meta?.dockerContainerId == null || dockerIds.has(meta.dockerContainerId)) continue;
      if (!(await allOlderThan(dir, before))) continue;
      // rm の再帰はシンボリックリンクをたどらず、リンクそのものを消す
      await rm(dir, { recursive: true, force: true });
      removed.push(id);
    } catch {
      // 権限・消している途中: 次の回にもう一度見る
    }
  }
  return removed;
}
