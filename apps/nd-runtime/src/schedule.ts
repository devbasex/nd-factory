// 何を送るかの選び方。時計と状態だけを受ける関数にして、単体テストで規則を確認する（詳細設計の「分岐の条件と結果」）

/** 要求と要求の間の下限（ミリ秒）。`$connect` も同じ列に並べる。セッションのコンテナの指示の受け取りだけは空けない */
export const REQUEST_SPACING_MS = 2_000;
/** ハートビートの間隔（ミリ秒）。送っていないバイト列があっても、70 秒までは後に回す */
const HEARTBEAT_INTERVAL_MS = 60_000;
const HEARTBEAT_MAX_DELAY_MS = 70_000;
/** WebSocket が切れている間のリクエストの間隔の上限（ミリ秒） */
export const DISCONNECTED_INTERVAL_MS = 15_000;

type SendKind = "connect" | "heartbeat" | "chunk" | "inputs" | "results" | "approval" | "answers" | "answer_results" | "triages" | "secret_plans" | "setting_plans" | "session_messages" | "browser_connections" | "feature_usage" | "session_instructions" | "session_reports" | "session_secrets" | "cloud_tokens" | "mission_tokens" | "connector_proofs" | "session_handoff" | "session_handoffs" | "acceptance_tests" | "consultation_diffs" | "auth_logins" | "auth_reports" | "cloud_setups" | "cloud_setup_reports" | "secret_scans" | "secret_checks" | "secret_check_results" | "secret_scan_results" | "secret_transfers" | "secret_deliveries" | "runtime_update" | "settings" | "setting_changes" | "setting_results" | "run_talk" | "settings_backup" | "settings_backup_result" | "receiving_key" | "session_carry" | "detach_changes" | "wait";

/** 失敗が続いている種類の、次に送ってよい時刻と、今の間隔 */
export type SendBackoff = { untilMs: number; delayMs: number };

/** 送るものがある印（省ける欄）は領域（run/area.ts）が立てる。省いた印は偽と同じ */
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
  /** ハートビートに載せる手元の様子を、裏で読んでいる。読み終えるまでハートビートを選ばず、会話やほかの種類を先に送る */
  heartbeatReading: boolean;
  /** PC が休むか終わる前に届けるハートビートがある。会話の回を待たせて先に送る */
  heartbeatHurried: boolean;
  /** 会話の量の上限の延長の、まだ知らせていない待ちか結果があるか、答えを受け取りに行く。期限が 3 分なので、ほかのどの要求よりも先にハートビートで送る。会話を送らない設定でも送る */
  contextExtensionsDue?: boolean;
  /** フロントからの入力があると知らされて、まだ受け取っていない */
  inputsDue?: boolean;
  /** まだ返していない、入力の結果がある */
  resultsDue?: boolean;
  /** 承認への答えがあると知らされて、まだ受け取っていない。下の 2 つと合わせ、会話を送らない設定（`paused` が真）でも送る。一時停止の間は偽にして渡す */
  answersDue?: boolean;
  /** まだ送っていない、渡せなかった答えの結果がある */
  answerResultsDue?: boolean;
  /** まだ送っていない、オーガナイザーの返し（`nd-approvals answer|escalate|withdraw`）がある。コンテナの中のコマンドが結果を待っている */
  triagesDue?: boolean;
  /** まだ送っていない、セッションの中の `nd-secret-transfer scan|plan` の依頼がある。コンテナの中のコマンドが結果を待っている。一時停止の間は偽にして渡す */
  secretPlansDue?: boolean;
  /** まだ送っていない、セッションの中の `nd-settings` の依頼がある。`secretPlansDue` と同じ扱いにする */
  settingPlansDue?: boolean;
  /** まだ送っていない、セッションの中の `nd-session-message` の依頼がある。コンテナの中のコマンドが結果を待っている。一時停止の間は偽にして渡す */
  sessionMessagesDue?: boolean;
  /** まだ送っていない、セッションの中の `nd-browser connect` の頼みがある。`sessionMessagesDue` と同じ扱いにする */
  browserConnectionsDue?: boolean;
  /** まだ送っていない、セッションの中の `nd-feature-usage` の頼みがある。`sessionMessagesDue` と同じ扱いにする */
  featureUsageDue?: boolean;
  /** セッションのコンテナの指示か、エディターを開く指示があると知らされて、まだ受け取っていない。前の要求から 2 秒を空けず、次の 1 本で受け取る。会話を送らない設定でも送る。一時停止の間は偽にして渡す */
  sessionInstructionsDue?: boolean;
  /** まだ送っていない、セッションのコンテナの知らせがある */
  sessionReportsDue?: boolean;
  /** 始める途中のセッションが、シークレットの受け取りを待っている */
  sessionSecretsDue?: boolean;
  /** セッションに渡すクラウドの 1 時間の証明の、受け取りか入れ替えの時刻が来ている。シークレットと同じ扱いにする */
  cloudTokensDue?: boolean;
  /** 動いているミッションのセッションの証明の、受け取りか差し替えの時刻が来ている */
  missionTokensDue?: boolean;
  /** 始める途中か動いているセッションのコネクタの証明の、受け取りか差し替えの時刻が来ている */
  connectorProofsDue?: boolean;
  /** 始める途中のセッションが、引継ぎ文書の受け取りを待っている。シークレットと同じ扱いにする */
  sessionHandoffDue?: boolean;
  /** まだ送っていない、変わった引継ぎ文書の写しがある。会話と同じく、会話を送らない設定（`paused` が真）の間は偽にして渡す */
  sessionHandoffsDue?: boolean;
  /** サーバーが求めた受け入れテストの一覧の、まだ送っていない分がある。会話を送らない設定でも送る。一時停止の間は偽にして渡す */
  acceptanceTestsDue?: boolean;
  /** まだ送っていない、変わった相談の差分がある。一時停止の間は偽にして渡す */
  consultationDiffsDue?: boolean;
  /** NDF の認証のログインがあると知らされて、まだ受け取っていない。セッションのコンテナの指示と同じ扱いにする */
  authLoginsDue?: boolean;
  /** まだ送っていない、NDF の認証の知らせか状態がある */
  authReportsDue?: boolean;
  /** クラウドの自動設定の指示があると知らされて、まだ受け取っていない。NDF の認証のログインと同じ扱いにする */
  cloudSetupsDue?: boolean;
  /** まだ送っていない、クラウドの自動設定の知らせがある */
  cloudSetupReportsDue?: boolean;
  /** PC の認証情報を探す依頼があると知らされて、まだ受け取っていない。一時停止の間は偽にして渡す */
  secretScansDue?: boolean;
  /** まだ返していない、探した候補がある */
  secretScanResultsDue?: boolean;
  /** PC の認証情報の転送の確定があると知らされて、まだ受け取っていない。一時停止の間は偽にして渡す */
  secretTransfersDue?: boolean;
  /** まだ値を送っていない、受け取った確定がある */
  secretDeliveriesDue?: boolean;
  /** シークレットの接続の確認の依頼があると知らされて、まだ受け取っていない。一時停止の間は偽にして渡す */
  secretChecksDue?: boolean;
  /** まだ返していない、接続の確認の結果がある */
  secretCheckResultsDue?: boolean;
  /** サーバーが求めた承認資料がある */
  approvalDue?: boolean;
  /** nd ランタイムの新しい版があると知らされて、まだ受け取っていない。会話を送らない設定でも、一時停止の間も送る */
  runtimeUpdateDue?: boolean;
  /** まだ送っていない、ndf設定の読み取りがある。会話を送らない設定でも送る。一時停止の間は偽にして渡す */
  settingsDue?: boolean;
  /** ndf設定の変更があると知らされて、まだ受け取っていない。会話を送らない設定でも受け取る。一時停止の間は偽にして渡す */
  settingChangesDue?: boolean;
  /** まだ送っていない、ndf設定の変更の結果がある */
  settingResultsDue?: boolean;
  /** フロントが ndf設定の見る場所を開いた。どこかは、ハートビートの応答で受ける */
  settingsAsked?: boolean;
  /** 満杯で Docker が止まる前に動いていたセッションの再開を、まだ頼んでいない。ハートビートで頼む */
  resumesDue?: boolean;
  /** 持ち主が進捗のパネルで開いている実行の会話があり、その会話ログを読み直す時刻が来ている。会話と同じく、会話を送らない設定の間は送らない */
  runTalkDue?: boolean;
  /** 設定の控えを書くよう知らされて、まだ中身を受け取っていない。会話を送らない設定でも受け取る。一時停止の間は偽にして渡す */
  settingsBackupDue?: boolean;
  /** まだ送っていない、設定の控えを書いたか止めた結果がある */
  settingsBackupResultDue?: boolean;
  /** 受け取りキーの公開鍵を、起動してからまだ登録していない。会話を送らない設定でも送る。一時停止の間は偽にして渡す */
  receivingKeyDue?: boolean;
  /** 再開用のコピーを送るための、まだ送っていない要求がある。会話を送らない設定でも送る。一時停止の間は偽にして渡す */
  sessionCarryDue?: boolean;
  /** まだ送っていない、フロントからの切り離しの進みがあるか、残し終えて消し始める。一時停止の間も送る */
  detachChangesDue?: boolean;
  /** リクエストの間隔（ミリ秒。サーバーの値。WebSocket が切れていれば 15 秒との小さい方にして渡す） */
  intervalMs: number;
  /** 前の回の始まりの時刻。まだ回を始めていなければ null */
  lastRoundAtMs: number | null;
};

export type SendDecision = { kind: SendKind; atMs: number };

type DueFlag = { [K in keyof SendView]-?: SendView[K] extends boolean | undefined ? K : never }[keyof SendView];
/** 領域が立てる、送るものがある印 */
export type DueFlags = { [K in DueFlag as undefined extends SendView[K] ? K : never]?: boolean };
export type RequestKind = Exclude<SendKind, "wait">;
/** 送るものがある印と、送る種類を、先に送る順に並べたもの */
type SendOrder = readonly (readonly [DueFlag, RequestKind])[];

/** 会話より先に送るもの。会話を送らない設定（`paused` が真）でも送る */
const BEFORE_CONVERSATIONS: SendOrder = [
  // フロントの人が 3 分の期限の中で答える（docs/nd-factory/context-extension.md の「時間の割り当て」）
  ["contextExtensionsDue", "heartbeat"],
  // フロントの人が、エディターがつながるのを待っている。始める・止める指示も同じ要求で受ける。2 秒の間隔も空けない（nextSend）
  ["sessionInstructionsDue", "session_instructions"],
  ["answerResultsDue", "answer_results"],
  ["answersDue", "answers"],
  // コンテナの中のコマンドが、結果を 60 秒まで待っている
  ["triagesDue", "triages"],
  ["secretPlansDue", "secret_plans"],
  ["settingPlansDue", "setting_plans"],
  ["sessionMessagesDue", "session_messages"],
  ["browserConnectionsDue", "browser_connections"],
  ["featureUsageDue", "feature_usage"],
  ["sessionReportsDue", "session_reports"],
  ["sessionSecretsDue", "session_secrets"],
  ["cloudTokensDue", "cloud_tokens"],
  ["sessionHandoffDue", "session_handoff"],
  // 始める途中のセッションが、会話を起こすのを待っている
  ["connectorProofsDue", "connector_proofs"],
  // 始めた会話が、nd-factory の API を呼ぶのに使う
  ["missionTokensDue", "mission_tokens"],
  // フロントの人が待っているので、承認資料より先に送る
  ["authReportsDue", "auth_reports"],
  ["authLoginsDue", "auth_logins"],
  ["cloudSetupReportsDue", "cloud_setup_reports"],
  ["cloudSetupsDue", "cloud_setups"],
  // フロントを開いている人が、候補の一覧を待っている
  ["secretScanResultsDue", "secret_scan_results"],
  ["secretScansDue", "secret_scans"],
  // 確定から 10 分で値を受けなくなる。フロントの人が結果を待っている
  ["secretDeliveriesDue", "secret_deliveries"],
  ["secretTransfersDue", "secret_transfers"],
  // カードを開いている人が、結果を待っている。渡されてから 2 分で受けなくなる
  ["secretCheckResultsDue", "secret_check_results"],
  ["secretChecksDue", "secret_checks"],
  // フロントの人が、変更の一覧か切り離しの続きを待っている
  ["detachChangesDue", "detach_changes"],
  ["approvalDue", "approval"],
  ["runtimeUpdateDue", "runtime_update"],
  // フロントの人が待っている
  ["settingResultsDue", "setting_results"],
  ["settingChangesDue", "setting_changes"],
  ["settingsAsked", "heartbeat"],
  ["resumesDue", "heartbeat"],
  ["settingsDue", "settings"],
  // フロントの人が、書く前の差分を待っている
  ["consultationDiffsDue", "consultation_diffs"],
  // PC を休ませる・終了する操作が、最初の分を 60 秒まで待つ
  ["sessionCarryDue", "session_carry"],
  // 人は待っていない。前のセッションから続けるときに、最新の写しがあればよい
  ["sessionHandoffsDue", "session_handoffs"],
  ["acceptanceTestsDue", "acceptance_tests"],
  ["settingsBackupResultDue", "settings_backup_result"],
  ["settingsBackupDue", "settings_backup"],
  // 人は待っていない
  ["receivingKeyDue", "receiving_key"],
];

/** 会話を送る設定のときに、フロントの人が待っているので、会話のチャンクより先に送るもの */
const BEFORE_CHUNKS: SendOrder = [
  ["resultsDue", "results"],
  ["inputsDue", "inputs"],
  // フロントの人が、実行の会話の履歴を待っている
  ["runTalkDue", "run_talk"],
];

/** 印で選ぶ送る種類。どれにも、送る手順を持つ領域が要る */
export const DUE_KINDS: ReadonlySet<RequestKind> = new Set([...BEFORE_CONVERSATIONS, ...BEFORE_CHUNKS].map(([, kind]) => kind));

const openAt = (s: SendView, kind: RequestKind): number => (kind === "heartbeat" && s.heartbeatReading ? Number.POSITIVE_INFINITY : (s.backoffs.get(kind)?.untilMs ?? 0));
const isOpen = (s: SendView, kind: RequestKind, nowMs: number): boolean => nowMs >= openAt(s, kind);
const firstDue = (s: SendView, order: SendOrder, nowMs: number): RequestKind | undefined => order.find(([due, kind]) => s[due] && isOpen(s, kind, nowMs))?.[1];
/** 前の時刻から `ms` 後（前が無ければ今）。その種類を止めている間は、止め終わるまで延ばす */
const nextAt = (s: SendView, kind: RequestKind, lastMs: number | null, ms: number, nowMs: number): number => Math.max(lastMs === null ? nowMs : lastMs + ms, openAt(s, kind));
// 止めている種類を送ってよくなったら、選び直す
const waitUntil = (s: SendView, atMs: number, nowMs: number): SendDecision => ({ kind: "wait", atMs: Math.min(atMs, ...[...s.backoffs.values()].map((b) => b.untilMs).filter((until) => until > nowMs)) });

/** 次に送るものと、送ってよい時刻。`wait` 以外は `atMs` が今の時刻（すぐに送る） */
export function nextSend(s: SendView, nowMs: number): SendDecision {
  const first = firstDue(s, BEFORE_CONVERSATIONS, nowMs);
  if (first === "session_instructions" && nowMs >= s.blockedUntilMs) return { kind: first, atMs: nowMs };
  if (s.lastRequestAtMs !== null && nowMs < s.lastRequestAtMs + REQUEST_SPACING_MS) return { kind: "wait", atMs: s.lastRequestAtMs + REQUEST_SPACING_MS };
  if (nowMs < s.blockedUntilMs) return { kind: "wait", atMs: s.blockedUntilMs };

  const heartbeat: HeartbeatTimes = {
    nextAt: nextAt(s, "heartbeat", s.lastHeartbeatAtMs, HEARTBEAT_INTERVAL_MS, nowMs),
    latestAt: nextAt(s, "heartbeat", s.lastHeartbeatAtMs, HEARTBEAT_MAX_DELAY_MS, nowMs),
  };
  const urgent = nowMs < heartbeat.latestAt ? first : undefined;
  if (urgent !== undefined) return { kind: urgent, atMs: nowMs };
  if (s.paused) return nowMs >= heartbeat.nextAt ? { kind: "heartbeat", atMs: nowMs } : waitUntil(s, heartbeat.nextAt, nowMs);
  return nextForConversations(s, nowMs, heartbeat);
}

/** ハートビートの、ふつうに送る時刻と、チャンクの後に回してよい限り */
type HeartbeatTimes = { readonly nextAt: number; readonly latestAt: number };

/** 会話を送る設定のときに、つなぎ直し・ハートビート・フロントからの入力・会話のチャンクから選ぶ */
function nextForConversations(s: SendView, nowMs: number, heartbeat: HeartbeatTimes): SendDecision {
  const go = (kind: RequestKind): SendDecision => ({ kind, atMs: nowMs });
  const reconnectAt = !s.wsConnected && s.wsRetryAtMs !== null ? s.wsRetryAtMs : Number.POSITIVE_INFINITY;
  if (nowMs >= reconnectAt) return go("connect");
  if (nowMs >= heartbeat.latestAt) return go("heartbeat");
  const input = firstDue(s, BEFORE_CHUNKS, nowMs);
  if (input !== undefined) return go(input);
  const storageBlocked = nowMs < s.chunksBlockedUntilMs;
  // 送ってよいバイト列があるか。チャンクを止めている間は、無いものとしてハートビートを先に送る
  const sendable = s.hasPending && !storageBlocked && isOpen(s, "chunk", nowMs);
  if (nowMs >= heartbeat.nextAt && !sendable) return go("heartbeat");
  if (storageBlocked) return waitUntil(s, Math.min(s.chunksBlockedUntilMs, heartbeat.nextAt), nowMs);
  const nextRoundAt = nextAt(s, "chunk", s.lastRoundAtMs, s.intervalMs, nowMs);
  const isRoundDue = nowMs >= nextRoundAt;
  // 早めに送るハートビートの理由は続くことがある。ハートビートの後に会話の回が来るまでは、期限の来た回を先にする（#3520）
  if (isRoundDue && !s.heartbeatHurried && !hasRoundSinceHeartbeat(s)) return go("chunk");
  const early = beforeRound(s, nowMs, sendable);
  if (early !== null) return go(early);
  if (isRoundDue) return go("chunk");
  // 送っていないバイト列がある間は、ハートビートを 70 秒まで後に回す（60 秒の時点では、次の回のほうが先に来る）
  return waitUntil(s, Math.min(nextRoundAt, sendable ? heartbeat.latestAt : heartbeat.nextAt, reconnectAt), nowMs);
}

/** 前のハートビートの後に、会話の回を始めたか */
const hasRoundSinceHeartbeat = ({ lastRoundAtMs, lastHeartbeatAtMs }: SendView): boolean => lastHeartbeatAtMs === null || (lastRoundAtMs !== null && lastRoundAtMs >= lastHeartbeatAtMs);

/** 次の回の時刻を待たずに送るもの。前の回の続き・起こされた後・まだ知らせていないセッション。無ければ null */
function beforeRound(s: SendView, nowMs: number, sendable: boolean): "chunk" | "heartbeat" | null {
  if (s.lastRequestKind === "chunk" && s.roundRemaining && isOpen(s, "chunk", nowMs)) return "chunk";
  if (s.wakePending && sendable) return "chunk";
  return (s.wakePending || s.unreported) && isOpen(s, "heartbeat", nowMs) ? "heartbeat" : null;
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
