import type { HeartbeatPlace, HeartbeatRequest } from "@nd-factory/contracts/machine-endpoint";
import type { AuditPlacedPlugins } from "@nd-factory/contracts/rows/audit";
import { machineKey, PLACES_MAX, type PlaceEntry } from "@nd-factory/contracts/rows/local";
import type { MachineMarkRow } from "@nd-factory/contracts/rows/local/change-marks";
import { machineTerminals } from "@nd-factory/contracts/rows/local/session-terminals";
import { settledDisconnections } from "@nd-factory/contracts/triage-window";
import { beatEndWrite, transactionsOf, withMarks } from "@nd-factory/core/change-marks";
import { cond, type TransactItem, writeAtomically, writeOne } from "@nd-factory/core/conditional-write";
import type { Logger } from "@nd-factory/core/log";
import { newTokenSecret } from "@nd-factory/core/ids";
import type { LocalMachineRoutes } from "../local/index.ts";
import type { AskAudit } from "../local/queue-asks.ts";
import type { ReportedSession } from "../local/rows.ts";
import { languageOf } from "../notices/deliver.ts";
import { guideModeOfUser } from "../users/profile.ts";
import type { ApprovalMachineRoutes, ApprovalsHeartbeat } from "../decisions/session.ts";
import type { MachineAuthChecked, MachineAuthOk, MachineEndpointDeps } from "./machine-auth.ts";
import type { RatePatch } from "./limits.ts";
import { commitMachineRequest, sha256Hex } from "./rows.ts";
import { containersOnce } from "./containers-once.ts";
import { supportsFeature } from "./features.ts";
import { type FrontChecked, frontCheck, NOT_CHECKED } from "./front-check.ts";
import type { RuntimeFacts } from "./features.ts";
import { detachWantedFor, dropDetachChanges, isDetachOver } from "./detach-rows.ts";
import { hasRested, stopColumns, stopOrderFor } from "./machine-stops.ts";
import { acknowledgedLevelOf, storageHeartbeat } from "./storage-alerts.ts";
import { connectedNotice } from "./registrations.ts";
import { type CheckedBeat, commitShort, type HeartbeatPath, isSettled } from "./short-heartbeats.ts";
import { finishedUpdate, runtimeUpdateWanted } from "./runtime-updates.ts";

// ハートビート（エンドポイント machine の machine.heartbeats.create）。照合の書き込みに、状態・版・最後のハートビートの時刻・キーの保存先・収集コンテナの状態・
// 一時停止・置き場の一覧・token の差し替えを重ね、手元の会話の行とセッションの状態の行の書き込みを同じトランザクションで書く

// マシンへの書き込み（machine-form.ts）が 1 つのトランザクションに入れる件の、最も多い数。マシンの行を分けた形へ移す回の 6 件と、PC の変化の印の行
const MACHINE_ITEMS = 7;

// removed の置き場を残す長さ（一覧の長さの上限は行の形の PLACES_MAX）
const REMOVED_KEEP_MS = 30 * 86_400_000;

// 報告された置き場を前の値に重ねる。報告に有れば状態・名前・最後に見た時刻を書き、報告に無い前の置き場は removed にする（removed_at を残す）。
// partial（報告が全部ではない）なら、報告に無い前の置き場は、消えたか分からないので前の状態のまま残す。
// removed から 30 日を過ぎた置き場と、33 個目からの古い removed を落とす。reported が無い（一時停止の間・収集コンテナを使えなかった回）ときは前の値をそのまま返す。ホストは持たない
export function mergePlaces(prev: readonly PlaceEntry[], reported: readonly HeartbeatPlace[] | undefined, nowMs: number, partial = false): readonly PlaceEntry[] {
  if (reported === undefined) return prev;
  const nowIso = new Date(nowMs).toISOString();
  const reportedIds = new Set(reported.map((place) => place.container_id));
  const fromReport = reported.map((place): PlaceEntry => {
    const before = prev.find((entry) => entry.container_id === place.container_id);
    const base = { container_id: place.container_id, container_name: place.container_name, state: place.state, last_seen_at: place.last_seen_at };
    return place.state === "removed" ? { ...base, removed_at: before?.removed_at ?? nowIso } : base;
  });
  const unlisted = prev.filter((entry) => !reportedIds.has(entry.container_id));
  const vanished = partial ? unlisted : unlisted.map((entry): PlaceEntry => ({ ...entry, state: "removed", removed_at: entry.removed_at ?? nowIso }));
  const kept = [...fromReport, ...vanished].filter((entry) => entry.removed_at === undefined || nowMs - Date.parse(entry.removed_at) <= REMOVED_KEEP_MS);
  // 上限を超えるときは、removed の古いものから落とす
  const overflow = kept.length - PLACES_MAX;
  if (overflow <= 0) return kept;
  const dropped = new Set(
    kept
      .filter((entry) => entry.removed_at !== undefined)
      .sort((a, b) => Date.parse(a.removed_at ?? "") - Date.parse(b.removed_at ?? ""))
      .slice(0, overflow)
      .map((entry) => entry.container_id),
  );
  return kept.filter((entry) => !dropped.has(entry.container_id)).slice(0, PLACES_MAX);
}

export type HeartbeatResult =
  | { readonly kind: "ok"; readonly body: Record<string, unknown> }
  // 書いた後のマシンの行が、行の形に合わない
  | { readonly kind: "invalid" }
  // 書き込みの条件に外れた。呼び手が行を読み直して 401 か 409 にする
  | { readonly kind: "conflict" };

export type HeartbeatContext = {
  readonly runtime: RuntimeFacts;
  // 要求の数の窓の列
  readonly rate: RatePatch;
  // 要求 1 回の操作の記録の行を作る（同じトランザクションで書く）。セッションに置いたプラグインの報告があれば、その行に残す
  readonly ownAudit: (more: { readonly placedPlugins?: AuditPlacedPlugins }) => readonly TransactItem[];
  // 会話へ仕組みが組んだ文を送ったとき（キューの失敗・案内した PC がつながった知らせ）の、操作の記録の行を作る（#1084）
  readonly askAudit: AskAudit;
  readonly log: Logger;
};

// 記録を確定した後の読み書き。投げても応答は返すので、例外の名前だけをエラーのログに残して fallback を返す
async function afterCommit<T>(log: Logger, machineId: string, message: string, fallback: T, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    log.error(message, { machine_id: machineId, error: error instanceof Error ? error.name : "unknown" });
    return fallback;
  }
}

// 応答に、真のときだけ載せる印
const flagged = (key: string, on: boolean): Record<string, true> => (on ? { [key]: true } : {});
// 応答に、null でないときだけ載せる値
const given = (key: string, value: unknown): Record<string, unknown> => (value === null ? {} : { [key]: value });
// 応答に、空でないときだけ載せる一覧
const listed = (key: string, items: readonly unknown[]): Record<string, unknown> => (items.length === 0 ? {} : { [key]: items });

type Settle = <T>(message: string, fallback: T, work: () => Promise<T>) => Promise<T>;

// 1 回のハートビートの間、どの段も読むもの
type Beat = {
  readonly auth: MachineAuthOk;
  readonly request: HeartbeatRequest;
  readonly deps: MachineEndpointDeps;
  readonly local: LocalMachineRoutes;
  readonly context: HeartbeatContext;
  readonly nowMs: number;
  readonly settle: Settle;
};

// dev コンテナの要求のうち、報告に今もあるコンテナへのもの。dev コンテナの報告が無ければ全部を残す
function keptDevRequests(row: MachineAuthOk["row"], request: HeartbeatRequest): NonNullable<MachineAuthOk["row"]["dev_container_requests"]> {
  return row.dev_container_requests?.filter((r) => request.dev_containers?.some((c) => c.docker_container_id === r.docker_container_id) ?? true) ?? [];
}

/** 最後のハートビートから接続が切れていたら、その間をマシンの行に残す列（#3606）。残すものも前の値も無ければ空 */
export function disconnectedSet(row: Pick<MachineAuthOk["row"], "last_heartbeat_at" | "disconnections">, nowMs: number): Pick<MachineAuthOk["row"], "disconnections"> {
  const disconnections = settledDisconnections(row, nowMs);
  return disconnections.length === 0 && row.disconnections === undefined ? {} : { disconnections };
}

// マシンの行に書く列（照合の書き込みに重ねる）
function machineSet({ auth, request, context, nowMs }: Beat, devRequests: ReturnType<typeof keptDevRequests>): Record<string, unknown> {
  const set: Record<string, unknown> = {
    ...context.rate,
    state: "online",
    last_heartbeat_at: new Date(nowMs).toISOString(),
    key_storage: request.key_storage,
    collector_state: request.collector,
    paused: request.paused,
    // 載せない前の版に戻ったら、許していないものに戻す
    dev_container_input: request.dev_container_input ?? false,
    ...context.runtime,
    clock_skew_seconds: Math.round(auth.accept.iat - nowMs / 1000),
    ...(request.reports?.includes("response_unverified") === true ? { response_unverified_at: new Date(nowMs).toISOString() } : {}),
    // PC 本体のストレージは一時停止の間も受ける。載せない前の版の nd ランタイムからは、前の値を保つ
    ...(request.storage === undefined ? {} : { storage: request.storage }),
    storage_unmeasured: request.storage_unmeasured ?? false,
    node_switch_problem: request.node_switch_problem ?? null,
    own_service: request.own_service ?? null,
    unplaced_plugins: request.unplaced_plugins ?? null,
    // 切っていなければ、前の値があるときだけ消す
    ...(request.unplaced_plugins_remaining === undefined && (auth.row.unplaced_plugins_remaining ?? null) === null ? {} : { unplaced_plugins_remaining: request.unplaced_plugins_remaining ?? null }),
    terminals: request.terminals === undefined ? null : machineTerminals.strip().parse(request.terminals),
  };
  Object.assign(set, disconnectedSet(auth.row, nowMs));
  const finished = finishedUpdate(auth.row, context.runtime.runtime_version, new Date(nowMs).toISOString());
  if (finished !== null) set["runtime_update"] = finished;
  if (devRequests.length < (auth.row.dev_container_requests?.length ?? 0)) set["dev_container_requests"] = devRequests;
  return set;
}

// 前からある会話の行を一覧の索引に載せ、済んだらマシンの行に印を付ける。印の付いた後は何も読まない
async function listSessions({ auth, request, deps, local, settle }: Beat): Promise<void> {
  if (request.paused || auth.row.sessions_listed === true) return;
  await settle("会話の行を一覧の索引に載せられない", undefined, async () => {
    if (!(await local.listSessionRows(deps.db, auth.machineId))) return;
    await writeOne(deps.db, { table: "local", op: "update", key: machineKey(auth.row), update: [{ kind: "set", path: "sessions_listed", value: true }], condition: cond.exists("pk"), onConflict: "fail" });
  });
}

// 会話に、外の欄で届いた、開いている質問の残りの数を合わせる。届いていない会話はそのまま
function withQuestionsRemaining({ sessions, open_questions_remaining: listed = [] }: HeartbeatRequest): readonly ReportedSession[] {
  const keyOf = ({ container_id, session_id }: Pick<ReportedSession, "container_id" | "session_id">): string => `${container_id}\u0000${session_id}`;
  const remaining = new Map(listed.map((one) => [keyOf(one), one.remaining]));
  return sessions.map((session) => {
    const questions = remaining.get(keyOf(session));
    return questions === undefined ? session : { ...session, open_questions_remaining: questions };
  });
}

// 一時停止でない回の、置き場・収集コンテナの列と、手元の会話の行とセッションの状態の行の書き込み。set に列を重ね、書き込みを返す
async function activeWrites({ auth, request, deps, local, nowMs }: Beat, set: Record<string, unknown>): Promise<TransactItem[]> {
  const { row } = auth;
  if (request.places !== undefined) {
    const partial = request.places_partial === true;
    set["places"] = mergePlaces(row.places ?? [], request.places, nowMs, partial);
    if (partial !== (row.places_partial ?? false)) set["places_partial"] = partial;
  }
  if (request.containers !== undefined) set["containers"] = request.containers.state;
  if (request.containers?.free_memory_bytes !== undefined) set["free_memory_bytes"] = request.containers.free_memory_bytes;
  // 一覧を読めなかった回は、前の数を残す。載せない報告は、切っていないこと
  if (request.containers?.sessions !== undefined) {
    const remaining = request.session_containers_remaining ?? 0;
    if (remaining !== (row.session_containers_remaining ?? 0)) set["session_containers_remaining"] = remaining;
  }
  const retention = await local.retentionOf(deps.db, auth.machineId);
  const sessions = await local.buildSessionWrites(deps.db, auth.machineId, { ...request, sessions: withQuestionsRemaining(request) }, nowMs, retention);
  const statuses = await local.machineStatusWrites(deps.db, auth.machineId, request.statuses ?? [], nowMs, retention);
  return [...sessions, ...statuses];
}

// 一時停止でない回だけ読み、応答に載せる欄（共有文書の置き場・短いセッション ID の一覧・読んでよいセッションの一覧・プロジェクトの設定の写し・渡すプラグインの一覧・チームのメンバーの一覧・後から渡すシークレット）
async function activeReads({ auth, request, deps, local, context, settle }: Beat): Promise<Record<string, unknown>> {
  // 読めなければ載せない。nd ランタイムは、前に受けた置き場を使い続ける
  let documentPlaces: Awaited<ReturnType<typeof local.sessionDocumentPlaces>> | null = null;
  let devDocumentPlaces: Awaited<ReturnType<typeof local.devContainerDocumentPlaces>> = null;
  if (deps.webOrigin !== null) {
    const webOrigin = deps.webOrigin;
    await settle("共有文書の置き場を読めない", undefined, async () => {
      documentPlaces = await local.sessionDocumentPlaces(deps.db, auth, webOrigin);
      devDocumentPlaces = await local.devContainerDocumentPlaces(deps.db, auth.row, webOrigin);
    });
  }
  // 読めなければ載せない。nd ランタイムは、前に置いた一覧と写しを残す
  const sessionNumbers = await settle("短いセッション ID の一覧を読めない", null, () => local.sessionNumberLists(deps.db, auth));
  const readable = supportsFeature(context.runtime, "stopped_session_reading") ? await settle("読んでよいセッションの一覧を読めない", null, () => local.readableSessions(deps.db, auth)) : null;
  const sessionProjects = await settle("プロジェクトの設定の写しを読めない", null, () => local.sessionProjects(deps.db, auth));
  // 読めなければ載せない。nd ランタイムは、前に置いたものを残す
  const hasPlugins = (await deps.featureFlags?.isOn("plugins", auth.userId)) === true;
  const sessionPlugins = hasPlugins ? await settle("セッションに渡すプラグインの一覧を読めない", null, () => local.sessionPlugins(deps.db, auth)) : null;
  // 求めない前の版の nd ランタイムには、読まず載せない。版は、要求の照合を通った後に読んだマシンの行のものを使う（読んだ後に変われば、次のハートビートで版が違う）
  const membersAsk = request.session_members;
  const members = membersAsk === undefined ? [] : await settle("チームのメンバーの一覧を読めない", [], () => local.sessionMembers(deps.db, auth.row, membersAsk));
  // 読めなければ載せない。次のハートビートで届ける
  const secretsWanted = await settle("後から渡すシークレットを読めない", [], () => local.sessionSecretsWanted(deps.db, auth, deps.clock.epochMs()));
  return {
    ...given("shared_document_places", documentPlaces),
    ...given("dev_container_document_places", devDocumentPlaces),
    ...given("session_numbers", sessionNumbers),
    ...given("readable_sessions", readable),
    ...given("session_projects", sessionProjects),
    ...given("session_plugins", sessionPlugins),
    ...listed("session_members", members),
    ...listed("session_secrets_wanted", secretsWanted),
  };
}

// 照合の書き込みに重ねる列（set・remove）と、同じトランザクションで書く行（also）。応答と後の段が使う、書く前に決めたことも返す
async function plannedWrites(beat: Beat, approvals: ApprovalMachineRoutes, first: boolean) {
  const { auth, request, deps, local, context, nowMs, settle } = beat;
  const { row } = auth;
  const devRequests = keptDevRequests(row, request);
  const set = machineSet(beat, devRequests);
  const stopped = stopColumns(row, request, new Date(nowMs).toISOString(), supportsFeature(context.runtime, "machine_quit"));
  Object.assign(set, stopped.set);
  const isUndone = row.detach !== undefined && isDetachOver(row, request.stop, supportsFeature(context.runtime, "machine_detach"));
  const conversations = request.paused ? [] : await activeWrites(beat, set);
  const also: TransactItem[] = [];
  if (request.dev_containers !== undefined) also.push(local.buildDevContainersWrite(auth.machineId, { items: request.dev_containers, remaining: request.dev_containers_remaining }, nowMs));
  if (isUndone) also.push(dropDetachChanges(auth.machineId));
  const storage = storageHeartbeat(row, request, nowMs);
  Object.assign(set, storage.set);
  // 形に合わない質問の一覧と、オーガナイザーの会話への知らせ（#3490）。一緒に書くので、知らせは 1 回だけ残る。読めなければ前の一覧を残し、次のハートビートで書く
  const malformed = await settle("形に合わない質問を知らせられない", { set: {}, writes: [] }, () => approvals.malformedAsks(deps.db, row, request, { clock: deps.clock, audit: context.askAudit }));
  Object.assign(set, malformed.set);
  also.push(...malformed.writes);
  // 会話の案内で登録した PC が最初につながった。登録待ちを終える書き込みと一緒に書くので、知らせは 1 回だけ残る
  const connected = first ? await connectedNotice(deps.db, row, { clock: deps.clock, webOrigin: deps.webOrigin, audit: context.askAudit }) : null;
  also.push(...storage.writes, ...(connected?.writes ?? []), ...context.ownAudit(request.placed_plugins === undefined ? {} : { placedPlugins: request.placed_plugins }));
  return { set, remove: [...stopped.remove, ...(isUndone ? ["detach"] : [])], conversations, also, devRequests, isUndone, storageSet: storage.set, notified: connected?.notified ?? null };
}

// セッションのコンテナ・手元の Chrome・再開を、報告に合わせる。nd ランタイムに指示を読ませるかと、受けた再開・休ませた PC の世代を返す
async function settleSessions({ auth, request, deps, local, context, nowMs, settle }: Beat) {
  const { row } = auth;
  const hasContainerInstructions = await settle("セッションのコンテナの状態を書けない", false, async () => {
    // 人の文か回答が再開を求めたセッション（#3599・#3834）。送信の一時停止の間は始めない
    // ストレージが空くのを待つセッション（#4254）は、コンテナを起こせて、停止の段階でもない回に続ける
    const ctx = { db: deps.db, clock: deps.clock };
    const isFreed = request.containers?.state === "ready" && request.containers.sessions !== undefined && request.storage?.stage !== "stop";
    const resumeWanted = request.paused
      ? undefined
      : async () => {
          const isWanted = await local.wantedResumes(ctx, auth, request.containers?.sessions !== undefined, context.askAudit);
          return (isFreed && (await local.freedResumes(ctx, auth))) || isWanted;
        };
    const has = await local.containersHeartbeat(deps.db, auth, request.containers?.sessions, nowMs, resumeWanted);
    // 席を外れた人のターミナルを閉じた後に、終わったものを片付け、渡していないターミナルの指示があるかを見る
    const hasTerminals = request.terminals !== undefined && (await local.settleTerminals(deps.db, auth.machineId, request.terminals.ids));
    if (has || hasTerminals) return true;
    // まだ nd ランタイムのチケットを渡していないエディターがあれば、指示を読ませる
    return supportsFeature(auth.row, "editor") && (await local.hasPendingEditors(deps.db, auth.machineId, nowMs));
  });
  const hasBrowsers = await settle("手元の Chrome への接続を片付けられない", false, () => local.settleBrowserConnections(deps.db, auth.machineId, nowMs));
  // まだチケットを渡していない「ステータス」パネルの中継。受けられない版では、行を読まない
  const hasStatusLinks = supportsFeature(auth.row, "machine_status") && (await settle("「ステータス」パネルの中継を読めない", false, () => local.hasPendingMachineStatuses(deps.db, auth.machineId, nowMs)));
  // 一時停止の間は載らない（要求の形が断る）。止まったことを行に合わせた後に頼む
  const resumes = await settle("セッションの再開を指示できない", { settled: [], started: false }, () => local.sessionsResume({ db: deps.db, clock: deps.clock }, auth, request.resume_sessions ?? []));
  // 休ませた PC を戻したら、止めた印のセッションだけを再開する（pc-stop.md の「戻す」）。コンテナを起こせる（予備タンクを確かめてある）回に限り、止まったことを行に当ててから照らす。
  // 書けなければ受けたと返さず、nd ランタイムは印を残して次の回に送り直す
  const stop = request.stop;
  const resumed = stop?.phase === "starting" && request.containers?.state === "ready" && request.containers.sessions !== undefined ? await settle("休ませた PC のセッションを再開できない", null, () => local.restedResumes(deps.db, row, { ...stop, broken_remaining: request.broken_repositories_remaining }, nowMs)) : null;
  return {
    hasSessionInstructions: hasContainerInstructions || hasBrowsers || hasStatusLinks || resumes.started || resumed === true,
    resumesSettled: resumes.settled,
    stopSeen: stop === undefined || resumed === null ? null : stop.generation,
  };
}

// セッションのキューと、前に渡した頼みの結果を書く
async function settleQueues({ auth, request, deps, local, context, nowMs, settle }: Beat): Promise<void> {
  // 一時停止の間は載らない（要求の形が断る）
  await settle("セッションのキューを書けない", undefined, () => local.queuesHeartbeat(deps.db, auth.machineId, request.queues ?? [], nowMs, { clock: deps.clock, audit: context.askAudit, disconnections: settledDisconnections(auth.row, nowMs) }));
  // 会話へ知らせた断り（#3830）。一時停止の間も受ける
  await settle("会話へ知らせた断りを書けない", undefined, () => local.refusalsHeartbeat(deps.db, auth.machineId, request.session_refusals ?? [], nowMs));
  // 会話と、動いたことを行に書いた後に送る。has_inputs を読む前なので、同じ応答で nd ランタイムへ知らせる
  if (!request.paused) await settle("セッションの最初の文を送れない", undefined, () => local.firstMessagesHeartbeat(deps.db, auth, { clock: deps.clock, audit: context.askAudit }));
  // 別のセッションへの文のうち、渡す期限を過ぎたものを、送り元の会話へ知らせる。同じく has_inputs を読む前に行う
  if (!request.paused)
    await settle("渡す期限を過ぎた文を知らせられない", undefined, () => local.expireSessionMessages(deps.db, auth.userId, auth.row.last_heartbeat_at, deps.clock, context.askAudit, (machineId) => local.wakeForInput(deps.db, auth.userId, machineId)));
  // 並び順の結果は一時停止の間も受ける（打った後に一時停止しても、結果を捨てない）
  await settle("順番待ちの並び順の結果を書けない", undefined, () => local.queueOrderResults(deps.db, auth.machineId, request.queue_order_results ?? [], nowMs));
  const measured = request.machine_status_result;
  if (measured !== undefined) await settle("所有PC を測った結果を書けない", undefined, () => local.machineStatusResult(deps.db, auth.machineId, measured, nowMs));
  await settle("既定のブランチの承認の範囲を書けない", undefined, () => local.defaultBranchReadsCreate(deps.db, auth.machineId, request.default_branch_reads ?? [], nowMs));
  await settle("計画に無い自分の Issue の結果を書けない", undefined, () => local.ownIssuesResults(deps.db, auth.machineId, request.own_issues_results ?? [], nowMs));
  await settle("計画に入れる頼みの結果を書けない", undefined, () => local.queueAddResults(deps.db, auth.machineId, request.queue_add_results ?? [], nowMs));
}

// フィーチャートグルが On で、nd ランタイムも扱える機能の、報告の書き込み。頼みを読む機能を返す
async function settleToggled({ auth, request, deps, local, context, nowMs, settle }: Beat) {
  // nd ランタイムが使える機能として知らせ、同じ名前のフィーチャートグルが持ち主に On か
  const isServed = async (name: "context_extension" | "local_environment"): Promise<boolean> => supportsFeature(context.runtime, name) && (await deps.featureFlags?.isOn(name, auth.userId)) === true;
  // 会話の量の上限の延長（#2333）。前の版の nd ランタイムとトグルが Off の間は、受けず、渡さない。結果は一時停止の間も受ける
  const isExtendable = await isServed("context_extension");
  if (isExtendable) await settle("延長の待ちを書けない", undefined, () => local.contextExtensionsHeartbeat(deps.db, auth.machineId, request.context_extensions ?? [], request.context_extension_results ?? [], nowMs));
  // ローカル検証環境（#2947）。扱えない版とトグルが Off の間は、受けず、渡さない。状態と結果は一時停止の間も受ける
  const hasLocalEnvs = await isServed("local_environment");
  if (hasLocalEnvs) await settle("ローカル検証環境の状態を書けない", undefined, () => local.localEnvsHeartbeat(deps.db, auth.row, request.local_envs ?? [], request.local_env_results ?? [], nowMs));
  // 一時停止の間も捨てる。捨てないと、戻して再開した後に渡る
  if (hasLocalEnvs && hasRested(auth.row, request.stop)) await settle("休ませる前の動かす頼みを捨てられない", undefined, () => local.localEnvStartsDropped(deps.db, auth.machineId, nowMs));
  return { isExtendable, hasLocalEnvs };
}

// セッションと検証環境と設定の控えへの頼みを読む
async function sessionAsks({ auth, request, deps, local, context, nowMs, settle }: Beat, { isExtendable, hasLocalEnvs }: Awaited<ReturnType<typeof settleToggled>>) {
  const { row } = auth;
  // 読めなければ載せず、次のハートビートで渡す
  const extensionAnswers = isExtendable && !request.paused ? await settle("延長の答えを読めない", [], () => local.contextExtensionAnswers(deps.db, auth.machineId, nowMs)) : [];
  const canServe = async (): Promise<boolean> => supportsFeature(context.runtime, "local_environment_serve") && (await deps.featureFlags?.isOn("local_environment.serve", auth.userId)) === true;
  const localEnvsWanted = hasLocalEnvs && !request.paused ? await settle("ローカル検証環境への頼みを読めない", [], () => local.localEnvsWanted(deps.db, row, canServe)) : [];
  // 設定の控えを書かせるか（#2119）。一時停止の間は読まない。読めなければ載せず、次のハートビートで知らせる
  const hasSettingsBackup = !request.paused && (await settle("設定の控えの状態を読めない", false, () => local.settingsBackupWanted(deps.db, row, nowMs)));
  // この PC で今打てる接続の確認があるか（#2186）。前の版と一時停止の間は読まず、読めなければ載せない
  const hasSecretChecks = !request.paused && supportsFeature(context.runtime, "secret_check") && (await settle("接続の確認の依頼を読めない", false, () => local.hasSecretChecks(deps.db, row, nowMs)));
  return { extensionAnswers, localEnvsWanted, hasSettingsBackup, hasSecretChecks };
}

// 計画とリポジトリへの頼みを読む
async function planAsks({ auth, request, deps, local, context, nowMs, settle }: Beat) {
  // 一時停止の間は渡さない。読めなければ載せず、次のハートビートで渡す
  const ordersWanted = request.paused ? [] : await settle("順番待ちの並び順の指示を読めない", [], () => local.queueOrdersWanted(deps.db, auth.machineId));
  // 計画に無い自分の Issue / チケット（#2275）。扱えない前の版には渡さない
  const ownAsks = request.paused || !supportsFeature(context.runtime, "own_issues") ? { reads: [], adds: [] } : await settle("計画に無い自分の Issue の頼みを読めない", { reads: [], adds: [] }, () => local.ownIssuesAsks(deps.db, auth.machineId, nowMs));
  // 最初の 1 件の案内を開いた会話がある間だけ、既定のブランチの承認の範囲を読ませる（#4014）。扱えない前の版には渡さない
  const defaultBranches = request.paused || !supportsFeature(context.runtime, "default_branch_read") ? [] : await settle("既定のブランチを読む頼みを読めない", [], () => local.defaultBranchesWanted(deps.db, auth.row, nowMs));
  return { ordersWanted, ownAsks, defaultBranches };
}

// API と MCP とフロントから頼まれた、この PC を測ることと設定することを読む
async function machineAsks({ auth, request, deps, local, context, nowMs, settle }: Beat) {
  // API と MCP から頼まれた測定（#3839）。頼んだ後にフィーチャートグルが Off になったら渡さない
  const statusReads = request.paused || !supportsFeature(context.runtime, "machine_status_read") ? [] : await settle("所有PC を測る頼みを読めない", [], () => local.machineStatusWanted(deps.db, auth.machineId, nowMs));
  const statusWanted = statusReads.length > 0 && (await deps.featureFlags?.isOn("status_panel", auth.userId)) === true ? statusReads : [];
  // クラウドの自動設定の指示（#4220）。始めた後にフィーチャートグルが Off になったら知らせない
  const hasCloudSetups = supportsFeature(context.runtime, "cloud_setup") && (await local.hasCloudSetups(deps.db, auth.row, nowMs)) && (await deps.featureFlags?.isOn("cloud_setup", auth.userId)) === true;
  return { statusWanted, hasCloudSetups };
}

// 受け取るものがあるかと、フロントが今開いているものを読む
async function markReads({ auth, request, deps, local, nowMs }: Beat, hasNoInputs: boolean) {
  // どれかを読めなければ、応答を返さない
  const [hasInputs, hasAuthLogins, settingsViewed, queueViewed, talkViewed, hasNdfChanges, hasSecretScans, hasSecretTransfers, hasGithubRequests] = await Promise.all([
    hasNoInputs ? false : local.hasInputs(deps.db, auth.machineId, nowMs),
    local.hasAuthLogins(deps.db, auth.machineId, nowMs),
    local.ndfSettingsViewed(deps.db, auth.machineId, nowMs),
    local.queueRunViewed(deps.db, auth.machineId, nowMs),
    // 一時停止の間は会話ログを送らないので、開いた会話を知らせない
    request.paused ? null : local.runTalkViewed(deps.db, auth.machineId, nowMs),
    local.hasNdfSettingChanges(deps.db, auth.row, nowMs),
    local.hasSecretScans(deps.db, auth.machineId, nowMs),
    local.hasSecretTransfers(deps.db, auth.machineId, nowMs),
    local.hasGithubRequests(deps.db, auth.row, nowMs),
  ]);
  return { hasInputs, hasAuthLogins, settingsViewed, queueViewed, talkViewed, hasNdfChanges, hasSecretScans, hasSecretTransfers, hasGithubRequests };
}

// PC への頼みの行を読む。どの行の書き込みも印の番号 asks を進めるので、進んでいなければ呼び手が読まない
async function askReads(beat: Beat, toggled: Awaited<ReturnType<typeof settleToggled>>, hasNoInputs: boolean) {
  // 上から順に読み、後の組は前の組を読み終えてから始める
  return { ...(await sessionAsks(beat, toggled)), ...(await planAsks(beat)), ...(await machineAsks(beat)), ...(await markReads(beat, hasNoInputs)) };
}

// 渡す頼みが無い回の askReads の値
const NO_ASKS: Awaited<ReturnType<typeof askReads>> = {
  extensionAnswers: [],
  localEnvsWanted: [],
  hasSettingsBackup: false,
  hasSecretChecks: false,
  ordersWanted: [],
  ownAsks: { reads: [], adds: [] },
  defaultBranches: [],
  statusWanted: [],
  hasCloudSetups: false,
  hasInputs: false,
  hasAuthLogins: false,
  settingsViewed: null,
  queueViewed: null,
  talkViewed: null,
  hasNdfChanges: false,
  hasSecretScans: false,
  hasSecretTransfers: false,
  hasGithubRequests: false,
};

// 報告かマシンの行から決まる、渡す指示と値。読めなければ、その欄だけを載せない
async function wantedReads({ auth, request, deps, local, nowMs, settle }: Beat, isUndone: boolean) {
  const { row } = auth;
  // 持ち主のユーザーのスコープに書く NDF のフラグ（#1701）。一時停止の間は渡さず、読めなければ項目ごと載せない（空を渡すと、決めた値を消してしまう）
  const ndfFeatures = request.paused ? null : await settle("NDF のフラグを読めない", null, () => local.ndfFlagsForMachine(deps.db, row));
  // PC の OS の通知の文に使う、持ち主の言語。読めなければ載せず、nd ランタイムが次のハートビートで求め直す
  const language = request.owner_wanted === undefined ? null : await settle("持ち主の言語を読めない", null, async () => ((await languageOf(deps.db, auth.userId))?.startsWith("en") === true ? "en" : "ja"));
  // 受け入れテストの一覧のうち、送ってほしいもの（#2520）。一時停止の間は載らない（要求の形が断る）
  const testsWanted = await settle("受け入れテストの見出しを読めない", [], () => local.acceptanceTestsWanted(deps.db, row, request.acceptance_tests ?? [], nowMs));

  // 読めなければ載せず、次のハートビートで渡す
  const detachWanted = isUndone ? null : await settle("切り離しの指示を読めない", null, () => detachWantedFor(deps.db, row));
  return { ndfFeatures, language, testsWanted, detachWanted };
}

// ハートビートの応答が渡す、差し替えた token
function newToken({ userId, machineId }: MachineAuthChecked): { readonly token: string; readonly newSha256: string } {
  const secret = newTokenSecret();
  return { token: `ndfm_${userId}.${machineId}.${secret}`, newSha256: sha256Hex(secret) };
}

/** 短い道のハートビート。応答に載せるのは、どの回にも載せる値だけ（feature_flags を省くと、nd ランタイムはどれも Off と読む） */
export async function shortHeartbeat(checked: CheckedBeat, { check, interval, beat }: Extract<HeartbeatPath, { kind: "short" }>): Promise<HeartbeatResult> {
  const { auth, deps } = checked;
  const { token, newSha256 } = newToken(auth);
  if ((await commitShort(checked, check, newSha256)) === "conflict") return { kind: "conflict" };
  const { guide_mode, concurrency } = beat;
  return {
    kind: "ok",
    body: {
      request_interval_seconds: interval,
      token,
      ...given("socket_url", deps.socketUrl),
      ...given("feature_flags", (await deps.featureFlags?.valuesFor(auth.userId)) ?? null),
      ...given("guide_mode", guide_mode ?? null),
      concurrency,
    },
  };
}

type LongPath = Exclude<HeartbeatPath, { kind: "short" }>;
type Planned = Awaited<ReturnType<typeof plannedWrites>>;

// 記録を確定した後の段を動かす口と、済まなかった段の名前。済まなかった段があれば、次の回も全部を読んで続ける
function settling({ log }: HeartbeatContext, machineId: string): { readonly settle: Settle; readonly failures: readonly string[] } {
  const failures: string[] = [];
  const settle: Settle = (message, fallback, work) =>
    afterCommit(log, machineId, message, fallback, async () => {
      failures.push(message);
      const done = await work();
      failures.splice(failures.indexOf(message), 1);
      return done;
    });
  return { settle, failures };
}

// 要求の照合と報告を確定する
async function commitPlanned({ auth, deps, context, nowMs }: Beat, planned: Planned, first: boolean, newSha256: string): ReturnType<typeof commitMachineRequest> {
  // 会話と状態の行が 1 つのトランザクションに収まらなければ、あふれた分を先に確定する。後の確定が外れても、次のハートビートが同じ中身を書き直す。
  // 後に確定すると、ここで失敗した状態の行が、変わったときにしか届かないので失われる
  const [together = [], ...earlier] = transactionsOf(planned.conversations, MACHINE_ITEMS + withMarks(planned.also).length);
  for (const group of earlier) if (!(await writeAtomically(deps.db, group, context.log)).ok) return "conflict";
  return commitMachineRequest(
    deps.db,
    auth.row,
    auth.accept,
    { nowMs, expectState: first ? "pending" : "online", moves: auth.moves, set: planned.set, remove: planned.remove, rotation: "replace", newSha256, advanceNonce: true, marks: [{ machine_id: auth.machineId, forgets_beat: true }] },
    [...together, ...planned.also],
    context.log,
  );
}

// 持ち主に効くフィーチャートグルと、進め方
async function ownerReads({ auth, deps, settle }: Beat) {
  // 持ち主に効くフィーチャートグル（#1750）。一時停止の間も載せる。値を読めないときは、評価が Off を返す
  const featureFlags = deps.featureFlags === undefined ? null : await deps.featureFlags.valuesFor(auth.userId);
  const isBeginnerModeOn = featureFlags?.some(({ name, on }) => name === "guide.beginner_mode" && on) === true;
  const guideMode = featureFlags === null ? null : await settle("進め方を読めない", null, () => guideModeOfUser(deps.db, auth.userId, isBeginnerModeOn));
  return { featureFlags, guideMode };
}

type Settled = {
  readonly planned: Planned;
  readonly first: boolean;
  readonly token: string;
  readonly approvalsReply: ApprovalsHeartbeat;
  readonly sessions: Awaited<ReturnType<typeof settleSessions>>;
  readonly asked: Awaited<ReturnType<typeof askReads>>;
};

// 応答に載せる値の残りを読み、応答を組む。短い道の控えに残す値も返す
async function replyOf(beat: Beat, { planned, first, token, approvalsReply, sessions, asked }: Settled) {
  const { auth, request, deps, local, context, nowMs } = beat;
  const { row } = auth;
  // 一時停止の間は読まず、載せない
  const activeReply = request.paused ? {} : await activeReads(beat);
  const { featureFlags, guideMode } = await ownerReads(beat);
  const wanted = await wantedReads(beat, planned.isUndone);
  const concurrency = { container: row.container_concurrency ?? null, machine: row.machine_concurrency ?? null };
  const body = {
    request_interval_seconds: await local.intervalFor(deps.db, auth.userId, nowMs, context.log),
    token,
    ...given("socket_url", deps.socketUrl),
    ...(first && row.owner_name !== undefined ? { owner_name: row.owner_name } : {}),
    ...flagged("has_inputs", asked.hasInputs),
    ...approvalsReply,
    ...flagged("has_session_instructions", sessions.hasSessionInstructions),
    ...given("stop_seen", sessions.stopSeen),
    ...given("stop_wanted", stopOrderFor(row, request.stop_taken, supportsFeature(context.runtime, "machine_quit"))),
    ...given("detach_wanted", wanted.detachWanted),
    ...flagged("has_auth_logins", asked.hasAuthLogins),
    ...flagged("has_cloud_setups", asked.hasCloudSetups),
    ...given("ndf_settings_viewed", asked.settingsViewed),
    ...given("queue_run_viewed", asked.queueViewed),
    ...given("run_talk_viewed", asked.talkViewed),
    ...listed("queue_orders_wanted", asked.ordersWanted),
    ...listed("own_issues_wanted", asked.ownAsks.reads),
    ...listed("queue_adds_wanted", asked.ownAsks.adds),
    ...listed("default_branches_wanted", asked.defaultBranches),
    ...listed("machine_status_wanted", asked.statusWanted),
    ...listed("acceptance_tests_wanted", wanted.testsWanted),
    ...listed("context_extension_answers", asked.extensionAnswers),
    ...listed("local_envs_wanted", asked.localEnvsWanted),
    ...listed("resumes_settled", sessions.resumesSettled),
    ...flagged("has_ndf_setting_changes", asked.hasNdfChanges),
    ...flagged("has_secret_scans", asked.hasSecretScans),
    ...flagged("has_github_requests", asked.hasGithubRequests),
    ...flagged("has_secret_transfers", asked.hasSecretTransfers),
    ...flagged("has_secret_checks", asked.hasSecretChecks),
    ...flagged("has_settings_backup", asked.hasSettingsBackup),
    ...activeReply,
    ...flagged("storage_log_seen", request.storage_log !== undefined),
    ...given("storage_acknowledged", acknowledgedLevelOf(row, planned.storageSet)),
    ...given("owner", wanted.language === null ? null : { language: wanted.language, machine_name: row.name }),
    ...given("feature_flags", featureFlags),
    ...given("ndf_features", wanted.ndfFeatures),
    ...given("guide_mode", guideMode),
    concurrency,
    ...listed("dev_containers_wanted", planned.devRequests),
    ...flagged("has_runtime_update", runtimeUpdateWanted(row, context.runtime, deps, nowMs) !== null),
  };
  return { body, guideMode, concurrency };
}

// 次の回を短い道で返すための控えと、照らした時刻を書く。切り離しの途中と、受け取るものが残っている回では控えを残さず、次の回も全部を読む
async function endBeat({ auth, deps, settle }: Beat, base: LongPath["base"], mark: MachineMarkRow, failures: readonly string[], { body, guideMode, concurrency }: Awaited<ReturnType<typeof replyOf>>, checked: FrontChecked): Promise<void> {
  const settled = base === null || failures.length > 0 || auth.row.detach !== undefined || !isSettled(body) ? null : { ...base, ...(guideMode === null ? {} : { guide_mode: guideMode }), concurrency };
  const values = { ...(settled === null ? {} : { settled_beat: settled }), ...checked };
  if (Object.keys(values).length === 0) return;
  await settle("短い道の控えを書けない", undefined, async () => void (await writeOne(deps.db, beatEndWrite(mark, values))));
}

/** 短い道でないハートビート。報告を書き、応答に載せる値を読む。セッションのコンテナの行は、初めの 1 度だけ読む */
export async function heartbeatsCreate(auth: MachineAuthOk, request: HeartbeatRequest, path: LongPath, endpoint: MachineEndpointDeps, local: LocalMachineRoutes, approvals: ApprovalMachineRoutes, context: HeartbeatContext): Promise<HeartbeatResult> {
  const { row } = auth;
  const deps: MachineEndpointDeps = { ...endpoint, db: containersOnce(endpoint.db) };
  const nowMs = deps.clock.epochMs();
  const { settle, failures } = settling(context, auth.machineId);
  const beat: Beat = { auth, request, deps, local, context, nowMs, settle };
  const first = row.state === "pending";
  const { token, newSha256 } = newToken(auth);
  const planned = await plannedWrites(beat, approvals, first);
  const outcome = await commitPlanned(beat, planned, first, newSha256);
  if (outcome === "conflict") return { kind: "conflict" };
  if (outcome === "invalid") return { kind: "invalid" };

  // 要求の照合と記録が確定した後に、承認の依頼ごとの別のトランザクションで書く。失敗しても差し替えた token は返す
  // （同じ一覧が次のハートビートでもう一度来るので、そこから続く）
  const { notified } = planned;
  if (notified !== null) await settle("案内している会話のマシンを起こせない", undefined, () => local.wakeForInput(deps.db, auth.userId, notified));
  const approvalsReply: ApprovalsHeartbeat = await settle("承認の依頼を書けない", {}, () =>
    approvals.heartbeat(deps.db, { machineId: auth.machineId, waiting: request.approvals_waiting, unreadRepositories: request.approvals_unread_repositories, containers: request.containers?.sessions, now: new Date(nowMs).toISOString(), log: context.log, ask: { clock: deps.clock, audit: context.askAudit }, tellsHeld: supportsFeature(context.runtime, "approval_refusals") }),
  );
  const sessions = await settleSessions(beat);
  await settleQueues(beat);
  const toggled = await settleToggled(beat);
  await listSessions(beat);

  // PC の変化の印の、動いているセッションのチームと捌く期限を合わせる。上の段でセッションの状態と依頼を書いた後に行う
  const mark = await settle("変化の印を合わせられない", null, () => approvals.settleMark(deps.db, auth.machineId, settledDisconnections(row, nowMs), nowMs));
  // ここから先は、応答に載せる値を読むだけの段である。上の段が頼みを書いていれば asks が進んでいるので、報告を書く道でも読む
  const isUnasked = mark !== null && (mark.asks ?? 0) === path.base?.asks;
  const asked = path.kind === "report" && isUnasked ? NO_ASKS : await askReads(beat, toggled, path.kind === "full" && path.hasNoInputs === true && isUnasked);
  const reply = await replyOf(beat, { planned, first, token, approvalsReply, sessions, asked });
  if (mark === null) return { kind: "ok", body: reply.body };
  // 応答に載せる値を決めた後の、最後の段。失敗しても、応答と短い道の控えは変わらない
  const front = path.kind === "full" ? await frontCheck({ ...beat, approvals, runtime: context.runtime, mark, askAudit: context.askAudit, hasInputs: asked.hasInputs, mayHoldRecords: path.hasNoInputs !== true, log: context.log }) : NOT_CHECKED;
  const body = { ...reply.body, ...front.reply };
  await endBeat(beat, path.base, mark, failures, { ...reply, body }, front.checked);
  return { kind: "ok", body };
}
