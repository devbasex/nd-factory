// 何を送るかの選び方。時計と状態だけを受ける関数にして、単体テストで規則を確認する（詳細設計の「分岐の条件と結果」）

/** 要求と要求の間の下限（ミリ秒）。`$connect` も同じ列に並べる */
export const REQUEST_SPACING_MS = 2_000;
/** ハートビートの間隔（ミリ秒）。送っていないバイト列があっても、70 秒までは後に回す */
const HEARTBEAT_INTERVAL_MS = 60_000;
const HEARTBEAT_MAX_DELAY_MS = 70_000;
/** WebSocket が切れている間のリクエストの間隔の上限（ミリ秒） */
export const DISCONNECTED_INTERVAL_MS = 15_000;

type SendKind = "connect" | "heartbeat" | "chunk" | "inputs" | "results" | "approval" | "answers" | "answer_results" | "session_instructions" | "session_reports" | "session_secrets" | "cloud_tokens" | "auth_logins" | "auth_reports" | "runtime_update" | "settings" | "setting_changes" | "setting_results" | "wait";

/** 失敗が続いている種類の、次に送ってよい時刻と、今の間隔 */
export type SendBackoff = { untilMs: number; delayMs: number };

export type SendView = {
  /** 直前の要求（`$connect` を含む）を送った時刻 */
  lastRequestAtMs: number | null;
  lastRequestKind: Exclude<SendKind, "wait"> | null;
  /** 直前のハートビートを送った時刻。まだ送っていなければ null */
  lastHeartbeatAtMs: number | null;
  /** 429 `request_limit` と、つながらないときの待ちの終わり。すべての要求を止める */
  blockedUntilMs: number;
  /** 送れなかった種類の待ち。その種類だけを止め、ほかは先に送る */
  backoffs: ReadonlyMap<SendView["lastRequestKind"], SendBackoff>;
  /** 429 `storage_limit` の待ちの終わり。チャンクの要求だけを止める */
  chunksBlockedUntilMs: number;
  paused: boolean;
  /** WebSocket がつながっている */
  wsConnected: boolean;
  /** 次につなぐ時刻。つながない（URL を受けていない）ときは null */
  wsRetryAtMs: number | null;
  /** 送っていないバイト列がある（変わった status だけでは数えない） */
  hasPending: boolean;
  /** 前の要求がチャンクで、その回にたまった分がまだ残る */
  roundRemaining: boolean;
  /** `wake` を受けてから、まだ要求を送っていない */
  wakePending: boolean;
  /** 2xx のハートビートでまだ知らせていないセッションファイルか、開いている問いの変化か、変わったセッションのキューか承認待ちがある */
  unreported: boolean;
  /** 画面からの入力があると知らされて、まだ受け取っていない */
  inputsDue: boolean;
  /** まだ返していない、入力の結果がある */
  resultsDue: boolean;
  /** 承認への答えがあると知らされて、まだ受け取っていない。下の 2 つと合わせ、会話を送らない設定（`paused` が真）でも送る。一時停止の間は偽にして渡す */
  answersDue: boolean;
  /** まだ送っていない、渡せなかった答えの結果がある */
  answerResultsDue: boolean;
  /** セッションのコンテナの指示があると知らされて、まだ受け取っていない。承認への答えと同じ扱いにする */
  sessionInstructionsDue: boolean;
  /** まだ送っていない、セッションのコンテナの知らせがある */
  sessionReportsDue: boolean;
  /** 始める途中のセッションが、シークレットの受け取りを待っている */
  sessionSecretsDue: boolean;
  /** セッションに渡すクラウドの 1 時間の証明の、受け取りか入れ替えの時刻が来ている。シークレットと同じ扱いにする */
  cloudTokensDue: boolean;
  /** NDF の認証のログインがあると知らされて、まだ受け取っていない。セッションのコンテナの指示と同じ扱いにする */
  authLoginsDue: boolean;
  /** まだ送っていない、NDF の認証の知らせか状態がある */
  authReportsDue: boolean;
  /** サーバーが求めた承認資料がある */
  approvalDue: boolean;
  /** nd ランタイムの新しい版があると知らされて、まだ受け取っていない。会話を送らない設定でも、一時停止の間も送る */
  runtimeUpdateDue: boolean;
  /** まだ送っていない、ndf設定の読み取りがある。会話を送らない設定でも送る。一時停止の間は偽にして渡す */
  settingsDue: boolean;
  /** ndf設定の変更があると知らされて、まだ受け取っていない。会話を送らない設定でも受け取る。一時停止の間は偽にして渡す */
  settingChangesDue: boolean;
  /** まだ送っていない、ndf設定の変更の結果がある */
  settingResultsDue: boolean;
  /** 画面が ndf設定の見る場所を開いた。どこかは、ハートビートの応答で受ける */
  settingsAsked: boolean;
  /** リクエストの間隔（ミリ秒。サーバーの値。WebSocket が切れていれば 15 秒との小さい方にして渡す） */
  intervalMs: number;
  /** 前の回の始まりの時刻。まだ回を始めていなければ null */
  lastRoundAtMs: number | null;
};

export type SendDecision = { kind: SendKind; atMs: number };

/** 次に送るものと、送ってよい時刻。`wait` 以外は `atMs` が今の時刻（すぐに送る） */
export function nextSend(s: SendView, nowMs: number): SendDecision {
  const openAt = (kind: Exclude<SendKind, "wait">): number => s.backoffs.get(kind)?.untilMs ?? 0;
  const open = (kind: Exclude<SendKind, "wait">): boolean => nowMs >= openAt(kind);
  // 止めている種類を送ってよくなったら、選び直す
  const wait = (atMs: number): SendDecision => ({ kind: "wait", atMs: Math.min(atMs, ...[...s.backoffs.values()].map((b) => b.untilMs).filter((until) => until > nowMs)) });
  const go = (kind: Exclude<SendKind, "wait">): SendDecision => ({ kind, atMs: nowMs });

  if (s.lastRequestAtMs !== null && nowMs < s.lastRequestAtMs + REQUEST_SPACING_MS) return { kind: "wait", atMs: s.lastRequestAtMs + REQUEST_SPACING_MS };
  if (nowMs < s.blockedUntilMs) return { kind: "wait", atMs: s.blockedUntilMs };

  const heartbeatAfter = (ms: number): number => Math.max(s.lastHeartbeatAtMs === null ? nowMs : s.lastHeartbeatAtMs + ms, openAt("heartbeat"));
  const nextHeartbeatAt = heartbeatAfter(HEARTBEAT_INTERVAL_MS);
  const latestHeartbeatAt = heartbeatAfter(HEARTBEAT_MAX_DELAY_MS);

  if (nowMs < latestHeartbeatAt) {
    if (s.answerResultsDue && open("answer_results")) return go("answer_results");
    if (s.answersDue && open("answers")) return go("answers");
    if (s.sessionReportsDue && open("session_reports")) return go("session_reports");
    if (s.sessionSecretsDue && open("session_secrets")) return go("session_secrets");
    if (s.cloudTokensDue && open("cloud_tokens")) return go("cloud_tokens");
    if (s.sessionInstructionsDue && open("session_instructions")) return go("session_instructions");
    // 画面の人が待っているので、承認資料より先に送る
    if (s.authReportsDue && open("auth_reports")) return go("auth_reports");
    if (s.authLoginsDue && open("auth_logins")) return go("auth_logins");
    if (s.approvalDue && open("approval")) return go("approval");
    if (s.runtimeUpdateDue && open("runtime_update")) return go("runtime_update");
    // 画面の人が待っている
    if (s.settingResultsDue && open("setting_results")) return go("setting_results");
    if (s.settingChangesDue && open("setting_changes")) return go("setting_changes");
    if (s.settingsAsked && open("heartbeat")) return go("heartbeat");
    if (s.settingsDue && open("settings")) return go("settings");
  }
  if (s.paused) return nowMs >= nextHeartbeatAt ? go("heartbeat") : wait(nextHeartbeatAt);

  if (!s.wsConnected && s.wsRetryAtMs !== null && nowMs >= s.wsRetryAtMs) return go("connect");
  if (nowMs >= latestHeartbeatAt) return go("heartbeat");
  // 画面の人が待っているので、会話のチャンクより先に送る
  if (s.resultsDue && open("results")) return go("results");
  if (s.inputsDue && open("inputs")) return go("inputs");
  const storageBlocked = nowMs < s.chunksBlockedUntilMs;
  // 送ってよいバイト列があるか。チャンクを止めている間は、無いものとしてハートビートを先に送る
  const sendable = s.hasPending && !storageBlocked && open("chunk");
  if (nowMs >= nextHeartbeatAt && !sendable) return go("heartbeat");
  if (storageBlocked) return wait(Math.min(s.chunksBlockedUntilMs, nextHeartbeatAt));
  if (s.lastRequestKind === "chunk" && s.roundRemaining && open("chunk")) return go("chunk");
  if (s.wakePending && sendable) return go("chunk");
  if ((s.wakePending || s.unreported) && open("heartbeat")) return go("heartbeat");
  const nextRoundAt = Math.max(s.lastRoundAtMs === null ? nowMs : s.lastRoundAtMs + s.intervalMs, openAt("chunk"));
  if (nowMs >= nextRoundAt) return go("chunk");
  const reconnectAt = !s.wsConnected && s.wsRetryAtMs !== null ? s.wsRetryAtMs : Number.POSITIVE_INFINITY;
  // 送っていないバイト列がある間は、ハートビートを 70 秒まで後に回す（60 秒の時点では、次の回のほうが先に来る）
  return wait(Math.min(nextRoundAt, sendable ? latestHeartbeatAt : nextHeartbeatAt, reconnectAt));
}

export type BatchChunk = {
  /** 手元の会話（コンテナの ID・ラッパーの ID・エージェントの ID の組） */
  key: string;
  /** 最後に送った時刻（古い順に選ぶ） */
  lastSentAt: number;
  /** 前の要求で `deferred` になったチャンク（先に選ぶ） */
  deferred: boolean;
  /** 本文のバイト数（「欠落範囲」のマーカーは 0） */
  length: number;
};

export type BatchLimits = { maxChunks: number; maxBytes: number; maxStatuses: number };

/**
 * 送っていないバイト列のある手元の会話ごとに次のチャンクを 1 つずつ、`deferred` を先に、最後に送った時刻の古い順に、
 * `maxChunks` 個・本文の合計 `maxBytes` まで選ぶ。変わった status は `maxStatuses` 個まで選ぶ
 */
export function pickBatch<C extends BatchChunk, S>(pending: readonly C[], statuses: readonly S[], limits: BatchLimits): { chunks: C[]; statuses: S[] } {
  const seen = new Set<string>();
  const firstPerKey: C[] = [];
  for (const chunk of pending) {
    if (seen.has(chunk.key)) continue;
    seen.add(chunk.key);
    firstPerKey.push(chunk);
  }
  const ordered = firstPerKey
    .map((chunk, index) => ({ chunk, index }))
    .sort((a, b) => Number(b.chunk.deferred) - Number(a.chunk.deferred) || a.chunk.lastSentAt - b.chunk.lastSentAt || a.index - b.index)
    .map((entry) => entry.chunk);
  const chunks: C[] = [];
  let bytes = 0;
  for (const chunk of ordered) {
    if (chunks.length >= limits.maxChunks || bytes + chunk.length > limits.maxBytes) break;
    chunks.push(chunk);
    bytes += chunk.length;
  }
  return { chunks, statuses: statuses.slice(0, limits.maxStatuses) };
}
