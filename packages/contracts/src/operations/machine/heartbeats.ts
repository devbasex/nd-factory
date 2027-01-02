import { z } from "zod";
import { evaluatedFlag, FEATURE_FLAGS_MAX, ndfFlag } from "../../feature-flags.ts";
import { idOf } from "../../ids.ts";
import { MACHINE_STATUS_READS_MAX, machineStatus } from "../../machine-status.ts";
import { auditPlacedPlugins } from "../../rows/audit.ts";
import { sha256Hex, uuid } from "../../rows/common.ts";
import { collectorState, containerHostState, containerId, DEV_CONTAINERS_MAX, devContainer, devContainerRequest, keyStorage, localRole, localSessionStateShape, machineOwnService, machineStopMark, machineStopOrder, machineStopProgress, machineStorage, nodeSwitchProblem, offlineReason, OPEN_QUESTIONS_MAX, OWN_ISSUES_READS, PLACES_MAX, placeState, questionId, QUEUE_ADDS_MAX, queueRunTarget, SESSION_CONTAINERS_MAX, sessionQueue, sessionRefusal, STORAGE_LOG_MAX, storageAlertLevel, storageLogLine, talkId, wrapperId } from "../../rows/local.ts";
import { ACCEPTANCE_REPOSITORIES_MAX } from "../../rows/local/acceptance-tests.ts";
import { FRONT_RECORDS_MAX, frontRecord } from "../../rows/local/front-watches.ts";
import { unplacedPlugins, unplacedPluginsRemaining } from "../../rows/local/machines.ts";
import { MALFORMED_ASKS_MAX, malformedAsk } from "../../rows/local/malformed-asks.ts";
import { MACHINE_TERMINALS_MAX, machineTerminals } from "../../rows/local/session-terminals.ts";
import { sessionCommands } from "../../session-commands.ts";
import { guideMode, utcDateTime } from "../../values.ts";
import { ownedBy, PERIODIC } from "../marks.ts";
import { acceptanceSummaries, acceptanceWanted } from "./acceptance-tests.ts";
import { heldApproval, unreadRepositories, WAITING_APPROVALS_MAX, waitingPlace, wantedApproval } from "./approvals.ts";
import { contextExtensionAnswered, contextExtensionOutcome, contextExtensionReport } from "./context-extensions.ts";
import { checkStatuses, statusList } from "./conversations.ts";
import { localEnvAsk, localEnvReport, LOCAL_ENVS_MAX } from "./local-envs.ts";
import { defaultBranchRead, defaultBranchWanted } from "./default-branches.ts";
import { detachWanted } from "./machine-detaches.ts";
import { projectDocumentPlace, readableSessionsOf, sessionDocumentPlace, sessionMembersAsk, sessionMembersOf, sessionNumbersOf, sessionPluginsOf, sessionProjectOf } from "./session-projects.ts";
import { ownIssuesResult, ownIssuesWanted, queueAddResult, queueAddWanted, queueOrderResult, queueOrderWanted } from "./session-queues.ts";
import { containerIdent, requestIntervalSeconds } from "./shared.ts";

const { self } = ownedBy("#7");

export const HEARTBEATS_OPERATIONS = [
  self("machine", "machine.heartbeats.create", "write", PERIODIC),
] as const;

// ---- ハートビート ----

// セッションファイルの 1 件（名前が分からなければ container_name を省く）
export const heartbeatSession = z.strictObject({
  container_id: containerId,
  container_name: z.string().min(1).max(64).optional(),
  session_id: wrapperId,
  name: z.string().max(128),
  role: localRole,
  started_at: utcDateTime,
  ndf_version: z.string().min(1).max(32).optional(),
  // 今開いている問いの ID。無ければ省く（サーバーは空として書く）
  open_questions: z.array(questionId).max(OPEN_QUESTIONS_MAX).optional(),
  // 会話のタイトル。タイトルをやめる前の版の nd ランタイムだけが送る。サーバーは読まずに捨てる（前の版の要求を断らないために、項目は残す）
  title: z.string().max(200).optional(),
  // 会話の状態。分からなければ省く（サーバーは前の値を消す）
  state: z.strictObject(localSessionStateShape).optional(),
  // この会話が続きを受けた、前の会話の ID。続きでなければ省く（サーバーは前の値を残す）
  continues: wrapperId.optional(),
  // 会話で使える命令。変わったときだけ載せ、省けばサーバーは前の値を残す。送らない版の nd ランタイムは載せない
  commands: sessionCommands.optional(),
});

export type HeartbeatSession = z.infer<typeof heartbeatSession>;

// 置き場（コンテナ）の 1 件
export const heartbeatPlace = z.strictObject({
  container_id: containerId,
  container_name: z.string().min(1).max(64).nullable(),
  state: placeState,
  last_seen_at: utcDateTime,
});

export type HeartbeatPlace = z.infer<typeof heartbeatPlace>;

// ハートビートに載せる、このマシンにある自分の作ったコンテナ。sessions は Docker に聞けた回だけ載せる
export const heartbeatContainers = z.strictObject({
  state: containerHostState,
  // standby_at は、動いているセッションが待機モードに入った時刻（入っていなければ null。session-restarts.md の「待機モード」）。
  // state の paused は、一時停止で凍ったコンテナ（docker ps の State が paused）。
  // 一時停止の指示をまだ行えない版（機能 pause を知らせない版）も、凍っているのを見れば載せる。
  // nd ランタイムがまだ確かめていないセッションと、この項目を知らない前の版は載せない（サーバーは前の値を残す）
  sessions: z.array(z.strictObject({ session_id: idOf("ses"), state: z.enum(["running", "stopped", "paused"]), standby_at: utcDateTime.nullable().optional() })).max(SESSION_CONTAINERS_MAX).optional(),
  // マシンの空いているメモリ（バイト）。この項目を知らない前の版は載せない
  free_memory_bytes: z.int().min(0).optional(),
});
export type HeartbeatContainers = z.infer<typeof heartbeatContainers>;

// ハートビートに載せるセッションのキュー。動いているコンテナのうち、読めて前に送った値から変わったものだけ
export const heartbeatQueue = z.strictObject({ session_id: idOf("ses"), queue: sessionQueue });
export type HeartbeatQueue = z.infer<typeof heartbeatQueue>;

// 会話へ知らせた、API が断ったこと 1 件（#3830）。理由のコードと次にすることと時刻だけを載せ、出した中身と自由な文は載せない
export const heartbeatRefusal = sessionRefusal.extend({ session_id: idOf("ses") });
export type HeartbeatRefusal = z.infer<typeof heartbeatRefusal>;
export const HEARTBEAT_REFUSALS_MAX = 100;

// 照らしの直しの頼み 1 つ。material は承認資料の送り直し、result は渡した文か回答の結果だけの送り直し、waiting は待っている一覧の読み直し、
// state は会話の状態の、queue は計画と実行の、変わっていなくても行う送り直し。state と queue は、front_digests を載せる版にだけ頼む（前の版は、知らない種類を受けると応答ごと読めない）。
// 文と回答の中身は送り直させない（会話に 2 度入るおそれがある）。依頼を閉じることと答えることは頼まない
const frontFixWanted = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("material"), session_id: idOf("ses"), digest: sha256Hex }),
  z.object({ kind: z.literal("result"), session_id: idOf("ses"), of: z.enum(["input", "answer"]), id: z.string().min(1).max(64) }),
  z.object({ kind: z.literal("waiting"), session_id: idOf("ses") }),
  z.object({ kind: z.literal("state"), session_id: idOf("ses") }),
  z.object({ kind: z.literal("queue"), session_id: idOf("ses") }),
]);
const FRONT_FIXES_MAX = 100;
/** front_unsettled の文と回答の、それぞれの上限。この数まで載っていれば、載せきれなかったものがありうる */
export const FRONT_UNSETTLED_MAX = 200;
/** front_digests に載せる会話の状態の上限 */
export const FRONT_STATUS_DIGESTS_MAX = 50;
// ほかの版の要約値は比べないので、値の形は縛らない。縛ると、作り方を変えた版の要求を断る
const frontDigest = z.string().min(1).max(64);

/** ハートビートに載せる会話の上限 */
const HEARTBEAT_SESSIONS_MAX = 50;

// 一時停止（paused）の間は sessions と statuses を空にし、places を載せない（決定 26）。
// 全コンテナで sessions は最大 50、places は PLACES_MAX（32）個まで
export const heartbeatRequest = z
  .object({
    sessions: z.array(heartbeatSession).max(HEARTBEAT_SESSIONS_MAX),
    places: z.array(heartbeatPlace).max(PLACES_MAX).optional(),
    // places は全部ではない（上限で切り、消えていない置き場を載せきれなかった）。サーバーは、places に無い置き場を消えたとみなさない（#3561）。
    // 印を知らない前の版は載せず、その places は全部とみなす。前の版の API は読み飛ばす
    places_partial: z.literal(true).optional(),
    // sessions の commands の Skill を上限で切って載せなかった残りの数（#4025）。切った会話の分だけ、その commands と一緒に載せる。
    // sessions の中に足すと、前の版の API が要求ごと断る（heartbeatSession と sessionCommands は知らない項目を断る）ので、外に置く。前の版の API は読み飛ばす
    session_skills_remaining: z.array(z.strictObject({ container_id: containerId, session_id: wrapperId, count: z.int().min(1) })).max(50).optional(),
    statuses: statusList.optional(),
    // セッションのコンテナの実行が待っている承認。この項目を知らない前の版と、一時停止の間は載せない（サーバーは前の依頼を保つ）
    approvals_waiting: z.array(waitingPlace).max(SESSION_CONTAINERS_MAX).optional(),
    // approvals_waiting のセッションの、形に合わない質問と検証依頼の全部（#3490）。あるときだけ載せ、無ければサーバーは、読めたセッションの分を消す。
    // approvals_waiting の中に足すと、前の版の API が要求ごと断る（waitingPlace は知らない項目を断る）ので、外に置く
    malformed_asks: z.array(malformedAsk).max(MALFORMED_ASKS_MAX).optional(),
    // approvals_waiting のうち、読めなかったリポジトリを名前で絞れるセッション（#3868）。載せないセッションと前の版は、complete が偽なら全部の依頼を残す。
    // malformed_asks と同じ理由で外に置く。前の版の API は読み飛ばし、全部の依頼を残す
    approvals_unread_repositories: z.array(unreadRepositories).max(SESSION_CONTAINERS_MAX).optional(),
    // セッションのコンテナの今の状態。この項目を知らない前の版と、一時停止の間は載せない
    containers: heartbeatContainers.optional(),
    // containers の sessions を上限で切って載せなかった残りの数（#3932）。切ったときだけ、containers と一緒に載せる。containers の中に足すと、
    // 前の版の API が要求ごと断る（heartbeatContainers は知らない項目を断る）ので、外に置く。前の版の API は読み飛ばす
    session_containers_remaining: z.int().min(0).optional(),
    // 会話の open_questions を上限で切って載せなかった残りの数（#4046）。切った会話だけを載せ、載せない会話は切っていないとみなす。heartbeatSession も知らない項目を断るので、外に置く。
    open_questions_remaining: z.array(z.strictObject({ container_id: containerId, session_id: wrapperId, remaining: z.int().min(0) })).max(HEARTBEAT_SESSIONS_MAX).optional(),
    // PC 本体のストレージ（disk-space.md）。まだ測っていなければ載せない。一時停止の間も載せる。この項目を知らない前の版は載せず、
    // この項目を知らない前の版の API は読み飛ばす（形が z.object なので、知らない項目で断らない）
    storage: machineStorage.optional(),
    // storage の top に入れなかった残りの数（#3688）。reserve_missing と同じ理由で外に置く。API が storage の top_remaining に入れて、マシンの行に書く
    storage_top_remaining: z.int().min(0).optional(),
    // 予備タンクを作れていない（disk-space.md の「予備タンクが無い間」）。起動の直後の、まだ確かめていない間は載せない。storage の中に足すと、
    // 前の版の API が要求ごと断る（machineStorage は知らない項目を断る）ので、外に置く
    reserve_missing: z.literal(true).optional(),
    // これから連絡が途絶える理由（休ませている・スリープ・シャットダウン）。次のハートビートに無ければ消える
    offline_reason: offlineReason.optional(),
    // 推移の記録のうち、サーバーに届かない間の空きと、出来事。応答の storage_log_seen を受けるまで送り直す
    storage_log: z.array(storageLogLine).min(1).max(STORAGE_LOG_MAX).optional(),
    // PC の OS の通知の文に使う、持ち主の言語とマシンの名前を求める
    owner_wanted: z.literal(true).optional(),
    // PC 本体のストレージの空きを、決めた時間を過ぎても測れていない間だけ載せる（#1902）。一時停止の間も載せる
    storage_unmeasured: z.literal(true).optional(),
    // 同梱の Node.js へ移れていない間だけ、その理由を載せる（#2114）。一時停止の間も載せる。無ければサーバーは消す
    node_switch_problem: nodeSwitchProblem.optional(),
    // 起動の設定を利用者が自分で管理している間だけ載せる（#2202）。一時停止の間も載せる。無ければサーバーは消す
    own_service: machineOwnService.optional(),
    // ターミナルパネルのシェルの数と、受けていてまだ終わっていないターミナルの ID の全部。毎回載せる。サーバーは、渡したのに ids に無いターミナルの行を消す。
    // この項目を知らない前の版は載せない
    terminals: machineTerminals.extend({ ids: z.array(idOf("trm")).max(MACHINE_TERMINALS_MAX) }).optional(),
    // セッションのキュー。この項目を知らない前の版と、一時停止の間は載せない（サーバーは前の値を保つ）
    queues: z.array(heartbeatQueue).max(SESSION_CONTAINERS_MAX).optional(),
    // 受け入れテストの一覧の要約値と数（#2520）。読めたセッションだけを載せる。この項目を知らない前の版と、一時停止の間は載せない（サーバーは前の一覧を保つ）
    acceptance_tests: z.array(acceptanceSummaries).max(SESSION_CONTAINERS_MAX).optional(),
    // 順番待ちの並び順の指示を打った結果（#1580）。まだ送っていないものだけ。この項目を知らない前の版は載せない
    queue_order_results: z.array(queueOrderResult).max(SESSION_CONTAINERS_MAX).optional(),
    // 計画に無い自分の Issue / チケットを読んだ結果と、計画に入れる頼みを打った結果（#2275）。2xx を受けるまで載せる。一時停止の間も載せる。この項目を知らない前の版は載せない
    own_issues_results: z.array(ownIssuesResult).max(SESSION_CONTAINERS_MAX * OWN_ISSUES_READS).optional(),
    queue_add_results: z.array(queueAddResult).max(SESSION_CONTAINERS_MAX * QUEUE_ADDS_MAX).optional(),
    // 応答の default_branches_wanted で頼まれた読み取りの結果（#4014）。まだ送っていないものだけ。この項目を知らない前の版は載せない
    default_branch_reads: z.array(defaultBranchRead).max(SESSION_CONTAINERS_MAX).optional(),
    // 応答の machine_status_wanted で頼まれた測定の結果（#3839）。並んだ頼みには、同じ測定の結果を返す。2xx を受けるまで載せる。この項目を知らない前の版は載せない
    machine_status_result: z.strictObject({ read_ids: z.array(uuid).min(1).max(MACHINE_STATUS_READS_MAX), status: machineStatus }).optional(),
    // 会話の量の上限の延長の待ち（#2333）。始まったときと終わったとき（wait が null）に載せ、待つ間は毎回載せる。載せないセッションは、サーバーが前の値を保つ。
    // この項目を知らない前の版と、一時停止の間は載せない
    context_extensions: z.array(contextExtensionReport).max(SESSION_CONTAINERS_MAX).optional(),
    // 延長の答えを NDF へ渡した結果。2xx を受けるまで載せる。一時停止の間も載せる
    context_extension_results: z.array(contextExtensionOutcome).max(SESSION_CONTAINERS_MAX).optional(),
    // ローカル検証環境の状態と、済んだ頼み（#2947）。載せない検証環境は、サーバーが前の値を保つ。消し終えた知らせと済んだ頼みは、2xx を受けるまで載せる。
    // 一時停止の間も載せる。使える機能 local_environment を知らせない版は載せない
    local_envs: z.array(localEnvReport).max(LOCAL_ENVS_MAX).optional(),
    local_env_results: z.array(localEnvAsk).max(LOCAL_ENVS_MAX).optional(),
    // 会話へ知らせた、API が断ったこと（#3830）。2xx を受けるまで載せ、上限を超えた分は次の回に載せる。一時停止の間も載せる。この項目を知らない前の版は載せない
    session_refusals: z.array(heartbeatRefusal).max(HEARTBEAT_REFUSALS_MAX).optional(),
    // セッションに置いたプラグインの名前と SHA（plugins.md の「API と記録」）。置いたものが変わったセッションだけ、置いてあるものの全部を載せる。上限を超えた分は次の回に載せる。
    // 2xx を受けるまで載せる。一時停止の間も載せる。この項目を知らない前の版は載せない
    placed_plugins: auditPlacedPlugins.optional(),
    // セッションに置けなかったプラグインの名前・SHA・理由の種類と、そのセッション。ある間は毎回載せ、一時停止の間も載せる。無ければサーバーは消す。この項目を知らない前の版は載せない
    unplaced_plugins: unplacedPlugins.optional(),
    // 置けなかったもののうち、上限で載せなかった残りの数（#4027）。あるときだけ載せる。unplaced_plugins の中に足すと、前の版の API が要求ごと断る（要素は知らない項目を断る）ので、外に置く。前の版の API は読み飛ばす
    unplaced_plugins_remaining: unplacedPluginsRemaining.optional(),
    // 満杯で Docker が止まる前に動いていて、再開してほしいセッション（#1762。storage-reserve.md の「止まる前のセッションの再開」）。
    // 応答の resumes_settled に載るまで毎回載せる。この項目を知らない前の版と、一時停止の間は載せない
    resume_sessions: z.array(idOf("ses")).max(SESSION_CONTAINERS_MAX).optional(),
    // セッションごとのチームのメンバーの一覧を求める。毎回載せる。この項目を知らない前の版は載せず、サーバーは何も読まず何も返さない。一時停止の間は載せても返さない
    session_members: sessionMembersAsk.optional(),
    // 自分のものと確かめた開発コンテナの一覧の全部。前に送ったものから変わったときだけ載せる。この項目を知らない前の版と、会話を送らない設定のマシンと、一時停止の間は載せない
    dev_containers: z.array(devContainer).max(DEV_CONTAINERS_MAX).optional(),
    // dev_containers を上限で切って載せなかった残りの数（#3931）。切ったときだけ、dev_containers と一緒に載せる。この項目を知らない前の版の API は読み飛ばす
    dev_containers_remaining: z.int().min(0).optional(),
    // 開発コンテナの会話へのフロントからの送信と回答を、持ち主が PC で許しているか。毎回載せる。この項目を知らない前の版は載せず、サーバーは許していないものとして扱う
    dev_container_input: z.boolean().optional(),
    // 利用者が PC を休ませた印の写し。印がある間は毎回載せる。この項目を知らない前の版は載せない
    stop: machineStopMark.optional(),
    // stop の sessions（起こすセッション）と、broken のセッションごとの repositories（壊れたリポジトリ）を、上限で切って載せなかった残りの数（#4047）。
    // stop と一緒に、切ったときだけ載せる。stop_progress と同じ理由で外に置く。前の版の API は読み飛ばす
    stop_sessions_remaining: z.int().min(0).optional(),
    broken_repositories_remaining: z.array(z.strictObject({ session_id: idOf("ses"), remaining: z.int().min(0) })).max(SESSION_CONTAINERS_MAX).optional(),
    // フロントから受けた休ませる・戻す操作の、止める途中の進みと失敗。印（stop）は strictObject で前の版の API が知らない項目を断るので、分けて載せる
    stop_progress: machineStopProgress.optional(),
    // 応答の stop_wanted を受けた ID。サーバーは、同じ ID の指示を消す
    stop_taken: uuid.optional(),
    // 照らし（front-check.ts）のために、受け取って結果を返していない文（inputs）と回答（answers）の ID。毎回載せる。上限を超えた分は載せない。
    // 使える機能 front_check を知らせない版は載せない
    front_unsettled: z.object({ inputs: z.array(idOf("inp")).max(FRONT_UNSETTLED_MAX), answers: z.array(uuid).max(FRONT_UNSETTLED_MAX) }).optional(),
    // 照らしのために、最後に読んだ会話の状態と計画の要約値（front-states.ts）と、その作り方の版。毎回載せる。会話の状態は、動いている会話の分だけを載せる。
    // この項目を知らない前の版と、一時停止の間は載せない（サーバーは、セッションと会話の状態・計画と実行を照らさない）
    front_digests: z
      .object({
        version: z.int().min(1),
        statuses: z.array(z.object({ container_id: idOf("ses"), session_id: wrapperId, digest: frontDigest })).max(FRONT_STATUS_DIGESTS_MAX),
        queues: z.array(z.object({ session_id: idOf("ses"), digest: frontDigest })).max(SESSION_CONTAINERS_MAX),
        // statuses か queues は全部ではない（上限で切った）。サーバーは、載っていない会話と計画を無くなったとみなさない
        partial: z.literal(true).optional(),
      })
      .optional(),
    // 応答の front_records のうち、受け取ってログに残したもの。応答に載らなくなるまで載せる
    front_records_taken: z.array(uuid).max(FRONT_RECORDS_MAX).optional(),
    paused: z.boolean(),
    collector: collectorState,
    no_organizer: z.boolean(),
    rejected_sessions: z.int().min(0),
    key_storage: keyStorage,
    // 兆候の報告（machine-security.md の「兆候の報告」）。今は response_unverified だけで、サーバーは知らない値を読み飛ばす
    reports: z.array(z.string().min(1).max(64)).max(16).optional(),
    // 登録待ちの最初のハートビートだけ。端末キーの公開鍵
    registration_jwk: z.record(z.string(), z.unknown()).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.paused && (v.sessions.length > 0 || (v.statuses?.length ?? 0) > 0 || v.places !== undefined || v.approvals_waiting !== undefined || v.containers !== undefined || v.queues !== undefined || v.acceptance_tests !== undefined || v.resume_sessions !== undefined || v.context_extensions !== undefined || v.dev_containers !== undefined)) {
      ctx.addIssue({ code: "custom", path: ["paused"], message: "一時停止の間は sessions と statuses を空にし、places と approvals_waiting と containers と queues と acceptance_tests と resume_sessions と context_extensions と dev_containers を載せない" });
    }
    checkStatuses(v.statuses ?? [], ctx);
  });
export type HeartbeatRequest = z.infer<typeof heartbeatRequest>;

export const heartbeatResponse = z.object({
  request_interval_seconds: requestIntervalSeconds,
  // 持ち主の呼び名。登録待ちからの最初のハートビートの応答にだけ載せる（machines.md の決定 218）
  owner_name: z.string().min(1).max(64).optional(),
  // 要求の storage_log を記録した
  storage_log_seen: z.literal(true).optional(),
  // 持ち主が確認した、今のストレージの通知の段階。nd ランタイムは、その段階までの OS の通知の繰り返しを止める
  storage_acknowledged: storageAlertLevel.optional(),
  // 要求の owner_wanted への答え。持ち主のフロントの言語と、マシンの名前
  owner: z.object({ language: z.enum(["ja", "en"]), machine_name: z.string().min(1).max(64) }).optional(),
  // WebSocket API の URL
  socket_url: z.string().min(1).optional(),
  // 差し替えた token（送った未使用の値。登録の token と同じ形）。ハートビートの 2xx にだけ載せる。nd ランタイムは次の要求から使う
  token: z.string().min(1).optional(),
  // 渡していないか結果を受けていない手元の入力がある。nd ランタイムは machine.local_inputs.list を呼ぶ
  has_inputs: z.literal(true).optional(),
  // 依頼をまだ作っていない、セッションの承認
  approvals_wanted: z.array(wantedApproval).max(WAITING_APPROVALS_MAX).optional(),
  // 今待たせている承認の全部。上限で切ったら、残りの数を approvals_held_remaining に入れる。使える機能 approval_refusals を知らせる版にだけ載せる（#3493）。
  // 1 件も無いときも空の配列を載せる。nd ランタイムは、載っていない応答を「読めなかった回か前の版」と読み、待たせている承認を受付済みに変えない
  approvals_held: z.array(heldApproval).max(WAITING_APPROVALS_MAX).optional(),
  approvals_held_remaining: z.int().min(1).optional(),
  // まだ渡していない答えがある。nd ランタイムは machine.approval_answers.list を呼ぶ
  has_approval_answers: z.literal(true).optional(),
  // 終えていないセッションのコンテナの指示がある。nd ランタイムは machine.session_instructions.list を呼ぶ
  has_session_instructions: z.literal(true).optional(),
  // 始めるか、暗号文を受け取るか、止めるべき NDF の認証のログインか、認証を外す指示がある。nd ランタイムは machine.auth_logins.list を呼ぶ
  has_auth_logins: z.literal(true).optional(),
  // 始める・進める・止めるクラウドの自動設定がある。使える機能 cloud_setup を知らせる版にだけ載せる。nd ランタイムは machine.cloud_setups.list を呼ぶ
  has_cloud_setups: z.literal(true).optional(),
  // 持ち主が決めた同時実行の上限（#628）。決めていない段は null で、nd ランタイムが既定を使う。この項目を知らない前の API は載せず、
  // nd ランタイムはそれまで上限を割り振らない
  concurrency: z.strictObject({ container: z.int().min(1).nullable(), machine: z.int().min(1).nullable() }).optional(),
  // 持ち主が選んだ、開発コンテナの会話の表示（#793）。選んだ順に並べ、選び直すまで毎回載せる。nd ランタイムは自分の一覧に無い ID を読み飛ばす
  dev_containers_wanted: z.array(devContainerRequest).max(DEV_CONTAINERS_MAX).optional(),
  // 入れる新しい版がある。nd ランタイムは machine.runtime_updates.create を呼ぶ
  has_runtime_update: z.literal(true).optional(),
  // 持ち主が進捗のパネルで詳細を開いている実行。開いている間だけ載せる。nd ランタイムは、そのセッションの周期の読み取りで、その 1 件の工程ごとの経過を先に読む（#1371）
  queue_run_viewed: queueRunTarget.extend({ session_id: idOf("ses") }).optional(),
  // 持ち主が進捗のパネルで開いている実行の会話と、サーバーが次に受ける会話ログの位置。開いている間だけ載せる。nd ランタイムは、
  // その会話ログの offset からの続きを machine.run_talk_messages.create で送る（#1458）
  run_talk_viewed: z.strictObject({ session_id: idOf("ses"), talk: talkId, offset: z.int().min(0) }).optional(),
  // 持ち主が進捗のパネルで決め、まだ結果を受けていない順番待ちの並び順（#1580）。セッションごとに最新の 1 つで、結果を受けるまで毎回載せる。
  // nd ランタイムは、打った order_id を覚え、同じ指示を 2 回打たない
  queue_orders_wanted: z.array(queueOrderWanted).max(SESSION_CONTAINERS_MAX).optional(),
  // 計画に無い自分の Issue / チケットを読む頼みと、計画に入れる頼み（#2275）。使える機能 own_issues を知らせた nd ランタイムにだけ、結果を受けるまで毎回載せる。
  // nd ランタイムは、read_id と add_id を覚え、同じ頼みを 2 回行わない。前の版の nd ランタイムは、知らない項目として読み飛ばす
  own_issues_wanted: z.array(ownIssuesWanted).max(SESSION_CONTAINERS_MAX * OWN_ISSUES_READS).optional(),
  queue_adds_wanted: z.array(queueAddWanted).max(SESSION_CONTAINERS_MAX * QUEUE_ADDS_MAX).optional(),
  // 最初の 1 件の案内を開いていて、既定のブランチの承認の範囲を読んでほしいセッション（#4014）。使える機能 default_branch_read を知らせた nd ランタイムにだけ、
  // 開いている間は毎回載せる。nd ランタイムは載っている間だけ 1 分に 1 回読み、載らなければやめる
  default_branches_wanted: z.array(defaultBranchWanted).max(SESSION_CONTAINERS_MAX).optional(),
  // API と MCP から所有PC を測るよう頼まれた受付の ID（#3839）。使える機能 machine_status_read を知らせた nd ランタイムにだけ、結果を受けるまで毎回載せる
  machine_status_wanted: z.array(uuid).max(MACHINE_STATUS_READS_MAX).optional(),
  // 要求の acceptance_tests のうち、一覧を送ってほしいもの（要約値か数が違うか、残す期限が近い。#2520）。nd ランタイムは machine.acceptance_tests.create で送る
  acceptance_tests_wanted: z.array(acceptanceWanted).max(SESSION_CONTAINERS_MAX * ACCEPTANCE_REPOSITORIES_MAX).optional(),
  // 延長の待ちへの答えのうち、まだ結果を受けていないもの（#2333）。期限の 60 秒後まで毎回載せる
  context_extension_answers: z.array(contextExtensionAnswered).max(SESSION_CONTAINERS_MAX).optional(),
  // ローカル検証環境への本人の頼みのうち、まだ結果を受けていないもの（#2947）。使える機能 local_environment を知らせた nd ランタイムにだけ、結果を受けるまで毎回載せる。
  // nd ランタイムは、済ませた頼みを覚え、同じ頼みを 2 回行わない
  local_envs_wanted: z.array(localEnvAsk).max(LOCAL_ENVS_MAX).optional(),
  // 要求の resume_sessions のうち、済んだもの（再開を指示した・断って理由を行に残した・再開しなくてよい）。無いものは、nd ランタイムが次のハートビートで頼み直す
  resumes_settled: z.array(idOf("ses")).max(SESSION_CONTAINERS_MAX).optional(),
  // 持ち主が ndf設定のページで見ている場所。見ている間だけ載せる。nd ランタイムはその場所を読み直して machine.ndf_setting_reports.create で送る
  ndf_settings_viewed: containerId.optional(),
  // まだ渡していないか、結果を受けていない ndf設定の変更がある。nd ランタイムは machine.ndf_settings.list を呼ぶ
  has_ndf_setting_changes: z.literal(true).optional(),
  // まだ候補を返していない、PC の認証情報を探す依頼がある。nd ランタイムは machine.secret_scans.list を呼ぶ
  has_secret_scans: z.literal(true).optional(),
  // まだマシンへ渡していない、GitHub への書き込みの依頼への答えがある。nd ランタイムは machine.github_requests.update を呼ぶ
  has_github_requests: z.literal(true).optional(),
  // マシンがまだ値を送っていない、期限の内の転送の確定がある。nd ランタイムは machine.secret_transfers.list を呼ぶ
  has_secret_transfers: z.literal(true).optional(),
  // 打てるセッションのある、まだ渡していないシークレットの接続の確認がある。使える機能 secret_check を知らせた nd ランタイムにだけ載せる。nd ランタイムは machine.secret_checks.list を呼ぶ
  has_secret_checks: z.literal(true).optional(),
  // 設定の控えをまだ書いていない（#2119）。nd ランタイムは machine.settings_backups.get を呼ぶ
  has_settings_backup: z.literal(true).optional(),
  // 始めるか動いているセッションの、共有文書の置き場の全部。相談のセッションは載せない。nd ランタイムは、載っていないセッションのコンテナから消す
  shared_document_places: z.array(sessionDocumentPlace).max(SESSION_CONTAINERS_MAX).optional(),
  // 会話を表示している開発コンテナの、共有文書の置き場の全部。持ち主に見える、使用するチームのプロジェクトの分で、表示している開発コンテナが無ければ載せない
  dev_container_document_places: z.array(projectDocumentPlace).optional(),
  // 動いているセッションごとの、短いセッション ID と一覧の全部。番号の無いセッションは載せない。nd ランタイムは、載っていないセッションのコンテナから消す
  session_numbers: z.array(sessionNumbersOf).max(SESSION_CONTAINERS_MAX).optional(),
  // 始めるか動いているセッションごとの、状態と端末の表示を読んでよい相手の全部（#2820）。機能 stopped_session_reading を知らせた nd ランタイムにだけ載せる。
  // 読めなかった回は、項目ごと載せない
  readable_sessions: z.array(readableSessionsOf).max(SESSION_CONTAINERS_MAX).optional(),
  // 始めるか動いているセッションごとの、プロジェクトの設定の写しの全部。nd ランタイムは、開始と再開のたびと、変わったときにコンテナへ置き、載っていないセッションのコンテナから消す
  session_projects: z.array(sessionProjectOf).max(SESSION_CONTAINERS_MAX).optional(),
  // 始めるか動いているセッションごとの、使うプラグインと Skill の全部（plugins.md の「1 つを置くまで」）。使うものの無いセッションは載せず、nd ランタイムは、載っていないセッションのコンテナから消す。
  // 読めなかった回と、フィーチャートグル plugins が Off の間は、項目ごと載せない（読めなかった回は、nd ランタイムが前に置いたものを残す）
  session_plugins: z.array(sessionPluginsOf).max(SESSION_CONTAINERS_MAX).optional(),
  // 要求の session_members への答え。始めるか動いているセッションのうち、版の違うものか、確かめ直しを求められたときの全部。読めなかった回と、返すものが無い回は、項目ごと載せない
  session_members: z.array(sessionMembersOf).max(SESSION_CONTAINERS_MAX).optional(),
  // 後から渡したシークレットを、まだ置いていない動いているセッション（secrets.md の「届ける道」）。revision は届ける組の版。
  // nd ランタイムは machine.session_secrets.list で今の組を受け取って置き場を入れ替え、置けたら知らせ secrets_placed を送る。同じ版で置けなかったものは、版が上がるまで試し直さない
  session_secrets_wanted: z.array(z.strictObject({ ...containerIdent, revision: z.int().min(1) })).max(SESSION_CONTAINERS_MAX).optional(),
  // 受けた止めた印の世代。戻している途中（starting）の印は、Docker の状態を読めた回にだけ、止めたセッションの再開を書いてから載せる。
  // nd ランタイムは、自分の印の世代と同じなら印を消す（違えば、受けた後に印を書き換えたので残す）
  stop_seen: z.int().min(1).optional(),
  // フロントから受けて、まだ PC が受けていない休ませる・戻す操作（pc-stop.md の「止めた印」）。受けた ID が届くまで毎回載せる
  stop_wanted: machineStopOrder.optional(),
  // つながっている PC の切り離しの指示（#2815）。機能 machine_detach を知らせた nd ランタイムにだけ、切り離しが終わるか取りやめるまで毎回載せる
  detach_wanted: detachWanted.optional(),
  // マシンの持ち主に効くフィーチャートグルの名前と真偽（#1750）。API が評価した結果だけで、ほかの利用者の値は載せない。
  // この項目を知らない前の API は載せず、nd ランタイムはどのフラグも Off として扱う
  feature_flags: z.array(evaluatedFlag).max(FEATURE_FLAGS_MAX).optional(),
  // マシンの持ち主のユーザーのスコープに書く NDF のフラグの全部（#1701）。決めていないフラグは載せない。nd ランタイムは、前に受けて今は無いフラグを消す。
  // 一時停止の間と、値を読めなかった回は、項目ごと載せない（nd ランタイムは前の値を保つ）
  ndf_features: z.array(ndfFlag).max(FEATURE_FLAGS_MAX).optional(),
  // マシンの持ち主に今効く進め方（#1709）。トグル guide.beginner_mode と合わせた結果で、Off なら standard。nd ランタイムは、セッションのコンテナの NDF へ渡す。
  // 値を読めなかった回は載せない（nd ランタイムは前の値を保つ）
  guide_mode: guideMode.optional(),
  // 照らしで見つけた食い違いの、直しの頼み。使える機能 front_check を知らせた nd ランタイムにだけ載せる
  front_fixes_wanted: z.array(frontFixWanted).max(FRONT_FIXES_MAX).optional(),
  // 照らした記録。nd ランタイムが診断のログに残し、要求の front_records_taken で返すまで載せる。使える機能 front_check を知らせた nd ランタイムにだけ載せる
  front_records: z.array(frontRecord).max(FRONT_RECORDS_MAX).optional(),
});
export type HeartbeatResponse = z.infer<typeof heartbeatResponse>;
