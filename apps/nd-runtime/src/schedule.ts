// 何を送るかの選び方。時計と状態だけを受ける関数にして、単体テストで規則を確認する（詳細設計の「分岐の条件と結果」）

/** 要求と要求の間の下限（ミリ秒）。`$connect` も同じ列に並べる */
export const REQUEST_SPACING_MS = 2_000;
/** ハートビートの間隔（ミリ秒）。送っていないバイト列があっても、70 秒までは後に回す */
const HEARTBEAT_INTERVAL_MS = 60_000;
const HEARTBEAT_MAX_DELAY_MS = 70_000;
/** WebSocket が切れている間のリクエストの間隔の上限（ミリ秒） */
export const DISCONNECTED_INTERVAL_MS = 15_000;

type SendKind = "connect" | "heartbeat" | "chunk" | "inputs" | "results" | "approval" | "answers" | "answer_results" | "session_instructions" | "session_reports" | "session_secrets" | "auth_logins" | "auth_reports" | "runtime_update" | "settings" | "setting_changes" | "setting_results" | "wait";

export type SendView = {
  /** 直前の要求（`$connect` を含む）を送った時刻 */
  lastRequestAtMs: number | null;
  lastRequestKind: Exclude<SendKind, "wait"> | null;
  /** 直前のハートビートを送った時刻。まだ送っていなければ null */
  lastHeartbeatAtMs: number | null;
  /** 429 `request_limit` の待ちの終わり。すべての要求を止める */
  blockedUntilMs: number;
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
  const wait = (atMs: number): SendDecision => ({ kind: "wait", atMs });
  const go = (kind: Exclude<SendKind, "wait">): SendDecision => ({ kind, atMs: nowMs });

  if (s.lastRequestAtMs !== null && nowMs < s.lastRequestAtMs + REQUEST_SPACING_MS) return wait(s.lastRequestAtMs + REQUEST_SPACING_MS);
  if (nowMs < s.blockedUntilMs) return wait(s.blockedUntilMs);

  const sinceHeartbeat = s.lastHeartbeatAtMs === null ? Number.POSITIVE_INFINITY : nowMs - s.lastHeartbeatAtMs;
  const nextHeartbeatAt = s.lastHeartbeatAtMs === null ? nowMs : s.lastHeartbeatAtMs + HEARTBEAT_INTERVAL_MS;

  if (sinceHeartbeat < HEARTBEAT_MAX_DELAY_MS) {
    if (s.answerResultsDue) return go("answer_results");
    if (s.answersDue) return go("answers");
    if (s.sessionReportsDue) return go("session_reports");
    if (s.sessionSecretsDue) return go("session_secrets");
    if (s.sessionInstructionsDue) return go("session_instructions");
    // 画面の人が待っているので、承認資料より先に送る
    if (s.authReportsDue) return go("auth_reports");
    if (s.authLoginsDue) return go("auth_logins");
    if (s.approvalDue) return go("approval");
    if (s.runtimeUpdateDue) return go("runtime_update");
    // 画面の人が待っている
    if (s.settingResultsDue) return go("setting_results");
    if (s.settingChangesDue) return go("setting_changes");
    if (s.settingsAsked) return go("heartbeat");
    if (s.settingsDue) return go("settings");
  }
  if (s.paused) return sinceHeartbeat >= HEARTBEAT_INTERVAL_MS ? go("heartbeat") : wait(nextHeartbeatAt);

  if (!s.wsConnected && s.wsRetryAtMs !== null && nowMs >= s.wsRetryAtMs) return go("connect");
  if (sinceHeartbeat >= HEARTBEAT_MAX_DELAY_MS) return go("heartbeat");
  // 画面の人が待っているので、会話のチャンクより先に送る
  if (s.resultsDue) return go("results");
  if (s.inputsDue) return go("inputs");
  const storageBlocked = nowMs < s.chunksBlockedUntilMs;
  if (sinceHeartbeat >= HEARTBEAT_INTERVAL_MS && (!s.hasPending || storageBlocked)) return go("heartbeat");
  if (storageBlocked) return wait(Math.min(s.chunksBlockedUntilMs, nextHeartbeatAt));
  if (s.lastRequestKind === "chunk" && s.roundRemaining) return go("chunk");
  if (s.wakePending) return s.hasPending ? go("chunk") : go("heartbeat");
  if (s.unreported) return go("heartbeat");
  const nextRoundAt = s.lastRoundAtMs === null ? nowMs : s.lastRoundAtMs + s.intervalMs;
  if (nowMs >= nextRoundAt) return go("chunk");
  const reconnectAt = !s.wsConnected && s.wsRetryAtMs !== null ? s.wsRetryAtMs : Number.POSITIVE_INFINITY;
  // 送っていないバイト列がある間は、ハートビートを 70 秒まで後に回す（60 秒の時点では、次の回のほうが先に来る）
  const heartbeatAt = s.hasPending && s.lastHeartbeatAtMs !== null ? s.lastHeartbeatAtMs + HEARTBEAT_MAX_DELAY_MS : nextHeartbeatAt;
  return wait(Math.min(nextRoundAt, heartbeatAt, reconnectAt));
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
