import { z } from "zod";
import { idOf } from "../../ids.ts";
import { pluginName, PLUGINS_MAX, PLUGIN_UNPLACED_REASONS } from "../../plugins.ts";
import { rowCodec } from "../../row-codec.ts";
import { DISCONNECTIONS_MAX } from "../../triage-window.ts";
import { commitSha, utcDateTime } from "../../values.ts";
import { expireAt, overwriteRow, type RowKey, sha256Hex } from "../common.ts";
import { containerId } from "./conversation-ids.ts";
import { DEV_CONTAINERS_MAX, devContainerRequest } from "./dev-containers.ts";
import { machineDetach } from "./machine-detaches.ts";
import { machineStopMark, machineStopOrder, machineStopProgress } from "./machine-stops.ts";
import { malformedAsk } from "./malformed-asks.ts";
import { NDF_AUTHS_MAX, unusedAuth } from "./ndf-auths.ts";
import { machineOwnService, nodeSwitchProblem, runtimeUpdate } from "./runtime-updates.ts";
import { SESSION_CONTAINERS_MAX } from "./session-containers.ts";
import { machineTerminals } from "./session-terminals.ts";
import { ownerName } from "./shared.ts";
import { machineStorage, storageAlert, storageSilence } from "./storage.ts";

// マシンと、その台数・接続の行

// 1 台が知らせる、使える機能の名前の数の上限。超えた分は残らず、その機能は無いものとして扱われる
export const RUNTIME_FEATURES_MAX = 64;

// 最後の要求の検証を通ったハートビートから、オンラインと数える長さ（machines.md の「設定の値」）
const ONLINE_WINDOW_MS = 600_000;
/** 最後のハートビートの時刻から、つながっているかを決める。API と、変化の印の時刻で決めるフロントが同じ長さで決める */
export const isMachineOnline = (lastHeartbeatAt: string | undefined, nowMs: number): boolean => lastHeartbeatAt !== undefined && nowMs - Date.parse(lastHeartbeatAt) <= ONLINE_WINDOW_MS;

// 置き場の一覧の長さの上限と、保存した量の日ごとの地図の長さの上限
export const PLACES_MAX = 32;
export const keyStorage = z.enum(["secure_enclave", "tpm", "file"]);
export const collectorState = z.enum(["running", "not_running", "docker_unavailable", "not_used"]);
export const machineState = z.enum(["pending", "online", "suspended", "deleted"]);
export const placeState = z.enum(["running", "stopped", "removed"]);

// PC の接続が切れていた間の 1 件
export const disconnection = z.strictObject({ from: utcDateTime, to: utcDateTime });

// 置き場（コンテナ）の 1 件
export const placeEntry = z.object({
  container_id: containerId,
  container_name: z.string().min(1).max(64).nullable(),
  state: placeState,
  last_seen_at: utcDateTime,
  removed_at: utcDateTime.optional(),
});
export type PlaceEntry = z.infer<typeof placeEntry>;

// セッションのコンテナを動かすための、マシンの Docker の状態（too_old は、ボリュームの一部だけをマウントできない 26 より前）。
// storage_reserving は、Docker は動いているが予備タンクを確かめる前で、コンテナを起こさない。docker_not_restarted は、満杯で止まった Docker を
// 決めた回数で起こせずに止めた（docs/nd-factory/disk-space.md の「予備タンク」「Docker が止まったときの復旧」）
export const containerHostState = z.enum(["ready", "docker_unavailable", "docker_too_old", "storage_reserving", "docker_not_restarted"]);
export type ContainerHostState = z.infer<typeof containerHostState>;

// 登録の token の要約値の組。使用中の値・送った未使用の値・退いた値（新しい順に最大 5 つ。machine-security.md の決定 163）
export const tokenDigests = z.object({
  current: sha256Hex,
  sent: sha256Hex.optional(),
  retired: z.array(sha256Hex).max(5),
});

// 同時実行の上限（#628。runner.md の「同時実行の上限」）。コンテナごとの既定は NDF の工程の定義の値と同じ 5、マシン全体の既定は 20 で、
// メモリの少ないマシンでは「Docker が使えるメモリ（GB） − 4」まで下げる。持ち主が決められる値の上限は、1 台のマシンに作れるコンテナの数に合わせる
export const CONTAINER_CONCURRENCY_DEFAULT = 5;
export const MACHINE_CONCURRENCY_DEFAULT = 20;
export const CONTAINER_CONCURRENCY_MAX = 64;
export const MACHINE_CONCURRENCY_MAX = 64;
// PC からの連絡が途絶える前に、nd ランタイムが送る理由
export const offlineReason = z.enum(["user_stopped", "sleep", "shutdown"]);
export type OfflineReason = z.infer<typeof offlineReason>;

// セッションに置けなかったプラグインと、置けなかったセッション（docs/nd-factory/plugins.md の「1 つを置くまで」）。名前・SHA・理由の組ごとに 1 件
export const unplacedPlugins = z.array(z.strictObject({ name: pluginName, commit_sha: commitSha, reason: z.enum(PLUGIN_UNPLACED_REASONS), session_ids: z.array(idOf("ses")).min(1).max(SESSION_CONTAINERS_MAX) })).max(PLUGINS_MAX);
export type UnplacedPlugins = z.infer<typeof unplacedPlugins>;
// 置けなかったもののうち、unplacedPlugins にも、API が渡す一覧にも、上限で載せなかった残りの数（#4027）。プラグインとセッションの組を、セッションごとに数える。見る人に見えるプロジェクトの分だけを足せるようにするため
export const unplacedPluginsRemaining = z.array(z.strictObject({ session_id: idOf("ses"), remaining: z.int().min(1) })).max(SESSION_CONTAINERS_MAX);
export type UnplacedPluginsRemaining = z.infer<typeof unplacedPluginsRemaining>;

// 1 つのマシンの値。版 1 は、すべてを 1 つの行に置く
const machineColumns = {
  user_id: idOf("usr"),
  machine_id: idOf("mch"),
  // 登録した時点の、持ち主の呼び名。最初のハートビートの応答に載せる
  owner_name: ownerName,
  name: z.string().min(1).max(64),
  fingerprint: z.string().min(1).max(128),
  key_storage: keyStorage.optional(),
  token_sha256: tokenDigests,
  server_nonce: z.string().min(1).max(64).optional(),
  recent_jtis: z.array(z.string().min(1).max(128)).max(450),
  state: machineState,
  suspended_at: utcDateTime.optional(),
  suspend_reason: z.enum(["token_reused", "owner_reported"]).optional(),
  deleted_at: utcDateTime.optional(),
  removal_kind: z.enum(["no_longer_used", "compromised", "owner_deleted"]).optional(),
  last_heartbeat_at: utcDateTime.optional(),
  // 近ごろ接続が切れていた間（古い順）。捌く期限から除くのに使う（#3606。triage-window.ts）。切れたことが無ければ無い
  disconnections: z.array(disconnection).max(DISCONNECTIONS_MAX).optional(),
  runtime_version: z.string().min(1).max(64).optional(),
  // 最後に知らせた、nd ランタイムが使える機能の名前。この項目ができる前の行には無い
  runtime_features: z.array(z.string().min(1).max(64)).max(RUNTIME_FEATURES_MAX).optional(),
  clock_skew_seconds: z.int().optional(),
  // nd ランタイムが、署名を検証できない応答を受けたと最後に報告した時刻
  response_unverified_at: utcDateTime.optional(),
  collector_state: collectorState.optional(),
  // 最後のハートビートの値（nd pause の間は真）
  paused: z.boolean().optional(),
  places: z.array(placeEntry).max(PLACES_MAX).optional(),
  // places は全部ではない。真の間は、places に無い置き場を、消えたのでなく分からないものとして扱う
  places_partial: z.boolean().optional(),
  // 最後に知らせた、セッションのコンテナを動かせるか（まだ知らせていなければ無い）
  containers: containerHostState.optional(),
  // 最後に知らせた、空いているメモリ（バイト。まだ知らせていなければ無い）
  free_memory_bytes: z.int().min(0).optional(),
  // 最後に届いたセッションのコンテナの一覧が、上限で切られて載せなかった残りの数。0 か無ければ、切られていない
  session_containers_remaining: z.int().min(0).optional(),
  // 最後に知らせた、PC 本体のストレージ（まだ知らせていなければ無い）。出来事は持たない
  storage: machineStorage.optional(),
  // 最後のハートビートの値。予備タンクを作れていないか、Docker を起こせずに止めている
  reserve_missing: z.boolean().optional(),
  // 最後のハートビートが送った、これから途絶える理由。次のハートビートで消える（null）
  offline_reason: offlineReason.nullable().optional(),
  // 今のストレージの通知と、最後の途絶えの知らせ（docs/nd-factory/disk-space.md の「知らせ方」）。知らせごとの記録は通知の行、確認の記録は storageRecordRow が持つ
  storage_alert: storageAlert.nullable().optional(),
  storage_silence: storageSilence.nullable().optional(),
  // 途絶えを見張る行（storageWatchRow）を置いてあるか
  storage_watched: z.boolean().optional(),
  // 最後のハートビートの値。PC 本体のストレージの空きを、決めた時間を過ぎても測れていない（#1902）。知らせない前の版では偽
  storage_unmeasured: z.boolean().optional(),
  // 使用するチーム。持ち主がまだ選んでいなければ無く、所属するすべてのチームを使用する。席を失ったチームが残っていてもよい（席は判定のたびに見る）
  enabled_team_ids: z.array(idOf("team")).optional(),
  // 同時実行の上限（#628）。コンテナごととマシン全体。持ち主が決めていなければ無く、nd ランタイムが既定を使う
  container_concurrency: z.int().min(1).max(CONTAINER_CONCURRENCY_MAX).optional(),
  machine_concurrency: z.int().min(1).max(MACHINE_CONCURRENCY_MAX).optional(),
  // 持ち主が選んだ、開発コンテナの会話の表示。最後に知らせた一覧に無いコンテナの分は、ハートビートのたびに落とす
  dev_container_requests: z.array(devContainerRequest).max(DEV_CONTAINERS_MAX).optional(),
  // 最後のハートビートの値。持ち主が PC で、開発コンテナの会話へのフロントからの送信と回答を許しているか（#794）。無ければ許していない
  dev_container_input: z.boolean().optional(),
  // 持ち主がこの PC では使わないと決めた認証（#896）。足りない認証に数えない。秘密の値ではない
  unused_auths: z.array(unusedAuth).max(NDF_AUTHS_MAX).optional(),
  // nd ランタイムを自動で更新するか（#700）。持ち主が決めていなければ無く、更新する
  runtime_auto_update: z.boolean().optional(),
  // 停止したときに、再開用のコピーを作るか（docs/nd-factory/session-move.md の「コピーを作る時」）。持ち主が決めていなければ無く、作る
  session_carry: z.boolean().optional(),
  // 最後の nd ランタイムの更新（#700）
  runtime_update: runtimeUpdate.optional(),
  // 最後のハートビートの値。同梱の Node.js へ移れていない理由（#2114）。移れているか、知らせない前の版では null
  node_switch_problem: nodeSwitchProblem.nullable().optional(),
  // 最後のハートビートの値。起動の設定を利用者が自分で管理している（#2202）。そうでないか、見分けない前の版では null
  own_service: machineOwnService.nullable().optional(),
  // 最後のハートビートの値。セッションに置けなかったプラグイン。無いか、知らせない前の版では null
  unplaced_plugins: unplacedPlugins.nullable().optional(),
  // 置けなかったもののうち、上限で載せなかった残りの数。無いか null なら、切られていない
  unplaced_plugins_remaining: unplacedPluginsRemaining.nullable().optional(),
  // 最後に読めた、形に合わない質問と検証依頼（#3490）。told は、オーガナイザーの会話へ知らせたか。知らせない前の版では無いか空
  malformed_asks: z.array(malformedAsk.extend({ told: z.boolean() })).optional(),
  // 最後のハートビートの値。ターミナルパネルのシェルの数。知らせない前の版では null
  terminals: machineTerminals.nullable().optional(),
  // PC から最後に届いた、休ませた印の写しと止める途中の進み・届いた時刻（pc-stop.md の「止めた印」）。正本は PC で、印の無いハートビートが届いたら消す
  // sessions_remaining は、写しの sessions を上限で切って載せなかった残りの数（#4047）。切っていなければ無い
  stop: z.strictObject({ mark: machineStopMark, progress: machineStopProgress.nullable(), received_at: utcDateTime, sessions_remaining: z.int().min(1).optional() }).optional(),
  // フロントから受けて、まだ PC が受けていない休ませる・戻す操作と、受けた時刻
  stop_wanted: z.strictObject({ order: machineStopOrder, at: utcDateTime }).optional(),
  // つながっている PC の切り離しの進み。切り離していなければ無い。変更の一覧と答えは detachChangesRow が持つ
  detach: machineDetach.optional(),
  // 今の分の頭（UTC のミリ秒）とその分に受けた要求の数
  rate_window_start: z.int().min(0).optional(),
  rate_window_count: z.int().min(0).optional(),
  // UTC の日付 YYYY-MM-DD から、その日に受けたチャンクの本文のバイト数への写像（31 個まで）
  stored_bytes_by_day: z.record(z.string().regex(/^\d{4}-\d{2}-\d{2}$/), z.int().min(0)).optional(),
  // セッションの状態の行のキー <コンテナの ID>#<ラッパーの ID> から、最後に書いた時刻のミリ秒への写像（256 個まで）
  status_keys: z.record(z.string().min(3).max(200), z.int().min(0)).optional(),
  // 本体の会話の行がどれも listed_container_id を持つ印。無い間は、会話の一覧を索引 listed-sessions で読まない（#2950）
  sessions_listed: z.literal(true).optional(),
  // 持ち主が席を持つチームのメンバーか、そのつないだ GitHub が変わるたびに 1 足す数（session-claude.md の「チームのメンバーの一覧」）。一度も変わっていなければ無く、0 と読む
  members_version: z.int().min(0).optional(),
  created_at: utcDateTime,
};
// マシン（USER#<持ち主> / MACHINE#<マシン>）。上書き。登録を解除しても行は残す。チームの ID は持たない
export const machineRow = overwriteRow(1, machineColumns);
export type MachineRow = z.infer<typeof machineRow>;
export const machineKey = (row: Pick<MachineRow, "user_id" | "machine_id">): RowKey => ({ pk: `USER#${row.user_id}`, sk: `MACHINE#${row.machine_id}` });

// マシンの数（USER#<持ち主> / MACHINE_COUNT）。登録を解除していないマシンの数。上書き
export const machineCountRow = overwriteRow(1, {
  user_id: idOf("usr"),
  active: z.int().min(0),
});
export type MachineCountRow = z.infer<typeof machineCountRow>;
export const machineCountKey = (row: MachineCountRow): RowKey => ({ pk: `USER#${row.user_id}`, sk: "MACHINE_COUNT" });

// WebSocket の接続（USER#<持ち主> / CONNECTION#<マシン>）。上書き。接続の最長の後に TTL
export const connectionRow = overwriteRow(1, {
  user_id: idOf("usr"),
  machine_id: idOf("mch"),
  connection_id: z.string().min(1).max(128),
  connected_at: utcDateTime,
  expire_at: expireAt,
});
export type ConnectionRow = z.infer<typeof connectionRow>;
export const connectionKey = (row: ConnectionRow): RowKey => ({ pk: `USER#${row.user_id}`, sk: `CONNECTION#${row.machine_id}` });

// 新しく作る行の書き手。新しい形へ移すまでは版 1 で作る（issues/3522/design.md の「保存済みの行を移す」）
export const machineCodec = rowCodec({ latest: { version: 1, schema: machineRow }, writeVersion: 1, keyOf: machineKey });
export const machineCountCodec = rowCodec({ latest: { version: 1, schema: machineCountRow }, writeVersion: 1, keyOf: machineCountKey });
export const connectionCodec = rowCodec({ latest: { version: 1, schema: connectionRow }, writeVersion: 1, keyOf: connectionKey });
