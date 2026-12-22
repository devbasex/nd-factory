import { z } from "zod";
import { cloudName } from "../cloud-federation.ts";
import { idOf } from "../ids.ts";
import { localSessionStatus } from "../local-session-status.ts";
import { NDF_SUPERVISOR_NAMES } from "../ndf-run.ts";
import { rowCodec } from "../row-codec.ts";
import { colorTheme, commitSha, conversationLanguage, githubRepo, repoDirectory, timeZone, utcDateTime } from "../values.ts";
import { expireAt, overwriteRow, type RowKey, sha256Hex, uuid, versionlessRow } from "./common.ts";
import { SECRET_CANDIDATES_MAX, secretCandidate, secretLocation } from "../secret-sources.ts";
import { secretDelivery, secretKind, secretName } from "./secrets.ts";
import { sessionCommands } from "../session-commands.ts";

// db-local の行（手元のマシン・接続・手元の会話・チャンク・末尾・状態・削除待ち・最終閲覧時刻）。
// 手元の会話に関わる行は、持ち主を持たず、マシンの ID だけで区切る（MACHINE#<マシン>）。ソートキーの区切りの「#」と重ならないよう、
// ラッパーの ID・コンテナの ID・エージェントの ID の形を縛る（docs/nd-factory/detail/machine-conversations.md の「会話が届くまで」）

// ラッパーの ID（セッションファイルの名前の元）
export const WRAPPER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const wrapperId = z.string().regex(WRAPPER_ID_PATTERN);

// コンテナの ID。セッションのコンテナか開発コンテナを指す。host は、PC のシェルの会話を扱っていた版（0.2 台までの nd ランタイム）が使った値なので受けない
export const HOST_CONTAINER_ID = "host";
export const CONTAINER_ID_PATTERN = /^(?!host$)[a-z0-9][a-z0-9_.-]{0,63}$/;
export const containerId = z.string().regex(CONTAINER_ID_PATTERN);
// nd ランタイムが作るセッションのコンテナの ID か。ほかの会話のコンテナは、利用者の開発コンテナ
export const isSessionContainer = (id: string): boolean => idOf("ses").safeParse(id).success;
// 会話へ、画面から送信と回答ができるか。開発コンテナの会話は、持ち主が PC で許したときだけ（dev-containers.md の「開発コンテナへの送信と回答」）。API の断りと、画面の要対応・件数・答える欄が使う
export const acceptsScreenInput = (machine: { readonly dev_container_input?: boolean | undefined }, containerId: string): boolean => isSessionContainer(containerId) || machine.dev_container_input === true;
// 保存した行のコンテナの ID。PC のシェルの会話の行（host）が期限で消えるまでは読めるようにする。形に合わない行にすると、行の移行が止まる。
// 最小の版を 0.3.0 に上げた反映から 30 日たったら containerId に戻し、apps/api の isPcConversation と一緒に HOST_CONTAINER_ID の除外を消す
const storedContainerId = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/);

// サブエージェントの会話のエージェントの ID（ソートキーの区切りの # と重ならない。Claude Code の今の ID は 17 字の英数字）
export const AGENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const agentId = z.string().regex(AGENT_ID_PATTERN);

// 会話ログの ID（絶対パスの SHA-256 の先頭 16 字の 16 進と、世代の番号を - でつないだ文字列）
export const FILE_ID_PATTERN = /^[0-9a-f]{16}-\d{1,9}$/;
export const fileId = z.string().regex(FILE_ID_PATTERN);

// 開いている問い（AskUserQuestion）の ID（問いの中身の要約値 32 字と、問いが開いた時刻のミリ秒を - でつないだ文字列。local-question.ts）。
// 時刻は、同じ会話で同じ中身の問いがもう一度出たときに見分けるために付ける
export const QUESTION_ID_PATTERN = /^[0-9a-f]{32}-\d{1,16}$/;
export const questionId = z.string().regex(QUESTION_ID_PATTERN);
// 1 つの会話で同時に開いている問いの数の上限
export const OPEN_QUESTIONS_MAX = 16;
// 問いごとの答えの文。問いの並びの順（AskUserQuestion の問いは 1 回に 4 つまで）。複数選択の答えは、画面がコンマでつなぐ
// 答えの文 1 つの長さの上限（字）。画面の文の欄も、この値で切る
export const INPUT_ANSWER_MAX = 4_000;
export const inputAnswers = z.array(z.string().min(1).max(INPUT_ANSWER_MAX)).max(4);
export const questionAnswers = inputAnswers.min(1);

// 1 つの要求で送るチャンクの数と、復号した本文の合計の上限
export const BATCH_MAX_CHUNKS = 16;
export const BATCH_BODY_LIMIT = 1_048_576;
// 消したコンテナのディレクトリを消すまでの日数
export const SWEEP_AFTER_DAYS = 30;

// 置き場の一覧の長さの上限と、保存した量の日ごとの地図の長さの上限
export const PLACES_MAX = 32;
export const STORED_DAYS_MAX = 31;
// マシンの行の status_keys に持つ、セッションの状態の行のキーの数の上限。満ちたら最も前に書いたキーから入れ替える
export const LOCAL_STATUS_ROWS_MAX = 256;

// 会話の役。organizer は人が話す会話、conductor は Issue の実行、butler は依頼を捌く専用の会話（docs/nd-factory/detail/decisions.md の「バトラーに替える」）。
// butler は人が話す会話に数えず、会話の一覧に出さない
export const localRole = z.enum(["organizer", "conductor", "butler"]);
export type LocalRole = z.infer<typeof localRole>;
/** 会話の一覧に出す会話か。バトラーの会話は出さない（中身はターミナルの接続で見る） */
export const isListedConversation = (row: { readonly role: LocalRole }): boolean => row.role !== "butler";
export const keyStorage = z.enum(["secure_enclave", "tpm", "file"]);
export const collectorState = z.enum(["running", "not_running", "docker_unavailable", "not_used"]);
export const machineState = z.enum(["pending", "online", "suspended", "deleted"]);
export const placeState = z.enum(["running", "stopped", "removed"]);
export const gapReason = z.enum(["missing", "paused"]);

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

// nd ランタイムの更新（#700。runtime-update.md の「フロントからの更新」）の段階。requested は持ち主が画面で求めてまだ PC が始めていない、
// fetching は取得・verifying は確認・replacing は入れ替え・restarting は起き直しと再接続、succeeded と failed は終わり
export const runtimeUpdatePhase = z.enum(["requested", "fetching", "verifying", "replacing", "restarting", "succeeded", "failed"]);
export type RuntimeUpdatePhase = z.infer<typeof runtimeUpdatePhase>;
// 更新できなかった理由。fetch_failed は取得できない、signature_invalid と digest_mismatch は確かめられず入れなかった、
// node_missing は常駐サービスの使う node が無い、start_failed は新しい版が動かず入れ替えなかった、replace_failed はファイルを置けない、
// rolled_back は入れ替えた後に起きられず前の版へ戻した、not_installed は決まった場所に置かれた nd ランタイムで動いていない
export const runtimeUpdateProblem = z.enum(["fetch_failed", "signature_invalid", "digest_mismatch", "node_missing", "start_failed", "replace_failed", "rolled_back", "not_installed"]);
export type RuntimeUpdateProblem = z.infer<typeof runtimeUpdateProblem>;
// version は入れる（入れた）版。started_at はこの更新を始めた時刻、at は段階が最後に変わった時刻
export const runtimeUpdate = z.object({
  phase: runtimeUpdatePhase,
  version: z.string().min(1).max(64),
  problem: runtimeUpdateProblem.optional(),
  started_at: utcDateTime,
  at: utcDateTime,
});
export type RuntimeUpdate = z.infer<typeof runtimeUpdate>;

// 利用者の開発コンテナ（docs/nd-factory/detail/dev-containers.md）。nd ランタイムが、自分のものと確かめ、中に Claude Code があるものだけを送る。
// フォルダのパスと環境変数は持たない
export const DEV_CONTAINERS_MAX = 64;
export const DEV_CONTAINER_NAME_MAX = 128;
// not_installed まだ会話を集めていない・shown 会話を集めている・install_failed 会話を集めるための設置に失敗し、試し直している・node_missing Node.js 24 以降が無い・read_only 中に書き込めない・stopped 止まっている
export const devContainerState = z.enum(["not_installed", "shown", "install_failed", "node_missing", "read_only", "stopped"]);
const devContainerName = z.string().min(1).max(DEV_CONTAINER_NAME_MAX);
export const devContainer = z.strictObject({
  // Docker のコンテナの ID
  docker_container_id: sha256Hex,
  name: devContainerName,
  // 何から作ったか。compose はプロジェクトの名前、devcontainer はフォルダの名前（パスでない）。どちらでもなければ null
  source: z.strictObject({ kind: z.enum(["compose", "devcontainer"]), name: devContainerName }).nullable(),
  state: devContainerState,
  // 中の会話のコンテナの ID。画面から表示を始め、nd ランタイムが設置しているものだけが持つ（前の手順で設置したものには無い）
  container_id: containerId.optional(),
});
export type DevContainer = z.infer<typeof devContainer>;

// 持ち主が画面で選んだ、開発コンテナの会話の表示（#793）。マシンの行に、選んだ順に持つ。作り直した後のコンテナへの引き継ぎは nd ランタイムが行う
export const devContainerRequest = z.strictObject({ docker_container_id: sha256Hex, show: z.boolean(), requested_at: utcDateTime });
export type DevContainerRequest = z.infer<typeof devContainerRequest>;

// NDF の認証の種類。github・codex・kiro はデバイスの形で、画面に URL とコードを出すだけ。claude は、画面から認証コードの暗号文を戻す
export const ndfAuthKind = z.enum(["github", "claude", "codex", "kiro"]);
export type NdfAuthKind = z.infer<typeof ndfAuthKind>;
// 利用者が付けた Claude アカウントの名前。NDF の決まり（英小文字・数字・- と _ の 32 字まで）に合わせ、引数に渡すので - で始まるものを断つ
export const ndfAccountName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/);
// 1 台のマシンが持つ認証と、その印の数の上限
export const NDF_AUTHS_MAX = 32;
// 持ち主が「この PC では使わない」と決められる認証の種類（#896）。GitHub は、無いとセッションを始められないので入れない
export const unusableAuthKind = ndfAuthKind.exclude(["github"]);
// 使わないと決めた認証 1 つ。名前は Claude アカウントだけが持つ
export const unusedAuth = z.strictObject({ kind: unusableAuthKind, name: ndfAccountName.nullable() });
export type UnusedAuth = z.infer<typeof unusedAuth>;

// PC 本体のストレージ（docs/nd-factory/disk-space.md）。nd ランタイムが 5 分ごとに測った最新の値を、ハートビートで送る。
// 段階は後ろほど悪い。理由は注意に入った条件（空き・見込み・内訳の急な増え方）。測る場所の種類は「測るファイルシステム」の表の行
export const STORAGE_STAGES = ["normal", "attention", "throttle", "stop"] as const;
export const storageStage = z.enum(STORAGE_STAGES);
export type StorageStage = z.infer<typeof storageStage>;
export const storageReason = z.enum(["free", "forecast", "growth"]);
export const storageTargetKind = z.enum(["docker_desktop_mac", "docker_desktop_linux", "docker_desktop_wsl", "docker_engine_linux", "docker_engine_wsl", "other"]);
// 内訳の上位の数と、内訳の名前の長さの上限（`session:<セッションの ID>:work` など）
export const STORAGE_TOP_MAX = 5;
export const storageItem = z.strictObject({ name: z.string().min(1).max(100), bytes: z.int().min(0) });
export const machineStorage = z.strictObject({
  stage: storageStage,
  reasons: z.array(storageReason).max(storageReason.options.length),
  kind: storageTargetKind,
  // 推定（Docker のデータの置き場が分からず、利用者のホームを測った）・WSL2 で Windows のドライブを測れない
  estimated: z.literal(true).optional(),
  windows_drive_unreadable: z.literal(true).optional(),
  free_bytes: z.int().min(0),
  total_bytes: z.int().min(0),
  // 仮想ディスクのファイルの実際の使用量。仮想ディスクの無い環境と、読めないときは無い
  vdisk_bytes: z.int().min(0).optional(),
  // 停止の下限に届くまでの見込み（秒）。減っていない・2 時間に満たないときは null
  forecast_seconds: z.int().min(0).nullable(),
  // 最後に測った内訳の、大きい順の上位。まだ測っていなければ空
  top: z.array(storageItem).max(STORAGE_TOP_MAX),
  measured_at: utcDateTime,
});
export type MachineStorage = z.infer<typeof machineStorage>;

// ストレージの通知（docs/nd-factory/disk-space.md の「知らせ方」）。段階は後ろほど悪い。reserve_missing は予備タンクが無い。
// notified_at は最後に知らせた時刻、acknowledged_at は利用者が確認した時刻（段階が上がれば null に戻す）、normal_since は平常に戻ってからの時刻（平常でなければ null）
export const STORAGE_ALERT_LEVELS = ["attention", "throttle", "stop", "reserve_missing"] as const;
export const storageAlertLevel = z.enum(STORAGE_ALERT_LEVELS);
export type StorageAlertLevel = z.infer<typeof storageAlertLevel>;
export const storageAlert = z.object({ level: storageAlertLevel, notified_at: utcDateTime, acknowledged_at: utcDateTime.nullable(), normal_since: utcDateTime.nullable() });
export type StorageAlert = z.infer<typeof storageAlert>;
// PC からの連絡が途絶える前に、nd ランタイムが送る理由
export const offlineReason = z.enum(["user_stopped", "sleep", "shutdown"]);
export type OfflineReason = z.infer<typeof offlineReason>;
// 途絶えの知らせ。since は最後のハートビートの時刻。つながり直したら ended_at と、届いた推移から分かった理由を入れる（後ろほど確か）
export const STORAGE_SILENCE_CAUSES = ["unknown", "connection", "sleep", "storage"] as const;
export const storageSilenceCause = z.enum(STORAGE_SILENCE_CAUSES);
export type StorageSilenceCause = z.infer<typeof storageSilenceCause>;
export const storageSilence = z.object({ since: utcDateTime, notified_at: utcDateTime, ended_at: utcDateTime.nullable(), cause: storageSilenceCause, acknowledged_at: utcDateTime.nullable() });
export type StorageSilence = z.infer<typeof storageSilence>;

// 推移の記録のうち、nd ランタイムがハートビートで送る行。sample はサーバーに届かない間の空きだけを送る（つながっている間は storage の最新の値で足りる）。
// どれも量・時刻・決まった語だけを持つ
const logAt = { at: utcDateTime };
export const STORAGE_LOG_MAX = 300;
// 知らせの種類。silent は連絡の途絶え、was_full は途絶えの理由がストレージ不足と分かった知らせ、docker_stopped は PC の OS の通知だけが使う。
// docker_settings_blocked は、macOS が Docker Desktop の設定を読む許可を利用者に求めている（#1907）
export const storageNoticeKind = z.enum([...STORAGE_ALERT_LEVELS, "silent", "was_full", "docker_stopped", "docker_settings_blocked"]);
export type StorageNoticeKind = z.infer<typeof storageNoticeKind>;
// PC の OS の通知の結果。shown は OS の通知に出した、terminal は代わりにログインした端末へ書いた、unavailable は出す方法が無い、failed は打ったが失敗した
export const osNoticeResult = z.enum(["shown", "terminal", "unavailable", "failed"]);
export type OsNoticeResult = z.infer<typeof osNoticeResult>;
export const storageLogLine = z.discriminatedUnion("type", [
  z.object({ type: z.literal("sample"), ...logAt, free_bytes: z.int().min(0), total_bytes: z.int().min(0), stage: storageStage }),
  z.object({ type: z.literal("stage"), ...logAt, from: storageStage, to: storageStage, reasons: z.array(storageReason).max(storageReason.options.length), free_bytes: z.int().min(0) }),
  // 判断の要らない片付けの 1 回。消したテスト用コンテナの数と、片付けられなかったセッションの数
  z.object({ type: z.literal("cleaned"), ...logAt, sessions: z.int().min(0), test_containers: z.int().min(0), failed: z.int().min(0) }),
  z.object({ type: z.literal("os_notice"), ...logAt, notice: storageNoticeKind, result: osNoticeResult }),
  // 時計の飛びから分かった、スリープしていた間（from から at まで）
  z.object({ type: z.literal("asleep"), ...logAt, from: utcDateTime }),
]);
export type StorageLogLine = z.infer<typeof storageLogLine>;

// 行を作った時点の、持ち主の呼び名（上限は利用者の行の display_name と同じ）。マシンの API の関数は利用者のテーブルを読めないので、
// 人の操作を受ける api-fn が残す（#944）。後から変えても書き換えない。呼び名の無い人の行と、前に書いた行には無い
const ownerName = z.string().min(1).max(32).optional();

// 1 台のマシンに作れるセッションのコンテナの数の上限
export const SESSION_CONTAINERS_MAX = 64;
// 利用者が PC を休ませた印（pc-stop.md の「止めた印」）。正本は PC の状態ディレクトリの stop.json で、ハートビートには同じ形の写しを載せる。
// kind は休ませる・終了する・切り離す、generation は印を書き換えるたびに 1 つ進める世代、from はどこから止めたか、sessions はこの操作で止めたセッション（戻すときに起こすのはこれだけ）、
// phase は止めている途中・止め終えた・戻している途中（starting。サーバーが sessions の再開を受けるまで）、left は止まったと確かめられなかったコンテナの名前。
// 操作せずに止まった（突然の停止・Docker の終了・OS の終了）後の再開も、from が os の starting で頼む。broken は、起こす前の確かめで壊れたリポジトリが見つかり、起こさないセッション（写しだけが持つ）
const MACHINE_STOP_LEFT_MAX = SESSION_CONTAINERS_MAX + 1;
/** 壊れたリポジトリの一覧の上限と、作業場所からの相対の場所の長さの上限 */
export const BROKEN_REPOSITORIES_MAX = 16;
export const BROKEN_REPOSITORY_NAME_MAX = 200;
const brokenSession = z.strictObject({ session_id: idOf("ses"), repositories: z.array(z.string().min(1).max(BROKEN_REPOSITORY_NAME_MAX)).min(1).max(BROKEN_REPOSITORIES_MAX) });
export const machineStopMark = z.strictObject({
  kind: z.enum(["rest", "quit", "detach"]),
  generation: z.int().min(1),
  stopped_at: utcDateTime,
  from: z.enum(["front", "pc", "os"]),
  sessions: z.array(idOf("ses")).max(SESSION_CONTAINERS_MAX),
  phase: z.enum(["stopping", "stopped", "starting"]),
  left: z.array(z.string().min(1).max(128)).max(MACHINE_STOP_LEFT_MAX),
  broken: z.array(brokenSession).max(SESSION_CONTAINERS_MAX).optional(),
});
export type MachineStopMark = z.infer<typeof machineStopMark>;
// 止める途中の進み（pc-stop.md の「安全に止める順」）。step は支度の段階、git は終わるのを待っている Git のコマンド（引数は秘密を含みうるので、サブコマンドまで）、
// commits は止め始めに数えた push していないコミットの数（まだか、数えられなければ null）。failed は、最後に受けた操作を終えられなかった（Docker を呼べないなど）
export const machineStopStep = z.enum(["settle", "handoff", "push", "stop"]);
export const machineStopProgress = z.strictObject({
  sessions: z
    .array(z.strictObject({ session_id: idOf("ses"), step: machineStopStep, git: z.string().regex(/^git( [a-z][a-z0-9-]{0,39})?$/).nullable(), commits: z.int().min(0).nullable() }))
    .max(SESSION_CONTAINERS_MAX),
  failed: z.boolean(),
});
export type MachineStopProgress = z.infer<typeof machineStopProgress>;
// フロントから受けた操作。rest は休ませる（force は今すぐ止める）、start は戻す。start は、押したときに見えていた印の世代（generation）を持ち、PC の印と同じときだけ行う
export const machineStopOrder = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("rest"), order_id: uuid, force: z.boolean() }),
  z.strictObject({ kind: z.literal("start"), order_id: uuid, generation: z.int().min(1) }),
]);
export type MachineStopOrder = z.infer<typeof machineStopOrder>;

// マシン（USER#<持ち主> / MACHINE#<マシン>）。上書き。登録を解除しても行は残す。チームの ID は持たない
export const machineRow = overwriteRow(1, {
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
  runtime_version: z.string().min(1).max(64).optional(),
  // 最後に知らせた、nd ランタイムが使える機能の名前。この項目ができる前の行には無い
  runtime_features: z.array(z.string().min(1).max(64)).max(32).optional(),
  clock_skew_seconds: z.int().optional(),
  // nd ランタイムが、署名を検証できない応答を受けたと最後に報告した時刻
  response_unverified_at: utcDateTime.optional(),
  collector_state: collectorState.optional(),
  // 最後のハートビートの値（nd pause の間は真）
  paused: z.boolean().optional(),
  places: z.array(placeEntry).max(PLACES_MAX).optional(),
  // 最後に知らせた、セッションのコンテナを動かせるか（まだ知らせていなければ無い）
  containers: containerHostState.optional(),
  // 最後に知らせた、空いているメモリ（バイト。まだ知らせていなければ無い）
  free_memory_bytes: z.int().min(0).optional(),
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
  // 最後に知らせた、macOS の許可が無く Docker Desktop の設定を読めていないか（#1907）。まだ知らせていなければ無い
  docker_settings_blocked: z.boolean().optional(),
  // 使用するチーム。持ち主がまだ選んでいなければ無く、所属するすべてのチームを使用する。席を失ったチームが残っていてもよい（席は判定のたびに見る）
  enabled_team_ids: z.array(idOf("team")).optional(),
  // 同時実行の上限（#628）。コンテナごととマシン全体。持ち主が決めていなければ無く、nd ランタイムが既定を使う
  container_concurrency: z.int().min(1).max(CONTAINER_CONCURRENCY_MAX).optional(),
  machine_concurrency: z.int().min(1).max(MACHINE_CONCURRENCY_MAX).optional(),
  // 持ち主が選んだ、開発コンテナの会話の表示。最後に知らせた一覧に無いコンテナの分は、ハートビートのたびに落とす
  dev_container_requests: z.array(devContainerRequest).max(DEV_CONTAINERS_MAX).optional(),
  // 最後のハートビートの値。持ち主が PC で、開発コンテナの会話への画面からの送信と回答を許しているか（#794）。無ければ許していない
  dev_container_input: z.boolean().optional(),
  // 持ち主がこの PC では使わないと決めた認証（#896）。足りない認証に数えない。秘密の値ではない
  unused_auths: z.array(unusedAuth).max(NDF_AUTHS_MAX).optional(),
  // nd ランタイムを自動で更新するか（#700）。持ち主が決めていなければ無く、更新する
  runtime_auto_update: z.boolean().optional(),
  // 最後の nd ランタイムの更新（#700）
  runtime_update: runtimeUpdate.optional(),
  // PC から最後に届いた、休ませた印の写しと止める途中の進み・届いた時刻（pc-stop.md の「止めた印」）。正本は PC で、印の無いハートビートが届いたら消す
  stop: z.strictObject({ mark: machineStopMark, progress: machineStopProgress.nullable(), received_at: utcDateTime }).optional(),
  // フロントから受けて、まだ PC が受けていない休ませる・戻す操作と、受けた時刻
  stop_wanted: z.strictObject({ order: machineStopOrder, at: utcDateTime }).optional(),
  // 今の分の頭（UTC のミリ秒）とその分に受けた要求の数
  rate_window_start: z.int().min(0).optional(),
  rate_window_count: z.int().min(0).optional(),
  // UTC の日付 YYYY-MM-DD から、その日に受けたチャンクの本文のバイト数への写像（31 個まで）
  stored_bytes_by_day: z.record(z.string().regex(/^\d{4}-\d{2}-\d{2}$/), z.int().min(0)).optional(),
  // セッションの状態の行のキー <コンテナの ID>#<ラッパーの ID> から、最後に書いた時刻のミリ秒への写像（256 個まで）
  status_keys: z.record(z.string().min(3).max(200), z.int().min(0)).optional(),
  created_at: utcDateTime,
});
export type MachineRow = z.infer<typeof machineRow>;
export const machineKey = (row: MachineRow): RowKey => ({ pk: `USER#${row.user_id}`, sk: `MACHINE#${row.machine_id}` });

// マシンの数（USER#<持ち主> / MACHINE_COUNT）。登録を解除していないマシンの数。上書き
export const machineCountRow = overwriteRow(1, {
  user_id: idOf("usr"),
  active: z.int().min(0),
});
export type MachineCountRow = z.infer<typeof machineCountRow>;
export const machineCountKey = (row: MachineCountRow): RowKey => ({ pk: `USER#${row.user_id}`, sk: "MACHINE_COUNT" });

// 短いセッション ID（session-containers.md の「短いセッション ID」）。持ち主ごとの連番で、画面と会話では S<番号> と書く。
// 一度付けたら変えず、削除したセッションの番号も使い回さない
export const SESSION_NUMBER_MAX = 999_999_999;
export const sessionNumber = z.int().min(1).max(SESSION_NUMBER_MAX);
export const SHORT_SESSION_ID_PATTERN = /^[Ss]([1-9]\d{0,8})$/;
/** 短いセッション ID の書き方（S12） */
export const shortSessionId = (n: number): string => `S${n}`;
/** 書かれた文字が短いセッション ID なら番号、違えば null。小文字の s も受ける */
export function parseShortSessionId(text: string): number | null {
  const found = SHORT_SESSION_ID_PATTERN.exec(text.trim());
  return found === null ? null : Number(found[1]);
}

// 短いセッション ID の採番（USER#<持ち主> / SESSION_NUMBER）。last は最後に付けた番号。減らさないので、削除したセッションの番号を使い回さない。上書き
export const sessionNumberRow = overwriteRow(1, {
  user_id: idOf("usr"),
  last: z.int().min(0).max(SESSION_NUMBER_MAX),
});
export type SessionNumberRow = z.infer<typeof sessionNumberRow>;
export const sessionNumberKey = (row: Pick<SessionNumberRow, "user_id">): RowKey => ({ pk: `USER#${row.user_id}`, sk: "SESSION_NUMBER" });

// コマンド 1 つの登録（USER#<持ち主> / REGISTRATION#<マシン>）。上書き。画面が作り、期限の後に TTL で消える（machines.md の「コマンド 1 つの登録」）。
// マシンの ID は作るときに決め、登録が終わればその ID でマシンの行を作る（更新では今のマシンの ID を existing_machine_id に持つ）。
// 状態: 待っている waiting → 見つかった found → 登録した confirmed・更新した updated。断った declined・確認コードを 3 回違えた failed で閉じる。
// 登録コードと確認コードは要約値だけを持つ
export const registrationState = z.enum(["waiting", "found", "confirmed", "updated", "declined", "failed"]);
export type RegistrationState = z.infer<typeof registrationState>;
// 登録するマシンの OS（画面が案内を変える）
export const machineOs = z.enum(["macos", "linux", "wsl"]);
export type MachineOs = z.infer<typeof machineOs>;
// 確認コードを違えてよい回数
export const CONFIRM_ATTEMPTS_MAX = 3;
export const registrationRow = overwriteRow(1, {
  user_id: idOf("usr"),
  machine_id: idOf("mch"),
  code_sha256: sha256Hex,
  confirm_sha256: sha256Hex,
  state: registrationState,
  // 登録コードを作った時点の、持ち主の呼び名
  owner_name: ownerName,
  // 見つかった後の値。端末キーのフィンガープリント・マシンの名前・OS
  fingerprint: z.string().min(1).max(128).optional(),
  name: z.string().min(1).max(64).optional(),
  os: machineOs.optional(),
  // 登録済みのマシンで打ったときの、そのマシンの ID
  existing_machine_id: idOf("mch").optional(),
  failed_attempts: z.int().min(0).max(CONFIRM_ATTEMPTS_MAX),
  expires_at: utcDateTime,
  created_at: utcDateTime,
  expire_at: expireAt,
});
export type RegistrationRow = z.infer<typeof registrationRow>;
export const registrationKey = (row: Pick<RegistrationRow, "user_id" | "machine_id">): RowKey => ({ pk: `USER#${row.user_id}`, sk: `REGISTRATION#${row.machine_id}` });

// 止めたキー（MACHINEKEY#<フィンガープリント> / RETIRED）。作った後に書き換えず、消さない。すべての利用者のマシンで 1 つのキーに 1 行。
// だれの・いつの・なぜの止めたキーかは、持ち主を消した後も残る行なので持たない（machine-security.md の「止めたキー」）
export const retiredKeyRow = versionlessRow(1, {
  fingerprint: z.string().min(1).max(128),
});
export type RetiredKeyRow = z.infer<typeof retiredKeyRow>;
export const retiredKeyKey = (row: Pick<RetiredKeyRow, "fingerprint">): RowKey => ({ pk: `MACHINEKEY#${row.fingerprint}`, sk: "RETIRED" });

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

// 相手のサービスの画面で認可する URL と、その画面に入れるコード
export const authUrl = z.string().max(2_000).regex(/^https:\/\/\S+$/);
export const authUserCode = z.string().regex(/^[A-Za-z0-9-]{1,32}$/);

// 手元の会話の行のソートキーの部分。本体は SESSION#<コンテナの ID>#<ラッパーの ID>、
// サブエージェントの会話は本体の後ろに #SUB#<エージェントの ID> を付ける（本体の行と本体のチャンクの行の後ろに並ぶ）
type SessionPart = { readonly container_id: string; readonly session_id: string; readonly agent_id?: string | undefined };

function sessionSort(row: SessionPart): string {
  const base = `SESSION#${row.container_id}#${row.session_id}`;
  return row.agent_id === undefined ? base : `${base}#SUB#${row.agent_id}`;
}

// 会話の状態（machine-conversations.md の「会話の状態」）。asking は返事待ち、working は作業中、waiting は指示待ち、ended は終わった。
// at は、マシンがその状態だと最後に確かめた時刻（ended は、終わったと分かった時刻）
export const localSessionStateKind = z.enum(["asking", "working", "waiting", "ended"]);
export type LocalSessionStateKind = z.infer<typeof localSessionStateKind>;
// terminal_waiting は、端末が選択画面（Claude Code のお知らせ・許可の確認など）の答えを待っている印。画面からは答えられない
// browser_approval は、会話のコマンド（gh auth refresh など）が待っている、ブラウザーでの承認。承認されるか期限が切れると載らなくなる
export const browserApproval = z.strictObject({
  // 待っているコマンド（引数の値は載せない）
  command: z.string().min(1).max(64),
  url: authUrl,
  code: authUserCode,
  expires_at: utcDateTime,
  // コマンドが始まった時刻。送らない版の nd ランタイムの会話には無い
  since: utcDateTime.optional(),
});
export type BrowserApproval = z.infer<typeof browserApproval>;
// since は、作業中の会話が今の作業を始めた時刻。background は、会話が最後に応答を終えたときに残っていた裏の作業（背景のコマンドなど）の数と、
// そのうち最も早く見つけた時刻で、指示待ちの会話だけが持つ。どちらも、送らない版の nd ランタイムの会話には無い
export const localSessionStateShape = {
  kind: localSessionStateKind,
  at: utcDateTime,
  terminal_waiting: z.literal(true).optional(),
  // nd ランタイムが、選択画面を初めて見つけた時刻。送らない版の nd ランタイムの会話には無い
  terminal_waiting_since: utcDateTime.optional(),
  browser_approval: browserApproval.optional(),
  since: utcDateTime.optional(),
  background: z.strictObject({ count: z.int().min(1), since: utcDateTime }).optional(),
};

// 手元の会話（MACHINE#<マシン> / SESSION#…）。上書き。files は会話ログの ID ごとの送り済みの位置（最大 32 個）
const sessionFile = z.object({
  next_offset: z.int().min(0),
  last: z.object({ offset: z.int().min(0), length: z.int().min(1), sha256: sha256Hex }).optional(),
  last_at: utcDateTime,
});

export const localSessionRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  container_id: storedContainerId,
  container_name: z.string().min(1).max(64).optional(),
  session_id: wrapperId,
  agent_id: agentId.optional(),
  parent_file_id: fileId.optional(),
  tool_use_id: z.string().min(1).max(128).optional(),
  name: z.string().max(128),
  role: localRole,
  started_at: utcDateTime,
  ndf_version: z.string().min(1).max(32).optional(),
  // 会話ログは 32 個まで（個数の上限は書き手が守る。JSON Schema に出る形は refinement を使わない）
  files: z.record(fileId, sessionFile),
  // 次に振る連番の下限（行を作った時刻のミリ秒の値から始める）
  next_seq: z.int().min(0),
  last_chunk_at: utcDateTime.optional(),
  // 最後のハートビートで開いていた問い
  open_questions: z.array(questionId).max(OPEN_QUESTIONS_MAX).optional(),
  // 最後のハートビートで知らせた会話の状態。状態を送らない版の nd ランタイムの会話と、プロセスの分からない会話には無い
  state: z.object(localSessionStateShape).optional(),
  // 中継が、同じセッションの中で新しい会話へ切り替えたときの、前の会話の ID（local-conversation.md の「続きの会話」）。つなぎはここにだけ持つ
  continues: wrapperId.optional(),
  // 会話で使える命令（session-commands.ts）。nd ランタイムが変わったときだけ送り、最新の 1 つを残す。送らない版の nd ランタイムの会話には無い
  commands: sessionCommands.optional(),
  expire_at: expireAt,
});
export type LocalSessionRow = z.infer<typeof localSessionRow>;

/** 今の会話を選ぶのに見る会話の値。画面の一覧の行（state は null になりうる）と、サーバーの会話の行の両方が当たる */
type ConversationFacts = { readonly started_at: string; readonly state?: { readonly kind: LocalSessionStateKind } | null | undefined };

/**
 * セッションのコンテナの今の会話（local-conversation.md の「セッションの一覧」）。渡すのは、そのコンテナの人が話す会話（オーガナイザーの本体）だけにする。
 * 終わっていない会話があればその中で最も新しく始まったもの、すべて終わっていれば最も新しく始まったものにする。
 * 状態の届いていない会話（前の版の nd ランタイム）は、終わったと分からないので終わっていない方に数える。画面とサーバーで同じ決め方を使う（#1462）
 */
export function currentConversationOf<T extends ConversationFacts>(rows: readonly T[]): T | null {
  const newest = (candidates: readonly T[]): T | null =>
    candidates.reduce<T | null>((last, row) => (last === null || Date.parse(row.started_at) > Date.parse(last.started_at) ? row : last), null);
  return newest(rows.filter((row) => row.state?.kind !== "ended")) ?? newest(rows);
}
export const localSessionKey = (row: Pick<LocalSessionRow, "machine_id" | "container_id" | "session_id" | "agent_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: sessionSort(row) });

// チャンクの連番の桁（受けた時刻のミリ秒の値が入る）
export const CHUNK_SEQ_DIGITS = 16;

export function chunkSeqKey(seq: number): string {
  if (!Number.isInteger(seq) || seq < 0 || String(seq).length > CHUNK_SEQ_DIGITS) throw new RangeError(`連番は 0 以上 ${CHUNK_SEQ_DIGITS} 桁までの整数: ${seq}`);
  return String(seq).padStart(CHUNK_SEQ_DIGITS, "0");
}

// チャンク（MACHINE#<マシン> / <手元の会話の行のソートキー>#CHUNK#<連番>）。作った後に書き換えない。本文から作った値を持たない。
// 本文（body）は Binary で、欠落範囲のマーカー（gap）では持たない
export const chunkRow = versionlessRow(1, {
  machine_id: idOf("mch"),
  container_id: storedContainerId,
  session_id: wrapperId,
  agent_id: agentId.optional(),
  seq: z.int().min(0),
  file_id: fileId,
  offset: z.int().min(0),
  length: z.int().min(1),
  // 欠落範囲のマーカーでは空の文字列
  sha256: z.union([sha256Hex, z.literal("")]),
  read_at: utcDateTime,
  received_at: utcDateTime,
  gap: z.boolean(),
  gap_reason: gapReason.optional(),
  body: z.instanceof(Uint8Array).optional(),
  expire_at: expireAt,
});
export type ChunkRow = z.infer<typeof chunkRow>;
export const chunkKey = (row: ChunkRow): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `${sessionSort(row)}#CHUNK#${chunkSeqKey(row.seq)}` });

// 末尾（MACHINE#<マシン> / TAIL#<コンテナの ID>#<ラッパーの ID>#<会話ログの ID>）。手元の会話の行と TTL を分けるため別の行にする。上書き
export const tailRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  container_id: storedContainerId,
  session_id: wrapperId,
  file_id: fileId,
  // 次のオフセットの直前の最大 4,096 バイト
  tail: z.instanceof(Uint8Array),
  tail_since: utcDateTime,
  expire_at: expireAt,
});
export type TailRow = z.infer<typeof tailRow>;
export const tailKey = (row: TailRow): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `TAIL#${row.container_id}#${row.session_id}#${row.file_id}` });

// セッションの状態（MACHINE#<マシン> / STATUS#<コンテナの ID>#<ラッパーの ID>）。上書き
export const statusRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  container_id: storedContainerId,
  session_id: wrapperId,
  status: localSessionStatus,
  received_at: utcDateTime,
  expire_at: expireAt,
});
export type StatusRow = z.infer<typeof statusRow>;
export const statusKey = (row: StatusRow): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `STATUS#${row.container_id}#${row.session_id}` });

// 0.4.3 までの nd ランタイムが書かせた、PC で直に動かした ndf run の一覧（MACHINE#<マシン> / RUNS）。もう読み書きしない。
// 行の移行が知らない行として止まらないよう、最小の版を 0.3.0 に上げた反映から 30 日たち、行が期限で消えるまで残す
export const runsRow = overwriteRow(1, { machine_id: idOf("mch"), runs: z.array(z.unknown()), expire_at: expireAt });
export type RunsRow = z.infer<typeof runsRow>;
export const runsKey = (row: Pick<RunsRow, "machine_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: "RUNS" });

// 手元の入力（MACHINE#<マシン> / INPUT#<入力の ID>）。画面から送った、問いへの答えか会話の文。上書き。作ってから 24 時間で TTL。
// 状態: 渡す前 pending → 渡し始めた claimed → 渡した delivered・渡せなかった failed。渡す前だけ取り下げ withdrawn にできる（I35）。
// 応答の停止は取り下げられず、pending から delivered（止めた）か failed（もう終わっていた）へ直に移る。
// 会話の文は、渡し始めた後に手元で作業が始まって渡らなかったと分かれば、claimed から pending に戻る。渡せなかった文は、画面で消すと failed から withdrawn に移る
export const localInputState = z.enum(["pending", "claimed", "delivered", "failed", "withdrawn"]);
// 渡せなかった会話の文が、届いていないと確かか（not_delivered）、届いたか確かめられないか（unconfirmed）
export const inputFailure = z.enum(["not_delivered", "unconfirmed"]);
// 答える問いの ID。会話の文なら null で、文は answers の 1 つ目に入る。応答の停止なら null で、answers は空
export const inputQuestionId = questionId.nullable();

// 会話の文に添える画像（docs/nd-factory/detail/machine-inputs.md の「会話の文に画像を添える」）。種類と、1 枚・1 回の枚数・1 回の合計の上限。
// 種類と 1 枚の上限は Claude の API が受ける範囲に合わせる
export const INPUT_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export const INPUT_IMAGE_BYTES_MAX = 5 * 1024 * 1024;
export const INPUT_IMAGES_MAX = 5;
export const INPUT_IMAGES_BYTES_MAX = 20 * 1024 * 1024;
// 縦横の上限（px）。画面だけが見る（サーバーは画像を開かない）
export const INPUT_IMAGE_EDGE_MAX = 8_000;
// 画像 1 枚。ID はサーバーが決め、利用者の付けたファイル名は持たない。sha256 は nd ランタイムが取った画像と照らす
export const inputImageFacts = { type: z.enum(INPUT_IMAGE_TYPES), bytes: z.int().min(1).max(INPUT_IMAGE_BYTES_MAX), sha256: sha256Hex };
const inputImage = z.strictObject({ image_id: idOf("img"), ...inputImageFacts });
export type InputImage = z.infer<typeof inputImage>;
export const isWithinImagesTotal = (images: readonly { readonly bytes: number }[]): boolean => images.reduce((sum, image) => sum + image.bytes, 0) <= INPUT_IMAGES_BYTES_MAX;
const inputImages = z
  .array(inputImage)
  .min(1)
  .max(INPUT_IMAGES_MAX)
  .refine(isWithinImagesTotal, { message: "画像の合計が上限を超える" });

// 会話の文の出所。無ければ人が書いた文（入力欄に打った文）。あれば、人でなく nd-factory の仕組み（エージェント）が組んだ文で、
// 会話の見出しと Claude に届く頭の 1 行を人の文と分ける（#1085）。ask_conversation は「会話に対処を頼む」の決まった文、
// secrets_given は動いているセッションへシークレットを渡したことの知らせ（secrets.md の「会話への知らせ」）。
// secret_transfer_plan は、PC の認証情報の転送の案を受けたので、フロントで読んで確定するよう頼む知らせ（secret-transfer.md の「相談しながら送る」）
export const INPUT_ORIGINS = ["ask_conversation", "secrets_given", "secret_transfer_plan", "github_request"] as const;
export const inputOrigin = z.enum(INPUT_ORIGINS);
export type InputOrigin = z.infer<typeof inputOrigin>;

const localInputColumns = {
  machine_id: idOf("mch"),
  input_id: idOf("inp"),
  container_id: storedContainerId,
  session_id: wrapperId,
  question_id: inputQuestionId,
  answers: inputAnswers,
  // 応答の停止にだけ付く
  interrupt: z.literal(true).optional(),
  // 許す命令（session-commands.ts）の形で、会話の builtins に載っている文にだけ付く。nd ランタイムが端末へ打ち込む
  command: z.literal(true).optional(),
  // エージェントが組んだ会話の文にだけ付く
  origin: inputOrigin.optional(),
  // 会話の文にだけ付く、送った時点の持ち主の呼び名
  owner_name: ownerName,
  state: localInputState,
  // 渡せなかった会話の文にだけ付く。0.10.1 までの nd ランタイムが返した結果には無い
  failure: inputFailure.optional(),
  created_at: utcDateTime,
  expire_at: expireAt,
};
const localInputRowV1 = overwriteRow(1, localInputColumns);
// 版 2 は、会話の文にだけ添えた画像（images）を持つ。版 1 の行は images を持たない。
// 画像を持つ行だけを版 2 で書き、ほかの行は版 1 のまま書く（下の localInputWithImagesCodec）
export const localInputRow = overwriteRow(2, { ...localInputColumns, images: inputImages.optional() });
export type LocalInputRow = z.infer<typeof localInputRow>;
export const localInputKey = (row: LocalInputRow): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `INPUT#${row.input_id}` });

// セッションのコンテナ（MACHINE#<マシン> / CONTAINER#<セッションの ID>）。画面から始めたセッション 1 つに 1 行で、削除が終わると消す。1 台のマシンに作れる数の上限は SESSION_CONTAINERS_MAX
// failed は、途中の段階で失敗した（problem を持つ）。止める・再開する・削除するをやり直せる
export const sessionContainerState = z.enum(["preparing", "running", "stopping", "stopped", "resuming", "deleting", "failed"]);
export type SessionContainerState = z.infer<typeof sessionContainerState>;
// 止まったものとして扱うセッションのコンテナの状態。失敗は、再開するまで会話へ何も渡せないので含める。画面の一覧の停止中と、local_sessions.list の state の絞り込みが使う
export const STOPPED_CONTAINER_STATES: readonly SessionContainerState[] = ["stopped", "failed", "deleting"];
// 始めるときと再開するときに順に進む段階と、止める・削除する段階。project_image は、プロジェクトの Dockerfile を読み、そのイメージを用意する段階（session-images.md の「プロジェクトのイメージ」）。settle は、止める前の支度で裏の処理（計画と実行）を区切る段階で、
// sidecar は、Docker を使うリポジトリでセッション専用の Docker（サイドカー）を起こす段階。
// 支度の引継ぎ文書は handoff（始めるときは引継ぎ文書を置く段階）、支度の push は push で知らせる（session-restarts.md の「支度の進みと切り替え」）
export const sessionStep = z.enum(["image", "access", "project_image", "container", "repository", "sidecar", "handoff", "secrets", "claude", "stop", "delete", "push", "run", "hand", "settle"]);
export type SessionStep = z.infer<typeof sessionStep>;
// 失敗の種類。画面は、これで「何をすればよいか」の文を選ぶ
export const sessionProblemCode = z.enum([
  "team_not_enabled",
  "docker_unavailable",
  "docker_too_old",
  "image_failed",
  "github_login_required",
  "repo_not_writable",
  "name_taken",
  "container_failed",
  "container_missing",
  "clone_failed",
  "issue_authors_open",
  "secrets_unavailable",
  // 渡すシークレットがあるのに、nd ランタイムがシークレットを受け取れない版
  "runtime_outdated",
  "claude_login_required",
  "claude_failed",
  "stop_failed",
  "delete_failed",
  // 仕事のリポジトリが private でないか、確かめられない（I38）
  "repo_not_private",
  // push の失敗。人が確かめたコミットから先へ進んでいた・リモートが先に進んでいた・GitHub が断った（保護されたブランチなど）・ほかの失敗
  "push_changed",
  "push_conflict",
  "push_refused",
  "push_failed",
  // 止まった実行の続きを始められなかった
  "run_not_started",
  // 既存のプロジェクトへ渡す Issue を作れなかった。送信先の公開の範囲が、人が読んだときと変わっていた・ほかの失敗・
  // 作ったかを確かめられない（渡した後に応答が無いまま、ほかの指示に替わった）
  "visibility_changed",
  "hand_failed",
  "hand_unknown",
  // 再起動の停止の後か、満杯で Docker が止まった後の再開を、再開の照らしで断った。text は断った理由
  "resume_refused",
  // PC が止まった後の確かめで、壊れた Git のリポジトリが見つかったので再開しなかった（pc-stop.md の「操作せずに止まるとき」）。text は壊れたリポジトリ
  "repository_broken",
  // 利用者が PC を休ませている（PC の止めた印がある）ので、始める指示を行わなかった（pc-stop.md の「自動では動き出さない」）
  "machine_stopped",
  // PC の予備タンクを確かめる前なので、コンテナを起こさなかった（disk-space.md の「予備タンクが無い間」）
  "storage_reserving",
  // PC のストレージが停止の段階にあり、新しいセッションと再開を止めている（docs/nd-factory/disk-space.md の「段階と動き」）
  "storage_low",
]);
export type SessionProblemCode = z.infer<typeof sessionProblemCode>;
export const SESSION_PROBLEM_TEXT_MAX = 1_000;
// text は、打ったコマンドの出力の末尾
export const sessionProblem = z.strictObject({ code: sessionProblemCode, text: z.string().max(SESSION_PROBLEM_TEXT_MAX) });
// プロジェクトのイメージを用意できず、共通のイメージで始めた理由（docs/nd-factory/detail/session-images.md の「組み立ての失敗」）。invalid は守りの検査に外れた（text は外れた行と決まり）、
// build_failed は組み立てが落ちた（text は出力の末尾）、timed_out は上限の時間を過ぎた、check_failed は起動の確かめに外れた、unreadable は Dockerfile を読めなかった
export const projectImageProblemCode = z.enum(["invalid", "build_failed", "timed_out", "check_failed", "unreadable"]);
export type ProjectImageProblemCode = z.infer<typeof projectImageProblemCode>;
export const projectImageProblem = z.strictObject({ code: projectImageProblemCode, text: z.string().max(SESSION_PROBLEM_TEXT_MAX) });
export type ProjectImageProblem = z.infer<typeof projectImageProblem>;
// 削除で失われるもの。保存していない変更・push していないコミット・stash の数と、調べられなかったか
export const unsavedWork = z.strictObject({ changes: z.int().min(0), commits: z.int().min(0), stashes: z.int().min(0), unknown: z.boolean() });
export type UnsavedWork = z.infer<typeof unsavedWork>;
// push と hand は、相談のセッションだけ。run は、止まった実行（ndf run）の続きを流す。hand は、人が読んだ文を既存のプロジェクトの Issue にする
export const sessionInstructionKind = z.enum(["start", "stop", "delete", "push", "run", "hand"]);

// 仕事のリポジトリの相談のセッションの印（docs/nd-factory/mission-work.md の「相談のコンテナ」）。web は、Web の検索を許すか。
// folder は、theme.md がまだ無いテーマ（「テーマにする」「新しく考えはじめる」）で、AI が theme.md の案を置くフォルダ。今あるテーマの相談には無い。
// materials は、人が「材料を足す」で選んだプロジェクト（docs/nd-factory/mission-work.md の「材料を足す」）。選んでいなければ無い。
// mission は、「新しいセッション」で始めたミッションのセッション（docs/nd-factory/mission-work.md の「セッションとしてのミッションモード」）。
// 1 人がいくつでも持て、ブランチ mission/<セッションの ID> を既定のブランチから起こし、区切りのコミットを Pull Request でマージする。theme_id は始めたときに付けた新しい ID
export const CONSULTATION_MATERIALS_MAX = 5;
export const consultation = z.strictObject({ theme_id: idOf("thm"), web: z.boolean(), folder: repoDirectory.optional(), materials: z.array(idOf("prj")).max(CONSULTATION_MATERIALS_MAX).optional(), mission: z.literal(true).optional() });
/** ミッションのセッションのブランチ。セッションごとに 1 つで、既定のブランチから起こす */
export const missionBranch = (sessionId: string): string => `mission/${sessionId}`;
export type Consultation = z.infer<typeof consultation>;
// 最後に指示した push。problem は失敗の種類で、失敗していなければ null。base は、人が読んだ差分の元のコミット（空のリポジトリなら null）。
// base を知らない前の版で指示した push には無い
export const consultationPush = z.strictObject({ commit: commitSha, base: commitSha.nullable().optional(), state: z.enum(["pushing", "pushed", "failed"]), problem: sessionProblem.nullable() });

// ---- 既存のプロジェクトへ伝える（docs/nd-factory/mission-work.md の「開発へ渡す」） ----

// 1 回に渡す Issue の数の上限（方針の見直しの Issue を除く）と、題と本文の長さの上限
export const HANDOVER_ISSUES_MAX = 5;
export const HANDOVER_TITLE_MAX = 256;
export const HANDOVER_BODY_MAX = 8_000;
// 方針（MVV）の見直しを頼むとき、ほかの Issue の本文の末尾に付ける前提の行。{mvv_issue} は、先に作った見直しの Issue の番号に替わる。
// 人はこの行も含めて読む。替わるのは番号だけである
export const MVV_ISSUE_REF = "{mvv_issue}";
export const MVV_PREREQUISITE = `\n\n## 着手の条件\n\n- after: #${MVV_ISSUE_REF}\n`;
export const handoverText = z.strictObject({ title: z.string().trim().min(1).max(HANDOVER_TITLE_MAX), body: z.string().min(1).max(HANDOVER_BODY_MAX + MVV_PREREQUISITE.length) });
export type HandoverText = z.infer<typeof handoverText>;
// 渡す文。mvv は方針の見直しの Issue で、頼まなければ null。作るのは mvv が先で、issues はその後に並べた順
export const handoverTexts = z.strictObject({ issues: z.array(handoverText).min(1).max(HANDOVER_ISSUES_MAX), mvv: handoverText.nullable() });
export type HandoverTexts = z.infer<typeof handoverTexts>;
// 作った Issue の URL
export const issueUrl = z.url({ protocol: /^https$/, hostname: /^github\.com$/ }).max(300);
// 最後に指示した、既存のプロジェクトへ渡す Issue。private は人が読んだときの送信先の公開の範囲、count は作る Issue の数（方針の見直しを含む）。
// texts は、nd ランタイムへ渡すまでだけ持つ。渡したら消し、もう一度は渡さない（応答が無くても二重に作らない）。
// waiting は渡す前、creating は渡した後、created は全部を作った、failed は作れなかった（urls は途中までに作ったもの）
export const consultationHandover = z.strictObject({
  project_id: idOf("prj"),
  repository: githubRepo,
  private: z.boolean(),
  count: z.int().min(1).max(HANDOVER_ISSUES_MAX + 1),
  texts: handoverTexts.optional(),
  state: z.enum(["waiting", "creating", "created", "failed"]),
  urls: z.array(issueUrl).max(HANDOVER_ISSUES_MAX + 1),
  problem: sessionProblem.nullable(),
});
export type ConsultationHandover = z.infer<typeof consultationHandover>;

// ---- 相談の、push していない差分（docs/nd-factory/detail/work-repository.md の「書く前の差分」） ----

// 1 つの差分のファイルの数と、差分の本文の合計（UTF-8 のバイト）の上限。超えたら complete を偽にし、画面から push させない
export const CONSULTATION_DIFF_FILES_MAX = 100;
export const CONSULTATION_DIFF_BYTES_MAX = 192 * 1024;
/** 差分の本文の合計（UTF-8 のバイト）。nd ランタイムが切るときと、API が受けるときに数える */
export const diffBytes = (files: readonly { patch: string | null }[]): number => files.reduce((sum, f) => sum + (f.patch === null ? 0 : new TextEncoder().encode(f.patch).length), 0);
// 変わったファイル 1 つ。patch は `git diff` の @@ から後の本文で、文字でないファイル（画像など）は null
export const consultationDiffFile = z.strictObject({ path: z.string().min(1).max(1024), change: z.enum(["added", "modified", "deleted"]), patch: z.string().nullable() });
// commit は作業場所の先頭、base は GitHub から最後に取り込んだブランチと共通の祖先（空のリポジトリなら null）。
// behind は、GitHub のブランチが base より先へ進んでいる（ほかの所で書かれた）。complete が偽なら、上限を超えて全部を載せていない
// 本文の合計の上限は、受けるとき（machine-endpoint.ts）に確かめる。JSON Schema に出る形は refinement を使わない
export const consultationDiff = z.strictObject({ commit: commitSha, base: commitSha.nullable(), behind: z.boolean(), complete: z.boolean(), files: z.array(consultationDiffFile).max(CONSULTATION_DIFF_FILES_MAX) });
export type ConsultationDiff = z.infer<typeof consultationDiff>;

// キューの理由（停止の理由など）の長さ（字）の上限
export const QUEUE_REASON_MAX = 500;
// キューの項目の数の上限。並び順の指示（queueOrder）も使うので、ここに置く
export const QUEUE_ITEMS_MAX = 60;
// キューの項目のリポジトリのディレクトリの名前（パスでない）と、項目の名前
const queueRepo = z.string().min(1).max(128).regex(/^[^/]+$/);
// セッションのキューの実行の 1 件を指す値（queueRun の repo と issue）。進捗の画面が詳細を開いた実行を、API を通して nd ランタイムへ伝える（#1371）
export const queueRunTarget = z.strictObject({ repo: queueRepo, issue: z.int().min(1) });
export type QueueRunTarget = z.infer<typeof queueRunTarget>;
const queueItemName = z.string().min(1).max(64);

// 最後に指示した、止まった実行の続き。run_updated_at は、指示したときの実行の最終更新（同じ止まりへの指示かを見分ける）、at は state が変わった時刻。
// run_step と run_reason は、指示したときに止まっていた工程（ID）と理由で、続きがまた止まったときに同じ所で止まったかを見分ける。#974 より前に指示したものには無い
export const continuedRun = z.strictObject({
  issue: z.int().min(1),
  run_updated_at: utcDateTime,
  run_step: z.string().min(1).max(64).nullable().optional(),
  run_reason: z.string().max(QUEUE_REASON_MAX).nullable().optional(),
  state: z.enum(["starting", "started", "failed"]),
  problem: sessionProblem.nullable(),
  at: utcDateTime,
});
// 「承認待ち・問い合わせ」から外した実行。最終更新が until より後になったら（もう一度動いたら）、また出す
export const DISMISSED_RUNS_MAX = 30;
export const dismissedRun = z.strictObject({ issue: z.int().min(1), until: utcDateTime });
// 「承認待ち・問い合わせ」で対処済みにした、実行の無いキューの項目（リリースの失敗など）。理由が違えば新しい失敗として、また出す
export const dismissedItem = z.strictObject({ repo: queueRepo, name: queueItemName, reason: z.string().max(QUEUE_REASON_MAX).nullable() });
// 捌く者が人へ回した失敗（#1507）。項目と理由で失敗を指し、why は人へ回すわけ、todo は人がすること、at は回した時刻
export const FAILURE_TEXT_MAX = 1_000;
export const failureText = z.string().min(1).max(FAILURE_TEXT_MAX);
// 失敗への対処の頼み 1 つ（#1656）。at は頼んだ時刻、by は頼んだ会話の役（会話の行がもう無ければ無い）。頼むのは段の数（多くて 3 回）だけ
export const FAILURE_ASKS_MAX = 3;
export const failureAsk = z.strictObject({ at: utcDateTime, by: z.enum(["butler", "organizer"]).optional() });
export type FailureAsk = z.infer<typeof failureAsk>;
// kind は、捌く者が回した（escalated。無ければこれ）か、段を尽くしても捌かれず API が書いた（unhandled）か。asks は unhandled の経過（頼んだ順）
export const escalatedFailure = dismissedItem.extend({ why: failureText, todo: failureText, at: utcDateTime, kind: z.enum(["escalated", "unhandled"]).optional(), asks: z.array(failureAsk).max(FAILURE_ASKS_MAX).optional() });
export type EscalatedFailure = z.infer<typeof escalatedFailure>;
// 最後に指示した、順番待ちの並び順（#1580。session-queues.md の「順番待ちの並び順」）。repo はキューの項目のリポジトリのディレクトリの名前、github は打つ clone の owner/name、
// names はそのリポジトリの順番待ちの項目の名前を先に流すものから並べたもの。state は pending（nd ランタイムへ渡す前か、打った結果を待つ）・applied（NDF が受けた）・
// failed（渡せなかった）で、problem は渡せなかった理由（NDF の文か nd ランタイムの文）。at は state が変わった時刻
export const queueOrderState = z.enum(["pending", "applied", "failed"]);
export const queueOrder = z.strictObject({
  order_id: uuid,
  repo: queueRepo,
  github: githubRepo,
  names: z.array(queueItemName).min(1).max(QUEUE_ITEMS_MAX),
  state: queueOrderState,
  problem: z.string().max(QUEUE_REASON_MAX).nullable(),
  at: utcDateTime,
});
export type QueueOrder = z.infer<typeof queueOrder>;

// ブランチの名前。git の引数に渡すので、- で始まるものと、git が受けない文字を断つ
export const BRANCH_NAME_SHAPE = /^(?![-/.])(?!.*(?:\.\.|\/\/|@\{|\.lock$|[/.]$))[A-Za-z0-9._/@{}#+=-]+$/;
export const branchName = z.string().max(200).regex(BRANCH_NAME_SHAPE);

// 止める前の支度で済まなかったもの（#1494。docs/nd-factory/detail/session-restarts.md の「止める前の支度と強制」）。unsaved は push できなかったブランチで、
// コミットはボリュームに残る。repository は作業場所の中のリポジトリのフォルダの名前、reason は protected 保護されたブランチ（develop・main・既定のブランチ）で
// push しない・rejected GitHub が断った（先へ進んでいた・保護の決まり）・failed ほかの失敗か上限の時間を過ぎた。runs は上限の時間までに区切れなかった実行の Issue の番号。
// queue は、上限の時間までに中断しなかったスーパーバイザー（ndf supervisor）があったときだけ true。無ければ無い（前の版の nd ランタイムも出さない）。
// handoff_missed は、上限の時間までに引継ぎ文書を直さなかった対話の会話（ndf relay の名前つきのラッパーの名前）。handoff_skipped は、引継ぎ文書の支度ができなかったわけで、
// unsupported はコンテナの NDF が口（ndf relay handoff）を持たない、failed は結果を読めなかった。どちらも、無ければ無い
export const STOP_LEFT_MAX = 32;
export const unpushedReason = z.enum(["protected", "rejected", "failed"]);
export const handoffSkipped = z.enum(["unsupported", "failed"]);
export const stopLeft = z.strictObject({
  unpushed: z.array(z.strictObject({ repository: z.string().regex(/^[\w.-]{1,100}$/), branch: branchName, reason: unpushedReason })).max(STOP_LEFT_MAX),
  runs: z.array(z.int().min(1)).max(STOP_LEFT_MAX),
  queue: z.literal(true).optional(),
  handoff_missed: z.array(z.string().regex(/^[\w.-]{1,100}$/)).min(1).max(STOP_LEFT_MAX).optional(),
  handoff_skipped: handoffSkipped.optional(),
});
export type StopLeft = z.infer<typeof stopLeft>;

// セッションの名前。画面で決め、一覧と会話の見出しに出す
export const SESSION_NAME_MAX = 64;
export const sessionName = z.string().min(1).max(SESSION_NAME_MAX);

// マシンがクローンして確かめた、リポジトリの値。GitHub App には中身を読む権限が無いので、始めるたびに nd ランタイムが知らせる。
// ndf は .ndf/ のファイルがあるか、branches はリモートのブランチ（最後のコミットの新しい順）
export const REPOSITORY_BRANCHES_MAX = 30;
export const repositoryFacts = z.strictObject({ ndf: z.boolean(), branches: z.array(branchName).max(REPOSITORY_BRANCHES_MAX) });
export type RepositoryFacts = z.infer<typeof repositoryFacts>;

// 1 つのセッションに渡せるシークレットの数
export const SESSION_SECRETS_MAX = 64;

// ---- 前のセッションから続ける（#1162）で、始めるときに選ぶ引継ぎ文書 ----

// 引継ぎ文書の名前（ファイル名から .md を除いたもの）。clone の .ndf/handoff/ の直下に置くので、区切りと「.」で始まる名前を持たない
export const handoffName = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/);
// 始めるときに選んだ、前のセッションの引継ぎ文書
export const continueFrom = z.strictObject({ session_id: idOf("ses"), name: handoffName });
export type ContinueFrom = z.infer<typeof continueFrom>;

export const sessionContainerRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  session_id: idOf("ses"),
  project_id: idOf("prj"),
  team_id: idOf("team"),
  repository: z.string().min(1).max(141),
  // 始めるブランチ。決めていなければ null（リポジトリの既定のブランチ）
  branch: branchName.nullable(),
  // セッションの名前。人が決めなければ、始めたときにリポジトリの名前と始めた時刻を一度だけ付け、その後は自動で変えない。
  // 名前を付ける前に作った行には、持ち主のマシンの次のハートビートまで無い（containers.ts の名前の補い）
  name: sessionName.optional(),
  // 短いセッション ID の番号。付ける前に作った行には、持ち主のマシンの次のハートビートまで無い
  short_id: sessionNumber.optional(),
  // このセッションに渡すと決めたシークレット（docs/nd-factory/detail/secrets.md の「渡し方の決まり」）。渡すものが無ければ無いか空
  secret_ids: z.array(idOf("sec")).max(SESSION_SECRETS_MAX).optional(),
  // 動いているセッションへ後から足した回数（渡す組の版）。足していなければ無い。nd ランタイムが置けた版より新しければ、今の組を届け直す
  secrets_revision: z.int().min(1).optional(),
  // nd ランタイムがコンテナの置き場へ置けた組の版（secrets_revision。後から足していなければ 0）と、その組の ID。始めるか再開して動いたときと、後から渡した組を置けたときに書く。
  // 次に置けたときに、ここに無い ID を「足した」として会話へ知らせる。この欄を書く前に始めたセッションには無い
  secrets_placed: z.strictObject({ revision: z.int().min(0), secret_ids: z.array(idOf("sec")).max(SESSION_SECRETS_MAX) }).optional(),
  // 後から渡した値を、シェルが始まるたびに読む仕組み（読み込みのスクリプト）を、始めるか再開したときに置けた。無ければ、後から渡すと 1 回の再開が要る
  live_secrets: z.literal(true).optional(),
  // 最後に始めたか再開したときに、プロジェクトのイメージを用意できず、共通のイメージで始めた理由（session-images.md の「組み立ての失敗」）。用意できたか Dockerfile が無ければ無い
  project_image: projectImageProblem.optional(),
  // このセッションに証明を出すと決めたクラウド（docs/nd-factory/detail/secrets.md の「渡し方」）。無ければ、どの証明も出さない。始める・再開するときに書く
  clouds: z.array(cloudName).max(cloudName.options.length).optional(),
  // マシンがまだ知らせていなければ無い
  repository_facts: repositoryFacts.optional(),
  // 相談のセッションだけ
  consultation: consultation.optional(),
  push: consultationPush.optional(),
  handover: consultationHandover.optional(),
  continued_run: continuedRun.optional(),
  dismissed_runs: z.array(dismissedRun).max(DISMISSED_RUNS_MAX).optional(),
  dismissed_items: z.array(dismissedItem).max(DISMISSED_RUNS_MAX).optional(),
  escalated_failures: z.array(escalatedFailure).max(DISMISSED_RUNS_MAX).optional(),
  // キューの失敗の段の期限のうち最も早いもの（#1656）。ハートビートのたびに今の時刻と比べ、過ぎたときだけキューを読んで次の段へ頼む。受け持たれている失敗が無ければ無い
  failure_due: utcDateTime.nullable().optional(),
  // 最後に指示した順番待ちの並び順。指示していなければ無い
  queue_order: queueOrder.optional(),
  // 最後に再開を指示した時刻。これより前に届いたキューは、止まる前の値である。再開していなければ無い
  resumed_at: utcDateTime.optional(),
  // 再起動を受けた時刻（#1494）。止まった知らせを受けたら、再開の指示に替えて消す。別の指示を出したときも消す（途中の停止・削除では再開しない）
  restart_at: utcDateTime.optional(),
  // 指示の無いまま、マシンのコンテナが止まったと分かった時刻（Docker が落ちたなど。#1762）。人が止めたセッションには無い。
  // nd ランタイムが頼む再開は、この印のある停止中のセッションにだけ当てる。次の指示か、動いていると分かったときに消す
  fell_at: utcDateTime.optional(),
  // 待機モードに入った時刻（#1568。session-restarts.md の「待機モード」）。nd ランタイムがハートビートで知らせ、戻ったと知らせたら null にする。
  // 知らせない前の版の nd ランタイムでは無い。新しい指示を出したときに消す
  standby_at: utcDateTime.nullable().optional(),
  // 強制で止める指示（#1494。強制再起動・強制停止・強制削除）。区切りを待たずに止める。強制でない指示を出したときに消す
  force: z.literal(true).optional(),
  // 最後に止めたときの、支度で済まなかったもの（#1494）。無ければ無い。次の指示を出したときに消す（再起動で再開しても、再開の後に残す）
  stop_left: stopLeft.optional(),
  // 「前のセッションから続ける」で選んだ引継ぎ文書。選ばずに始めたら無い。始める段階 handoff で、マシンがこの文書を受け取って置く
  continue_from: continueFrom.optional(),
  state: sessionContainerState,
  // 今進めている段階か、失敗した段階。進めていなければ null
  step: sessionStep.nullable(),
  problem: sessionProblem.nullable(),
  // 停止したときに残っていたか、確認の無い削除を止めた未保存の変更。無いか、まだ数えていなければ null
  unsaved: unsavedWork.nullable(),
  // 指示のたびに 1 つ進める。マシンは受けた指示の世代を付けて知らせ、前の世代の知らせは捨てる
  generation: z.int().min(1),
  // マシンがまだ終えていない指示。無ければ null
  instruction: sessionInstructionKind.nullable(),
  // 削除の指示で、人が失うと確かめた中身。確かめていなければ null
  confirmed: unsavedWork.nullable(),
  created_at: utcDateTime,
  updated_at: utcDateTime,
});
export type SessionContainerRow = z.infer<typeof sessionContainerRow>;
export const sessionContainerKey = (row: Pick<SessionContainerRow, "machine_id" | "session_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `CONTAINER#${row.session_id}` });

// 渡したことのあるシークレット（TEAM#<チーム> / GIVEN#<利用者>#<シークレット>）。プロジェクトとチームの置き場の分だけを、その人のセッションへ渡すたびに上書きする。
// 席を外すときに、元のサービスで替える値の名前を持ち主に出す。操作の記録は ID だけを持ち、人とチームで引けないので分けて持つ
export const givenSecretRow = overwriteRow(1, {
  team_id: idOf("team"),
  user_id: idOf("usr"),
  secret_id: idOf("sec"),
  name: secretName,
  given_at: utcDateTime,
  expire_at: expireAt,
});
export type GivenSecretRow = z.infer<typeof givenSecretRow>;
export const givenSecretKey = (row: Pick<GivenSecretRow, "team_id" | "user_id" | "secret_id">): RowKey => ({ pk: `TEAM#${row.team_id}`, sk: `GIVEN#${row.user_id}#${row.secret_id}` });

// セッションのキュー（docs/nd-factory/detail/session-queues.md の「セッションのキュー」）。nd ランタイムがコンテナの中の `ndf supervisor --status` と
// `ndf run --status` から決めた項目だけを写す。パス・アカウント・判断の記録は載せない。NDF の状態の語は訳さずに送り、知らない語も通す
export const QUEUE_RUNS_MAX = 30;
export const QUEUE_STEPS_MAX = 30;
// 題・工程の出力の末尾の長さ（字）の上限。理由の上限（QUEUE_REASON_MAX）は、コンテナの行が使うので上に置く
export const QUEUE_TITLE_MAX = 256;
export const QUEUE_OUTPUT_MAX = 4_000;
// 確認の Issue 1 つが確かめる元の Issue の番号の数の上限
export const QUEUE_VERIFIES_MAX = 50;
// NDF の状態と種類の語
const queueWord = z.string().min(1).max(32);
// 待っている理由。issues は blocked by の完了を待つ相手（GitHub の owner/name と番号）
export const queueWait = z.strictObject({ kind: queueWord, issues: z.array(z.strictObject({ repo: z.string().min(1).max(141), number: z.int().min(1) })).max(10) });
// 流している実行の、`ndf supervisor` のスロットの状態（slot。held 使っている・freed マージを待つ間返した・wanted 取り直しを待っている・no_slot 持たない）と、
// マージの工程の中で何をしているか（merge_phase。resolving_conflict・fixing・waiting_slot・waiting_others・waiting_ci）。NDF の語を訳さずに通す。
// 流していない項目と、返さない前の NDF（devbasex/ai-plugins#6766 より前）・前の nd ランタイムでは無い（#1734）
const queueSlotShape = { slot: queueWord.optional(), merge_phase: queueWord.optional() };
// キューの 1 件。title・position・waits は、項目を持たない前の NDF では null
export const queueItem = z.strictObject({
  kind: queueWord,
  repo: queueRepo,
  // Issue なら #<番号>、バージョンを出す判断なら種別、切れた認証なら種類
  name: queueItemName,
  result: queueWord,
  reason: z.string().max(QUEUE_REASON_MAX).nullable(),
  title: z.string().max(QUEUE_TITLE_MAX).nullable(),
  position: z.int().min(1).nullable(),
  waits: z.array(queueWait).max(8).nullable(),
  // リポジトリの GitHub の owner/name。nd ランタイムが clone の origin から読む。読めないものと前の nd ランタイムでは無い（画面は repo から引く）
  github: githubRepo.optional(),
  // 今の結果と理由で初めて届いた時刻。NDF は項目の時刻を返さないので、API が受けたときに付ける（nd ランタイムは送らない）。付ける前に届いたものには無い
  since: utcDateTime.optional(),
  // マージ後の確かめを流す項目（確認の Issue）なら、確かめる元の Issue の番号の一覧（同じリポジトリ。重ねず小さい順）。1 つの確かめが環境ごとに
  // 複数の Issue をまとめる。ほかの項目と、返さない前の NDF では無い（#1580）
  verifies: z.array(z.int().min(1)).min(1).max(QUEUE_VERIFIES_MAX).optional(),
  // ほかのマシンが流している Issue（result が locked）の今の工程。工程が分からない（前のバージョンの NDF が掛けたロック）なら null。
  // ほかの項目と、返さない前の NDF・前の nd ランタイムでは無い（#1658）
  holder: z.strictObject({ step: z.string().min(1).max(64).nullable() }).optional(),
  ...queueSlotShape,
});
export type QueueItem = z.infer<typeof queueItem>;
// 工程ごとの経過の 1 行。output は失敗した工程の出力の末尾（伏せてから切る）
export const queueStep = z.strictObject({
  id: z.string().min(1).max(64),
  label: z.string().max(128),
  state: queueWord,
  seconds: z.int().min(0).nullable(),
  retries: z.int().min(0),
  output: z.strictObject({ text: z.string().max(QUEUE_OUTPUT_MAX), truncated: z.boolean() }).nullable(),
});
export type QueueStep = z.infer<typeof queueStep>;
// 実行の会話の要約の数の上限（1 件の実行か、計画の判断の分）
export const QUEUE_TALKS_MAX = 16;
// 実行の会話（`ndf run` と `ndf supervisor` が工程の中で呼ぶ AI の会話）の要約の 1 件。NDF の `talks` の 1 件を写す
// （docs/nd-factory/detail/session-queues.md の「実行の会話の履歴」）。会話ログのパスは送らず、有るか（transcript）だけを送る。
// form は呼んだ形（resume・secretary）、session は会話の ID、steps は会話の中で呼んだ工程を呼んだ順に、fallback は今の形へ替えた理由（替えていなければ null）
export const queueTalk = z.strictObject({
  form: queueWord,
  session: z.string().min(1).max(128).nullable(),
  steps: z.array(z.string().min(1).max(64)).max(QUEUE_STEPS_MAX),
  started_at: utcDateTime,
  ended_at: utcDateTime.nullable(),
  keep_until: utcDateTime.nullable(),
  transcript: z.boolean(),
  fallback: queueWord.nullable(),
  // 会話ログのパスが、そのコンテナの会話ログの置き場の外を指していた（nd ランタイムは読まない）。置き場の中なら付かない。前の nd ランタイムは送らない
  outside: z.literal(true).optional(),
});
export type QueueTalk = z.infer<typeof queueTalk>;
// 実行の会話の ID（NDF の `talks` の `session`。Claude Code の会話の ID）。行のキーに入れるので、区切りの # を含まない形に限る
export const talkId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
// 実行（ndf run）の 1 件。steps は、工程ごとの経過を返さない前の NDF と、詳しく読まなかった Issue では null
// title は、キューの行に題が無いとき（キューに無い実行と、題を返さない前の NDF）に nd ランタイムが GitHub から読んだ題。前の nd ランタイムは送らない
export const queueRun = z.strictObject({
  repo: queueRepo,
  // リポジトリの GitHub の owner/name（queueItem の github と同じ）
  github: githubRepo.optional(),
  issue: z.int().min(1),
  title: z.string().max(QUEUE_TITLE_MAX).nullable().optional(),
  result: queueWord,
  step: z.string().min(1).max(64).nullable(),
  reason: z.string().max(QUEUE_REASON_MAX).nullable(),
  // まだ始めていない実行（queued）にだけ付く並び順。前の nd ランタイムは送らない
  position: z.int().min(1).optional(),
  pr: z.int().min(1).nullable(),
  // API の単価で換算した額の累計。月額固定では払う額と合わないので、画面に出さない
  usd: z.number().min(0),
  // トークン量の累計。used は入力・出力・キャッシュの書き込みの和で、cache_read（キャッシュの読み取り）を含まない。
  // 量を返さない前の NDF と、まだ使っていない実行では付けない。前の nd ランタイムは送らない
  tokens: z.strictObject({ used: z.int().min(0), cache_read: z.int().min(0) }).optional(),
  // usd のうち、従量で払った額。払っていなければ付けない。前の nd ランタイムは送らない
  usd_metered: z.number().min(0).optional(),
  started_at: utcDateTime.nullable(),
  updated_at: utcDateTime,
  steps: z.array(queueStep).max(QUEUE_STEPS_MAX).nullable(),
  // steps が null の理由。not_read は nd ランタイムが読まなかった（周期の読み取りの数の上限か、詳細を開いていない）か読めなかった、
  // unsupported は `ndf run --status <番号>` が工程ごとの経過を返さなかった。steps が null のときだけ付く。前の nd ランタイムは送らない（画面は not_read とみなす。#1371）
  steps_missing: z.enum(["not_read", "unsupported"]).optional(),
  // 実行の会話の要約。null は `ndf run --status <番号>` が会話の対応（talks）を返さなかった（NDF 12.4.25 より前）。
  // 詳しく読まなかった実行と、前の nd ランタイムでは付かない（#1458）
  talks: z.array(queueTalk).max(QUEUE_TALKS_MAX).nullable().optional(),
  // セッションの停止で止めた実行にだけ付く。人が `ndf run --stop` で止めたものと見分ける
  interrupted: z.literal(true).optional(),
  // セッションの再開で続きを始められなかった理由（コマンドの出力の末尾）。始められなかった実行にだけ付く。前の nd ランタイムは送らない
  continue_problem: z.string().max(QUEUE_REASON_MAX).optional(),
  // 止まった実行（NDF_UNFINISHED_RESULTS）の Issue が閉じたか PR がマージされたか。nd ランタイムが GitHub から読めたときだけ付き、
  // 読めていない実行（再起動の直後・読む数の上限で後に回した・読めなかった）と、ほかの結果の実行には無い。前の nd ランタイムは true だけを送る（#1307）
  settled: z.boolean().optional(),
  // 止まった実行（NDF_UNFINISHED_RESULTS）の Issue を計画が待たせているか（NDF が付ける条件待ちのラベル `ndf: waiting` か、切り出した Issue のラベル
  // `ndf: watch` がある）。settled と同じ読み方で読めて、ラベルがあるときだけ付く。前の nd ランタイムは送らない（#1864）
  held: z.literal(true).optional(),
  // 止まったまま計画に載っていない実行が、今の結果と理由で初めて届いた時刻。queueItem の since と同じく API が付ける（#1507）
  since: utcDateTime.optional(),
  ...queueSlotShape,
});
export type QueueRun = z.infer<typeof queueRun>;
// state は計画の状態（running・pausing・paused）で、計画が無ければ null。concurrency は同時実行の上限、running は上限と比べる実行中の数で、
// どちらも項目を持たない前の NDF では null。command は、そのコンテナの NDF が受ける `ndf supervisor` の名前で、画面の案内に使う。前の nd ランタイムは送らない。
// unread は、キューか実行のどちらかを読めなかったときにだけ付く。読めた分だけを持ち、無いとは言えない。項目を持たない前の NDF と見分ける
export const sessionQueue = z.strictObject({
  command: z.enum(NDF_SUPERVISOR_NAMES).optional(),
  status_version: z.string().min(1).max(64),
  unread: z.literal(true).optional(),
  state: queueWord.nullable(),
  concurrency: z.int().min(1).nullable(),
  running: z.int().min(0).nullable(),
  items: z.array(queueItem).max(QUEUE_ITEMS_MAX),
  runs: z.array(queueRun).max(QUEUE_RUNS_MAX),
  // 計画の判断（`ndf supervisor`）の会話の要約。`ndf supervisor --status` が会話の対応（talks）を返さない NDF と、前の nd ランタイムでは付かない（#1458）
  talks: z.array(queueTalk).max(QUEUE_TALKS_MAX).optional(),
  // コンテナの NDF が順番待ちの並び順を受ける（`ndf supervisor --order`。#1580）。受けない前の NDF と、前の nd ランタイムでは無い
  order: z.literal(true).optional(),
});
export type SessionQueue = z.infer<typeof sessionQueue>;

// セッションのキューの行（MACHINE#<マシン> / QUEUE#<セッションの ID>）。nd ランタイムが送った最新の値で丸ごと上書きし、セッションを削除すると消す
export const sessionQueueRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  session_id: idOf("ses"),
  queue: sessionQueue,
  received_at: utcDateTime,
  expire_at: expireAt,
});
export type SessionQueueRow = z.infer<typeof sessionQueueRow>;
export const sessionQueueKey = (row: Pick<SessionQueueRow, "machine_id" | "session_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `QUEUE#${row.session_id}` });

// 相談の、push していない差分の行（MACHINE#<マシン> / DIFF#<セッションの ID>）。nd ランタイムが送った最新の差分で丸ごと上書きし、差分が無くなるか、
// セッションを削除すると消す。会話と同じく、最後に届いてから 7 日で消える
export const consultationDiffRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  session_id: idOf("ses"),
  diff: consultationDiff,
  received_at: utcDateTime,
  expire_at: expireAt,
});
export type ConsultationDiffRow = z.infer<typeof consultationDiffRow>;
export const consultationDiffKey = (row: Pick<ConsultationDiffRow, "machine_id" | "session_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `DIFF#${row.session_id}` });

// ---- 前のセッションから続ける（#1162。docs/nd-factory/detail/session-handoffs.md の「前のセッションから続ける」） ----

// 1 セッションの写しの数と、1 つの本文の大きさ（UTF-8 のバイト）。NDF の引継ぎ文書の上限（16,000 バイト）より大きく取る
export const SESSION_HANDOFFS_MAX = 16;
export const SESSION_HANDOFF_BODY_MAX = 64 * 1024;
export const SESSION_HANDOFF_PURPOSE_MAX = 500;
// 一覧で返す写しの数
export const SESSION_HANDOFFS_LIST_MAX = 20;
// UTF-8 のバイトで数える。画面も読むので node: の組み込みを使わない
export const handoffBody = z.string().refine((s) => new TextEncoder().encode(s).length <= SESSION_HANDOFF_BODY_MAX, { message: `本文は ${SESSION_HANDOFF_BODY_MAX} バイトまで` });
// 頭書きの purpose と written_at。読めなければ null
export const handoffFacts = z.strictObject({
  repository: githubRepo,
  name: handoffName,
  purpose: z.string().min(1).max(SESSION_HANDOFF_PURPOSE_MAX).nullable(),
  written_at: utcDateTime.nullable(),
});
export type HandoffFacts = z.infer<typeof handoffFacts>;

// 引継ぎ文書の写しの行（MACHINE#<マシン> / HANDOFF#<セッションの ID>#<名前>）。セッションと文書ごとに最新の 1 つを丸ごと上書きする。
// 正本はコンテナの中の文書で、前のコンテナが止まっているか別のマシンにあっても渡すために持つ。最後に届いてから 30 日で消え、セッションを削除すると消す
export const sessionHandoffRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  session_id: idOf("ses"),
  ...handoffFacts.shape,
  body: handoffBody,
  sha256: sha256Hex,
  received_at: utcDateTime,
  expire_at: expireAt,
});
export type SessionHandoffRow = z.infer<typeof sessionHandoffRow>;
export const sessionHandoffPrefix = (sessionId: string): string => `HANDOFF#${sessionId}#`;
export const sessionHandoffKey = (row: Pick<SessionHandoffRow, "machine_id" | "session_id" | "name">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `${sessionHandoffPrefix(row.session_id)}${row.name}` });

// セッションのエディター（docs/nd-factory/detail/session-editor.md の「セッションのエディター」）を開いた印（MACHINE#<マシン> / EDITOR#<エディターの ID>）。
// 接続チケットと結んだ接続は、別のチケットの表が持つ。この行は、nd ランタイムへチケットを渡す前か後か（runtime_ticket）と、
// 切るときにマシン・セッション・チーム・開いたログインから開いているエディターを引くためだけに持つ。チケットも接続の ID も置かない。結んだ接続の期限の後に TTL で消える。
// cognito_sub と login_session_id は開いた人のサインイン（Cognito の主体とそのセッション）で、サインアウトと連携の解除で切る範囲を引く
export const sessionEditorRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  editor_id: idOf("edt"),
  session_id: idOf("ses"),
  team_id: idOf("team"),
  cognito_sub: z.string().min(1),
  login_session_id: z.string().min(1),
  runtime_ticket: z.enum(["pending", "issued"]),
  created_at: utcDateTime,
  expire_at: expireAt,
});
export type SessionEditorRow = z.infer<typeof sessionEditorRow>;
export const SESSION_EDITOR_PREFIX = "EDITOR#";
export const sessionEditorKey = (row: Pick<SessionEditorRow, "machine_id" | "editor_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `${SESSION_EDITOR_PREFIX}${row.editor_id}` });

// ---- ndf設定（#752。detail/ndf-settings.md） ----

// 見る場所。セッションと開発コンテナは会話のコンテナの ID で、PC だけのときは pc
export const NDF_PC_PLACE = "pc";
export const NDF_SETTINGS_MAX = 500;
export const NDF_SCOPES_MAX = 16;
export const NDF_SETTING_VALUE_MAX = 4_000;
export const NDF_SETTING_TEXT_MAX = 1_000;
export const ndfSettingKey = z.string().min(1).max(200);
// スコープ・区分・使わなかった理由の語は NDF が決める。NDF が語を足しても受けられるよう、形だけを縛る
const ndfSettingWord = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
const ndfSettingPath = z.string().min(1).max(300).nullable();

// 画面から値を入れられるキーの形（NDF の定義の JSON Schema のうち、1 つの欄で表せるもの）。ほかの語を使う定義には付けず、変えられないキーとして扱う
export const ndfSettingRule = z.strictObject({
  type: z.enum(["string", "integer", "number", "boolean"]),
  enum: z.array(z.union([z.string().max(200), z.number()])).min(1).max(100).optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  exclusiveMinimum: z.number().optional(),
  exclusiveMaximum: z.number().optional(),
  minLength: z.int().min(0).optional(),
  maxLength: z.int().min(0).optional(),
  pattern: z.string().min(1).max(500).optional(),
});
export type NdfSettingRule = z.infer<typeof ndfSettingRule>;

// キーの定義（`ndf settings schema`）のうち、画面が使うもの。pending は、NDF がまだこの設定を使わないこと（書いても動きは変わらない）。
// settable は NDF がコマンドからの書き込みを受けるか、managed は別の画面で決めるので ndf設定では変えないこと。rule とこの 2 つを付けない前の nd ランタイムのキーは、変えられない
export const ndfSettingDefinition = z.strictObject({
  key: ndfSettingKey,
  description: z.string().max(NDF_SETTING_TEXT_MAX),
  description_en: z.string().max(NDF_SETTING_TEXT_MAX).nullable(),
  unit: z.string().min(1).max(64).nullable(),
  class: ndfSettingWord,
  scopes: z.array(ndfSettingWord).max(NDF_SCOPES_MAX),
  pending: z.boolean(),
  settable: z.boolean().optional(),
  rule: ndfSettingRule.optional(),
  managed: z.literal("concurrency").optional(),
});
export type NdfSettingDefinition = z.infer<typeof ndfSettingDefinition>;

// スコープ 1 つの値。value は値の JSON の文字列。omitted は値を送らなかった理由で、command は実行の中身を決める区分（知らない区分も同じ扱い）、too_large は大きすぎる値
const ndfScopeValue = {
  scope: ndfSettingWord,
  value: z.string().min(1).max(NDF_SETTING_VALUE_MAX).nullable(),
  omitted: z.enum(["command", "too_large"]).optional(),
  path: ndfSettingPath,
};
const checkOmitted = (v: { value: string | null; omitted?: string | undefined }): boolean => (v.value === null) === (v.omitted !== undefined);
const OMITTED = { message: "値が無いのは、送らなかった理由があるときだけ" };
// 効いている値と、決めたスコープ（`ndf settings list`）。unused は使わなかった値と、その理由。merged は重ねて 1 つの値にしたスコープ。
// after_removal は、removed のスコープの値を消した後に効く値と、決めるスコープ（NDF に、そのスコープの無い設定を読ませた答え）
export const ndfSettingValue = z
  .strictObject({
    key: ndfSettingKey,
    ...ndfScopeValue,
    merged: z.array(ndfSettingWord).max(NDF_SCOPES_MAX),
    unused: z.array(z.strictObject({ ...ndfScopeValue, reason: ndfSettingWord }).refine(checkOmitted, OMITTED)).max(NDF_SCOPES_MAX),
    after_removal: z.array(z.strictObject({ ...ndfScopeValue, removed: ndfSettingWord }).refine(checkOmitted, OMITTED)).max(NDF_SCOPES_MAX).optional(),
  })
  .refine(checkOmitted, OMITTED);
export type NdfSettingValue = z.infer<typeof ndfSettingValue>;

// 値を出せない理由。unsupported は settings の無い前の NDF、format_unknown は nd ランタイムが知らない出力の形、
// ndf_missing は NDF が見つからない、unreadable は NDF が設定のファイルを読めない（text は NDF の理由）
export const ndfSettingProblem = z.strictObject({ code: z.enum(["unsupported", "format_unknown", "ndf_missing", "unreadable"]), text: z.string().max(NDF_SETTING_TEXT_MAX) });
export type NdfSettingProblem = z.infer<typeof ndfSettingProblem>;

// 見る場所 1 つの読み取り。definitions_digest はキーの定義の要約値で、読めなければ null。unknown は、その NDF が知らないキー。
// undelivered は、PC の設定をこの場所の NDF へ渡せなかったスコープと、NDF の断った理由
export const ndfSettingReading = z.strictObject({
  place: containerId,
  ndf_version: z.string().min(1).max(64).nullable(),
  definitions_digest: sha256Hex.nullable(),
  problem: ndfSettingProblem.nullable(),
  values: z.array(ndfSettingValue).max(NDF_SETTINGS_MAX),
  unknown: z.array(z.strictObject({ key: ndfSettingKey, scope: ndfSettingWord, path: ndfSettingPath })).max(NDF_SETTINGS_MAX),
  undelivered: z.array(z.strictObject({ scope: ndfSettingWord, text: z.string().max(NDF_SETTING_TEXT_MAX) })).max(NDF_SCOPES_MAX).optional(),
  read_at: utcDateTime,
});
export type NdfSettingReading = z.infer<typeof ndfSettingReading>;

// 最後に届いた読み取りの行（MACHINE#<マシン> / NDF_VALUES#<場所>）。届くたびに丸ごと上書きし、セッションを削除すると消す
export const ndfValuesRow = overwriteRow(1, { machine_id: idOf("mch"), ...ndfSettingReading.shape, received_at: utcDateTime, expire_at: expireAt });
export type NdfValuesRow = z.infer<typeof ndfValuesRow>;
export const ndfValuesKey = (row: Pick<NdfValuesRow, "machine_id" | "place">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `NDF_VALUES#${row.place}` });

// キーの定義の行（MACHINE#<マシン> / NDF_SCHEMA#<要約値>）。同じ定義の NDF を使う場所で共有し、使われなくなると期限で消える
export const ndfDefinitions = z.array(ndfSettingDefinition).max(NDF_SETTINGS_MAX);
export const ndfSchemaRow = overwriteRow(1, { machine_id: idOf("mch"), digest: sha256Hex, definitions: ndfDefinitions, expire_at: expireAt });
export type NdfSchemaRow = z.infer<typeof ndfSchemaRow>;
export const ndfSchemaKey = (row: Pick<NdfSchemaRow, "machine_id" | "digest">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `NDF_SCHEMA#${row.digest}` });

// 持ち主が ndf設定の画面で見ている場所と、最後に読んだ時刻の行（MACHINE#<マシン> / NDF_VIEW）。見ている間だけ、nd ランタイムに読み直しを頼む
export const ndfViewRow = overwriteRow(1, { machine_id: idOf("mch"), place: containerId, viewed_at: utcDateTime, expire_at: expireAt });
export type NdfViewRow = z.infer<typeof ndfViewRow>;
export const ndfViewKey = (row: Pick<NdfViewRow, "machine_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: "NDF_VIEW" });

// 持ち主が進捗の画面で詳細を開いている実行と、最後に読んだ時刻の行（MACHINE#<マシン> / QUEUE_VIEW。#1371）。開いている間だけ、nd ランタイムにその 1 件の工程ごとの経過を読むよう頼む。
// repo と issue は、セッションのキューの実行（queueRun）の値
export const queueViewRow = overwriteRow(1, { machine_id: idOf("mch"), session_id: idOf("ses"), ...queueRunTarget.shape, viewed_at: utcDateTime, expire_at: expireAt });
export type QueueViewRow = z.infer<typeof queueViewRow>;
export const queueViewKey = (row: Pick<QueueViewRow, "machine_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: "QUEUE_VIEW" });

// 持ち主が進捗のパネルで開いている実行の会話と、最後に読んだ時刻の行（MACHINE#<マシン> / TALK_VIEW。#1458）。開いている間だけ、nd ランタイムにその会話ログを送るよう頼む
export const talkViewRow = overwriteRow(1, { machine_id: idOf("mch"), session_id: idOf("ses"), talk: talkId, viewed_at: utcDateTime, expire_at: expireAt });
export type TalkViewRow = z.infer<typeof talkViewRow>;
export const talkViewKey = (row: Pick<TalkViewRow, "machine_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: "TALK_VIEW" });

// 実行の会話ログの位置の桁（バイトの位置が入る）
const TALK_OFFSET_DIGITS = 16;
/** 実行の会話ログのチャンクの行のソートキーの頭（この後ろに位置が付く） */
export const talkChunkPrefix = (sessionId: string, talk: string): string => `TALK#${sessionId}#${talk}#`;
// 実行の会話ログのチャンク（MACHINE#<マシン> / TALK#<セッションの ID>#<会話の ID>#<位置>。#1458）。手元の会話の行とは別に置き、手元の会話を読む所は読まない。
// 作った後に書き換えない。本文はバイト列のまま持つ（会話を加工しない）。次に受ける位置は、最後のチャンクの終わり
export const talkChunkRow = versionlessRow(1, {
  machine_id: idOf("mch"),
  session_id: idOf("ses"),
  talk: talkId,
  offset: z.int().min(0),
  length: z.int().min(1),
  sha256: sha256Hex,
  received_at: utcDateTime,
  body: z.instanceof(Uint8Array),
  expire_at: expireAt,
});
export type TalkChunkRow = z.infer<typeof talkChunkRow>;
export const talkChunkKey = (row: Pick<TalkChunkRow, "machine_id" | "session_id" | "talk" | "offset">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `${talkChunkPrefix(row.session_id, row.talk)}${String(row.offset).padStart(TALK_OFFSET_DIGITS, "0")}` });

// PC の 2 つのファイルが持ち、各コンテナへ渡すスコープ。画面から 1 つのキーずつ変える先でもある。
// コンテナのスコープは NDF が廃止したので（#1196）、ここに無い
export const ndfPcFileScope = z.enum(["user", "pc"]);
export type NdfPcFileScope = z.infer<typeof ndfPcFileScope>;
// 画面から変えられるスコープ。リポジトリの変更は、まとめて Pull Request にする
export const ndfWritableScope = z.enum([...ndfPcFileScope.options, "repo"]);
export type NdfWritableScope = z.infer<typeof ndfWritableScope>;
// 画面から書く値（値の JSON の文字列）の上限
export const NDF_WRITTEN_VALUE_MAX = 1_000;
// 画面に返す変更の数の上限（新しい順）
export const NDF_CHANGES_SHOWN_MAX = 100;
export const ndfWrittenValue = z.string().min(1).max(NDF_WRITTEN_VALUE_MAX);
export const ndfWrittenSetting = z.strictObject({ key: ndfSettingKey, value: ndfWrittenValue });
export type NdfWrittenSetting = z.infer<typeof ndfWrittenSetting>;

// ユーザーの設定の正本の行（USER#<利用者> / NDF_SETTINGS）。version は、PC が受け取ったかを比べる版でもある
export const ndfUserSettingsRow = overwriteRow(1, { user_id: idOf("usr"), values: z.array(ndfWrittenSetting).max(NDF_SETTINGS_MAX), updated_at: utcDateTime });
export type NdfUserSettingsRow = z.infer<typeof ndfUserSettingsRow>;
export const ndfUserSettingsKey = (row: Pick<NdfUserSettingsRow, "user_id">): RowKey => ({ pk: `USER#${row.user_id}`, sk: "NDF_SETTINGS" });

// PC がユーザーの設定を受け取った結果の行（MACHINE#<マシン> / NDF_USER）。settings_version は最後に試した版で、problem は書けなかった理由（書けたら null）。
// reported_at はその結果を最初に知らせた時刻で、同じ結果の知らせ直しでは進めない（#967）
export const ndfUserReceiptRow = overwriteRow(1, { machine_id: idOf("mch"), settings_version: z.int().min(1), problem: z.string().max(NDF_SETTING_TEXT_MAX).nullable(), reported_at: utcDateTime });
export type NdfUserReceiptRow = z.infer<typeof ndfUserReceiptRow>;
export const ndfUserReceiptKey = (row: Pick<NdfUserReceiptRow, "machine_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: "NDF_USER" });

// 変更 1 つの行。所有PC の変更は MACHINE#<マシン>、ユーザーの変更は USER#<利用者> の下の NDF_CHANGE#<変更の ID>。value が null なら削除。
// place（見る場所）を持つ行は、廃止したコンテナのスコープの変更で、MACHINE#<マシン> の下の NDF_CHANGE_IN#<変更の ID> にある。新しくは作らず、
// 残っている行は PC へ渡さずに取り消し、画面にも返さない（#1196）。期限で消えたら place を消す。
// pending 渡す前・handed PC に渡した（結果待ち）・applied 反映した（ユーザーの変更は保存した）・conflict 待つ間に PC かコンテナの値が変わった・
// failed PC かコンテナの NDF が断った・withdrawn 取り下げたか、後の変更に置き換えたか、コンテナが無くなった。expected は画面で見ていた値、current は断ったときの値。
// settings_version は、ユーザーの変更を保存した版
export const ndfChangeState = z.enum(["pending", "handed", "applied", "conflict", "failed", "withdrawn"]);
export type NdfChangeState = z.infer<typeof ndfChangeState>;
const seenValue = z.string().min(1).max(NDF_SETTING_VALUE_MAX).nullable();
export const ndfChangeRow = overwriteRow(1, {
  change_id: idOf("nsc"),
  user_id: idOf("usr"),
  machine_id: idOf("mch").nullable(),
  place: containerId.optional(),
  key: ndfSettingKey,
  value: ndfWrittenValue.nullable(),
  expected: seenValue,
  state: ndfChangeState,
  current: seenValue,
  text: z.string().max(NDF_SETTING_TEXT_MAX),
  settings_version: z.int().min(1).nullable(),
  created_at: utcDateTime,
  updated_at: utcDateTime,
  expire_at: expireAt,
});
export type NdfChangeRow = z.infer<typeof ndfChangeRow>;
export const ndfChangeKey = (row: Pick<NdfChangeRow, "change_id" | "user_id" | "machine_id" | "place">): RowKey => ({
  pk: row.machine_id === null ? `USER#${row.user_id}` : `MACHINE#${row.machine_id}`,
  sk: `${row.place === undefined ? "NDF_CHANGE" : "NDF_CHANGE_IN"}#${row.change_id}`,
});

// リポジトリの変更 1 回分の行（MACHINE#<マシン> / NDF_PULL#<変更の ID>）。まとめて 1 つの Pull Request にする。place は、値を見ていたセッション。
// pending 渡す前・handed PC に渡した（結果待ち）・open Pull Request が開いている・merged マージした・closed マージせずに閉じた・unchanged 宛て先の値がもう同じ・
// conflict 宛て先の値が画面で見ていた値と違う（conflicts に今の値）・failed 作れなかった・withdrawn 取り下げた。updated_at は、open の間は最後に GitHub で確かめた時刻
export const NDF_PULL_CHANGES_MAX = 50;
export const ndfRepositoryChange = z.strictObject({ key: ndfSettingKey, value: ndfWrittenValue.nullable(), expected: seenValue });
export type NdfRepositoryChange = z.infer<typeof ndfRepositoryChange>;
export const ndfPullState = z.enum(["pending", "handed", "open", "merged", "closed", "unchanged", "conflict", "failed", "withdrawn"]);
export type NdfPullState = z.infer<typeof ndfPullState>;
export const ndfPullProblem = z.enum(["github_login_required", "repo_not_writable", "repo_not_allowed", "clone_failed", "push_refused", "setting_refused", "pull_request_failed"]);
export type NdfPullProblem = z.infer<typeof ndfPullProblem>;
// プロジェクトの Dockerfile（主リポジトリの .ndf/session.Dockerfile）の大きさの上限（バイト。UTF-8）。守りの検査（packages/core の session-dockerfile.ts）もこれで測る
export const SESSION_DOCKERFILE_MAX_BYTES = 64 * 1024;
const dockerfileText = z.string().min(1).max(SESSION_DOCKERFILE_MAX_BYTES);
// リポジトリの変更で、プロジェクトの Dockerfile を書くこと（docs/nd-factory/detail/session-images.md の「編集のしかた」）。content は書く中身で、null なら消す。
// expected は、フロントが見ていた中身の SHA-256（UTF-8 の中身の 16 進）で、無いと見ていたか、まだ読んでいなければ null。宛て先の今の中身と違えば書かない
export const ndfDockerfileChange = z.strictObject({ content: dockerfileText.nullable(), expected: sha256Hex.nullable() });
export type NdfDockerfileChange = z.infer<typeof ndfDockerfileChange>;
// PC が返す中身。number は Pull Request の番号（無ければ null）、text は失敗の理由。
// dockerfile_conflict は、宛て先の Dockerfile がフロントの見ていた中身と違ったときだけ付け、宛て先の今の中身（無ければ null）を持つ
export const ndfPullOutcome = {
  number: z.int().min(1).nullable(),
  conflicts: z.array(z.strictObject({ key: ndfSettingKey, current: seenValue })).max(NDF_PULL_CHANGES_MAX),
  dockerfile_conflict: z.strictObject({ current: dockerfileText.nullable() }).optional(),
  problem: ndfPullProblem.nullable(),
  text: z.string().max(NDF_SETTING_TEXT_MAX),
};
export const ndfPullRow = overwriteRow(1, {
  change_id: idOf("nsc"),
  user_id: idOf("usr"),
  machine_id: idOf("mch"),
  project_id: idOf("prj"),
  place: idOf("ses"),
  repository: githubRepo,
  // ndf設定の変更。Dockerfile だけを変えるときは空
  changes: z.array(ndfRepositoryChange).max(NDF_PULL_CHANGES_MAX),
  // プロジェクトの Dockerfile の変更。変えなければ無い
  dockerfile: ndfDockerfileChange.optional(),
  state: ndfPullState,
  ...ndfPullOutcome,
  created_at: utcDateTime,
  updated_at: utcDateTime,
  expire_at: expireAt,
});
export type NdfPullRow = z.infer<typeof ndfPullRow>;
export const ndfPullKey = (row: Pick<NdfPullRow, "machine_id" | "change_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `NDF_PULL#${row.change_id}` });

// ---- NDF の認証（#626。machine-auth.md の「フロントからの認証」） ----

// 画面から暗号文を戻す種類
export const SEALED_AUTH_KINDS: readonly NdfAuthKind[] = ["claude"];
// 状態: 未設定 unset・設定済み ready・再ログインが必要 relogin
export const ndfAuthState = z.enum(["unset", "ready", "relogin"]);
export type NdfAuthState = z.infer<typeof ndfAuthState>;
// ndf relay account list の行の種類。oauth ログインしたアカウント・api_key API キー（#1238）
export const ndfRelayAccountKind = z.enum(["oauth", "api_key"]);
// ndf relay account list の行の状態（NDF の文言を符号にしたもの）。usable 使える・limited 上限・unknown 残量不明・unreadable 使用率を取れなかった・
// relogin 再登録が要る・broken 登録を読めない
export const ndfRelayAccountState = z.enum(["usable", "limited", "unknown", "unreadable", "relogin", "broken"]);
export type NdfRelayAccountState = z.infer<typeof ndfRelayAccountState>;
const ndfUsagePercent = z.int().min(0).max(100).nullable();
// ndf relay account list の 1 行の写し（#1238）。並びは NDF の項目の順。token は持たない。メールアドレスと組織の名前は、持ち主本人だけが読める（runner.md の決定 226）
export const ndfRelayAccount = z.strictObject({
  kind: ndfRelayAccountKind,
  email: z.string().max(320).nullable(),
  org_name: z.string().max(200).nullable(),
  state: ndfRelayAccountState,
  // 使った割合（%）。percent は NDF が使えるかを決める値、five_hour と seven_day は 5 時間と 7 日の枠。取れなければ null
  percent: ndfUsagePercent,
  five_hour: ndfUsagePercent,
  seven_day: ndfUsagePercent,
  five_hour_resets_at: utcDateTime.nullable(),
  seven_day_resets_at: utcDateTime.nullable(),
  pinned: z.boolean(),
  // 値を読んだ時刻と、読めなかった理由の符号（NDF の error）
  fetched_at: utcDateTime.nullable(),
  error: z.string().min(1).max(200).nullable(),
});
export type NdfRelayAccount = z.infer<typeof ndfRelayAccount>;
// マシンが知らせる認証 1 つの状態。名前は Claude アカウントだけが持つ。token は持たない（runner.md の決定 226）
export const ndfAuthStatus = z.strictObject({
  kind: ndfAuthKind,
  name: ndfAccountName.nullable(),
  state: ndfAuthState,
  // 使用率（%）と戻る時刻。分からなければ null
  usage_percent: ndfUsagePercent,
  resets_at: utcDateTime.nullable(),
  // GitHub のログインに、CI の定義を変える権限（workflow）が無い。有るときと、権限の一覧を読めないときは付けない（#781）
  workflow_missing: z.literal(true).optional(),
  // Claude アカウントの ndf relay account list の行（#1238）。この項目を送らない前の版の nd ランタイムでは無い
  account: ndfRelayAccount.optional(),
});
export type NdfAuthStatus = z.infer<typeof ndfAuthStatus>;

// P-256 の公開鍵（非圧縮の 65 バイト）と、暗号文の各部の base64url
const base64url = (min: number, max: number) => z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${String(min)},${String(max)}}$`));
export const authPublicKey = base64url(87, 87);
// 復号した認証コードの上限（バイト）
export const SEALED_PLAIN_MAX = 4_096;
// ブラウザーで暗号化した認証コード。epk は使い捨ての公開鍵、iv は 12 バイト、data は AES-256-GCM の暗号文とタグ
export const sealedCode = z.strictObject({ epk: authPublicKey, iv: base64url(16, 16), data: base64url(22, Math.ceil(((SEALED_PLAIN_MAX + 16) * 4) / 3)) });
export type SealedCode = z.infer<typeof sealedCode>;
// 同じ形で包んだ、1 つのセッションに渡すシークレットの一覧。1 件 4,096 バイトまでの 64 件が、JSON の書き方で伸びても入る長さ
const SEALED_SECRETS_DATA_MAX = 3_000_000;
export const sealedSecrets = z.strictObject({ epk: authPublicKey, iv: base64url(16, 16), data: z.string().min(22).max(SEALED_SECRETS_DATA_MAX).regex(/^[A-Za-z0-9_-]+$/) });
export type SealedSecrets = z.infer<typeof sealedSecrets>;

// ログイン 1 回の進み。requested 画面が始めた → waiting マシンが URL を出した → sent 暗号文を置いた → received マシンが受け取った（暗号文を消した）→ succeeded・failed
export const authLoginState = z.enum(["requested", "waiting", "sent", "received", "succeeded", "failed"]);
export type AuthLoginState = z.infer<typeof authLoginState>;
// 失敗の種類。expired 10 分を過ぎた・cancelled 画面で取り消した・rejected 違うコードか拒まれた・account_in_use 使うセッションが動いていて登録し直せないか外せない・
// cli_missing CLI が無い・cli_failed CLI がほかの理由で終わった・image_failed 初回の準備（コンテナのイメージの組み立て）に失敗した・
// ndf_mismatch NDF の結果 JSON の形が nd ランタイムの読む形と違う
export const authLoginProblem = z.enum(["expired", "cancelled", "rejected", "account_in_use", "cli_missing", "cli_failed", "image_failed", "ndf_mismatch"]);
export type AuthLoginProblem = z.infer<typeof authLoginProblem>;
// ログインの期限（秒）。ログインのプロセスも 10 分で終わる。マシンが準備を知らせている間は、知らせるたびに延ばし、URL を出した時点から数え直す（#691）
export const AUTH_LOGIN_TTL_SECONDS = 600;
// マシンがログインを受け取った後の、URL を出すまでの段階。image 初回の準備（コンテナのイメージの組み立て）・starting ログインの CLI を起こしている
export const authLoginPhase = z.enum(["image", "starting"]);
export type AuthLoginPhase = z.infer<typeof authLoginPhase>;
// イメージの組み立ての段（済んだ段の数と全体の数）
export const imageBuildSteps = z.strictObject({ step: z.int().min(0).max(1_000), total: z.int().min(1).max(1_000) });

// ログイン 1 回か、認証を外す指示 1 回（MACHINE#<マシン> / AUTH#<ログインの ID>）。上書き。10 分で TTL で消え、読み手も期限を過ぎた行の暗号文を渡さない
export const authLoginRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  login_id: idOf("aul"),
  kind: ndfAuthKind,
  name: ndfAccountName.nullable(),
  state: authLoginState,
  // 認証を外す指示なら付ける。requested からそのまま succeeded・failed へ進む
  removal: z.literal(true).optional(),
  // 取り消したログインの CLI を、マシンが止め終えた
  stopped: z.literal(true).optional(),
  // マシンが出した認可の URL・デバイスのコード・このログインだけの公開鍵。出す前は null
  url: authUrl.nullable(),
  user_code: authUserCode.nullable(),
  public_key: authPublicKey.nullable(),
  // 画面が置いた暗号文。マシンが受け取るか、閉じたら null にする
  sealed: sealedCode.nullable(),
  problem: authLoginProblem.nullable(),
  // マシンが知らせた準備の段階と、イメージの組み立ての段（分からなければ null）。最後に知らせた時刻と、初回の準備を始めた時刻（#691）
  phase: authLoginPhase.optional(),
  build_steps: imageBuildSteps.nullable().optional(),
  phase_reported_at: utcDateTime.optional(),
  image_started_at: utcDateTime.optional(),
  created_at: utcDateTime,
  updated_at: utcDateTime,
  expire_at: expireAt,
});
export type AuthLoginRow = z.infer<typeof authLoginRow>;
export const authLoginKey = (row: Pick<AuthLoginRow, "machine_id" | "login_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `AUTH#${row.login_id}` });

// マシンが最後に知らせた認証の状態（MACHINE#<マシン> / AUTHS）。上書き
export const authStatesRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  items: z.array(ndfAuthStatus).max(NDF_AUTHS_MAX),
  reported_at: utcDateTime,
});
export type AuthStatesRow = z.infer<typeof authStatesRow>;
export const authStatesKey = (row: Pick<AuthStatesRow, "machine_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: "AUTHS" });

// ---- PC の認証情報の転送（#1505。docs/nd-factory/secret-transfer.md の「操作と行」） ----

// 探す依頼の進み。requested フロントが依頼した → scanned マシンが候補を返した
export const secretScanState = z.enum(["requested", "scanned"]);
export type SecretScanState = z.infer<typeof secretScanState>;
// 探した結果を残す長さ（秒）。名前と場所はサーバーに 1 日だけ残す
export const SECRET_SCAN_TTL_SECONDS = 86_400;

// 確定の行の進み。confirmed 本人が確定した → delivered マシンが値を送り、候補ごとの登録を終えた
export const secretTransferState = z.enum(["confirmed", "delivered"]);
export type SecretTransferState = z.infer<typeof secretTransferState>;
// 確定から、マシンが値を送れる長さ（秒）。過ぎた確定の値は受けない（secret-transfer.md の「値の届け方」）
export const SECRET_TRANSFER_DELIVER_SECONDS = 600;
// 1 回の確定で送れる候補の数。1 セッションへ渡すシークレットの数（SESSION_SECRETS_MAX）と同じにする（packages/contracts/test/local-operations.test.ts が確かめる）
export const SECRET_TRANSFER_ENTRIES_MAX = 64;

// 候補 1 件の登録先。candidate は探した結果の候補の並びの番号。置き場は利用者かチームで、team_id はチームの置き場のときだけ持つ。
// replace は同じ名前の登録済みの値を置き換えるか。置き場と team_id が食い違う行は、受け取りの関数が not_found で断る（入力欄に refine を使わない決まり）
export const secretTransferTarget = z.strictObject({
  candidate: z.int().min(0).max(SECRET_CANDIDATES_MAX - 1),
  holder: z.enum(["user", "team"]),
  team_id: idOf("team").nullable(),
  name: secretName,
  project_ids: z.array(idOf("prj")).max(100),
  delivery: secretDelivery,
  replace: z.boolean(),
});
export type SecretTransferTarget = z.infer<typeof secretTransferTarget>;

// 「ndf-home」のセッションの AI が書いた転送の案（secret-transfer.md の「相談しながら送る」）。行は候補の番号・登録先と、行ごとの理由の文だけで、値の欄を形の上で持たない。
// 確定は、フロントが案を初期値に出した行を人が確定したときだけで、案そのものは何も送らない
export const SECRET_PLAN_NOTE_MAX = 200;
export const secretTransferPlanEntry = z.strictObject({ ...secretTransferTarget.shape, note: z.string().min(1).max(SECRET_PLAN_NOTE_MAX) });
export type SecretTransferPlanEntry = z.infer<typeof secretTransferPlanEntry>;
// session_id は案を書いたセッション
export const secretTransferPlan = z.strictObject({ session_id: idOf("ses"), entries: z.array(secretTransferPlanEntry).min(1).max(SECRET_TRANSFER_ENTRIES_MAX), created_at: utcDateTime });
export type SecretTransferPlan = z.infer<typeof secretTransferPlan>;

// 探す依頼 1 回と、マシンが返した候補（MACHINE#<マシン> / SECRET_SCAN#<依頼の ID>）。上書き。候補は名前・種類・場所・大きさ・推す扱いだけで、値の欄を形の上で持たない
export const secretScanRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  scan_id: idOf("scn"),
  state: secretScanState,
  candidates: z.array(secretCandidate).max(SECRET_CANDIDATES_MAX),
  scanned_at: utcDateTime.nullable(),
  // 「ndf-home」のセッションの AI の案。セッションの中のコマンドで探した結果だけが持つ（無ければ無い）
  plan: secretTransferPlan.optional(),
  created_at: utcDateTime,
  updated_at: utcDateTime,
  expire_at: expireAt,
});
export type SecretScanRow = z.infer<typeof secretScanRow>;
export const secretScanKey = (row: Pick<SecretScanRow, "machine_id" | "scan_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `SECRET_SCAN#${row.scan_id}` });


// ---- GitHub の仲立ち（#1597。docs/nd-factory/mission-work.md の「読み書きの範囲と守り」） ----

/** GitHub のリポジトリの数値の ID。名前と持ち主が変わっても変わらない */
export const githubRepositoryId = z.int().min(1);
export const githubVisibility = z.enum(["private", "internal", "public"]);
export type GithubVisibility = z.infer<typeof githubVisibility>;
export const PUBLICATION_BODY_MAX = 20_000;
const publicationBody = z.string().min(1).max(PUBLICATION_BODY_MAX);
/** 公開か internal のリポジトリへ出す文。Issue を作るか、Issue か Pull Request にコメントする */
export const githubPublication = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("issue"), title: z.string().trim().min(1).max(HANDOVER_TITLE_MAX), body: publicationBody }),
  z.strictObject({ action: z.literal("comment"), number: z.int().min(1), body: publicationBody }),
]);
export type GithubPublication = z.infer<typeof githubPublication>;

// 依頼の進み。asked 仲立ちが頼んだ → allowed 本人が許した / denied 断った。公開の文は、許した後に sending マシンへ 1 回だけ渡した → sent 出した / failed 出せなかった
export const githubRequestState = z.enum(["asked", "allowed", "denied", "sending", "sent", "failed"]);
export type GithubRequestState = z.infer<typeof githubRequestState>;
/** 出せなかった理由。repository_changed は宛先か公開の範囲が読んだときと違う、unknown は出せたか分からない */
export const githubSendProblem = z.enum(["repository_changed", "failed", "unknown"]);
export type GithubSendProblem = z.infer<typeof githubSendProblem>;
/** 依頼と許可を残す長さ（秒）。最後に変わってから 7 日 */
export const GITHUB_REQUEST_TTL_SECONDS = 7 * 86_400;

// ミッションのセッションが GitHub へ書く前の、本人への依頼 1 件（MACHINE#<マシン> / GITHUB#<セッション>#<依頼の ID>）。上書き。
// publication が null なら書き込み先の許可で、許可はこのセッションの間だけ効き、取り消せる
export const githubRequestRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  session_id: idOf("ses"),
  request_id: uuid,
  repository: githubRepo,
  repository_id: githubRepositoryId,
  visibility: githubVisibility,
  publication: githubPublication.nullable(),
  state: githubRequestState,
  // 本人の答えを、マシンへ渡したか
  delivered: z.boolean(),
  url: issueUrl.nullable(),
  problem: githubSendProblem.nullable(),
  created_at: utcDateTime,
  updated_at: utcDateTime,
  expire_at: expireAt,
});
export type GithubRequestRow = z.infer<typeof githubRequestRow>;
export const githubRequestKey = (row: Pick<GithubRequestRow, "machine_id" | "session_id" | "request_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `GITHUB#${row.session_id}#${row.request_id}` });

// 候補 1 件の結果。registered は新しく登録した、replaced は登録済みの値を置き換えた、refused は登録しなかった（reason に理由）
export const secretTransferStatus = z.enum(["registered", "replaced", "refused"]);
// 登録しなかった理由。断る名前と値の 3 つはフロントからの登録と同じコード。name_taken は置き換えを選ばずに同じ名前があった、
// not_found は置き場か渡すプロジェクトに書けない、unreadable は PC で値を読めなかった、not_copyable は「写す」でない候補、conflict は並んだ書き込みに外れた
export const secretTransferProblem = z.enum(["name_not_allowed", "cloud_key_not_allowed", "value_too_long", "name_taken", "not_found", "unreadable", "not_copyable", "conflict"]);
export type SecretTransferProblem = z.infer<typeof secretTransferProblem>;
export const secretTransferResult = z.strictObject({ status: secretTransferStatus, reason: secretTransferProblem.nullable(), secret_id: idOf("sec").nullable() });
export type SecretTransferResult = z.infer<typeof secretTransferResult>;

// 確定した候補 1 件。kind・location・source_name は探した結果の候補から写したもので、マシンはこれで値を読む。値の欄は形の上で持たない
export const secretTransferEntry = z.strictObject({
  target: secretTransferTarget,
  kind: secretKind,
  location: secretLocation,
  // PC での名前（環境変数の名前か、ファイルを指す名前）。登録する名前は target.name
  source_name: secretName.nullable(),
  result: secretTransferResult.nullable(),
});
export type SecretTransferEntry = z.infer<typeof secretTransferEntry>;

// 本人が確定した転送 1 回（MACHINE#<マシン> / SECRET_TRANSFER#<確定の ID>）。上書き。マシンが値を送れるのは deliver_by までの 1 回だけで、
// 受けたら delivered にして候補ごとの結果を書く。名前と場所は探した結果と同じく 1 日で消す
export const secretTransferRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  transfer_id: idOf("stf"),
  // 確定した本人。受け取りの関数は、この人の書ける置き場にだけ登録する
  user_id: idOf("usr"),
  scan_id: idOf("scn"),
  state: secretTransferState,
  entries: z.array(secretTransferEntry).min(1).max(SECRET_TRANSFER_ENTRIES_MAX),
  deliver_by: utcDateTime,
  delivered_at: utcDateTime.nullable(),
  created_at: utcDateTime,
  updated_at: utcDateTime,
  expire_at: expireAt,
});
export type SecretTransferRow = z.infer<typeof secretTransferRow>;
export const secretTransferKey = (row: Pick<SecretTransferRow, "machine_id" | "transfer_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `SECRET_TRANSFER#${row.transfer_id}` });

// ---- 設定の案（#1598。docs/nd-factory/detail/api.md の「設定の案」） ----

// 1 つの案の変更の数の上限
export const SETTING_PLAN_CHANGES_MAX = 10;
// プロジェクトに足すサブのリポジトリの数の上限（projects.create と同じ）
const SETTING_SUB_REPOSITORIES_MAX = 10;
const settingName = z.string().min(1).max(100);

// 案に書ける変更の種類。種類ごとに、確定のときに呼ぶフロントの操作が 1 つ決まる（値の正しさはその操作の形が照らす）。
// 移し・席・招待・削除・PC の登録と解除・シークレットの値の種類は無い（人に限ったままにするもの）
export const settingChange = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("team_create"), name: settingName }),
  z.strictObject({ kind: z.literal("team_rename"), team_id: idOf("team"), name: settingName }),
  z.strictObject({ kind: z.literal("project_create"), team_id: idOf("team"), name: settingName, primary_repository: githubRepo, sub_repositories: z.array(githubRepo).max(SETTING_SUB_REPOSITORIES_MAX).optional() }),
  z.strictObject({ kind: z.literal("project_rename"), project_id: idOf("prj"), name: settingName }),
  z.strictObject({
    kind: z.literal("account"),
    display_name: z.string().min(1).max(32).optional(),
    locale: z.enum(["ja", "en"]).optional(),
    conversation_language: conversationLanguage.optional(),
    time_zone: timeZone.optional(),
    color_theme: colorTheme.optional(),
  }),
  z.strictObject({ kind: z.literal("machine_team"), machine_id: idOf("mch"), team_id: idOf("team"), use: z.enum(["on", "off_keep", "off_stop"]) }),
  z.strictObject({ kind: z.literal("machine_concurrency"), machine_id: idOf("mch"), container: z.int().min(1).max(CONTAINER_CONCURRENCY_MAX), machine: z.int().min(1).max(MACHINE_CONCURRENCY_MAX).nullable() }),
]);
export type SettingChange = z.infer<typeof settingChange>;

// 変える前の値 1 つ。鍵は変更の種類の項目の名前で、知っている鍵だけを持つ（record にすると、応答を読む側が知らない項目を落とせない）
const settingBeforeValue = z.union([z.string(), z.int(), z.null()]).optional();
const settingBefore = z.strictObject({
  name: settingBeforeValue,
  display_name: settingBeforeValue,
  locale: settingBeforeValue,
  conversation_language: settingBeforeValue,
  time_zone: settingBeforeValue,
  color_theme: settingBeforeValue,
  use: settingBeforeValue,
  container: settingBeforeValue,
  machine: settingBeforeValue,
});

// 変更 1 件。before は案を書いたときの値（確定のときに今の値と照らす。作るものは空）、names は対象の呼び名（フロントに出す）
export const settingPlanChange = z.strictObject({
  change: settingChange,
  before: settingBefore,
  names: z.strictObject({ team: z.string().nullable(), project: z.string().nullable(), machine: z.string().nullable() }),
  // open は確定を待つ、applied は変えた、reverted は「元に戻す」で戻した
  state: z.enum(["open", "applied", "reverted"]),
});
export type SettingPlanChange = z.infer<typeof settingPlanChange>;

// 会話の AI が書いた設定の案 1 つ（USER#<利用者> / SETTING_PLAN#<案の ID>）。上書き。確定するまで何も変えない。
// direct は、確定なしで変えたもの（戻せる表示の好みだけ）。フロントに「元に戻す」を出す
export const settingPlanRow = overwriteRow(1, {
  user_id: idOf("usr"),
  plan_id: idOf("spl"),
  machine_id: idOf("mch"),
  session_id: idOf("ses"),
  direct: z.boolean(),
  changes: z.array(settingPlanChange).min(1).max(SETTING_PLAN_CHANGES_MAX),
  created_at: utcDateTime,
  updated_at: utcDateTime,
  expire_at: expireAt,
});
export type SettingPlanRow = z.infer<typeof settingPlanRow>;
export const settingPlanKey = (row: Pick<SettingPlanRow, "user_id" | "plan_id">): RowKey => ({ pk: `USER#${row.user_id}`, sk: `SETTING_PLAN#${row.plan_id}` });

// マシンが最後に知らせた開発コンテナの一覧（MACHINE#<マシン> / DEV_CONTAINERS）。上書き
export const devContainersRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  items: z.array(devContainer).max(DEV_CONTAINERS_MAX),
  reported_at: utcDateTime,
});
export type DevContainersRow = z.infer<typeof devContainersRow>;
export const devContainersKey = (row: Pick<DevContainersRow, "machine_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: "DEV_CONTAINERS" });

// 削除待ちのフラグの値（スパースインデックス purge-pending のパーティションキー。フラグを消すとインデックスから外れる）
export const PURGE_PENDING = "1";

// マシンの削除待ち（MACHINE#<マシン> / PURGE）。作ると消すだけ
export const purgeMarkRow = versionlessRow(1, {
  machine_id: idOf("mch"),
  user_id: idOf("usr"),
  deleted_at: utcDateTime,
  purge_pending: z.literal(PURGE_PENDING),
});
export type PurgeMarkRow = z.infer<typeof purgeMarkRow>;
export const purgeMarkKey = (row: PurgeMarkRow): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: "PURGE" });

// 段階が注意以上のマシンの見張り（MACHINE#<マシン> / STORAGE_WATCH）。定期ジョブが、連絡の途絶えたマシンを探す候補にする。段階が平常に戻ると消す。
// 定期ジョブが拾う行だけのスパースインデックス purge-pending に相乗りし、ソートキーで削除待ちと見分ける（索引を増やさない）
export const storageWatchRow = versionlessRow(1, {
  machine_id: idOf("mch"),
  user_id: idOf("usr"),
  purge_pending: z.literal(PURGE_PENDING),
});
export type StorageWatchRow = z.infer<typeof storageWatchRow>;
export const storageWatchKey = (row: Pick<StorageWatchRow, "machine_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: "STORAGE_WATCH" });

// ストレージの記録（MACHINE#<マシン> / STORAGE_LOG#<時刻>#<書き手>）。追記だけで、90 日で TTL。書き手は、推移と出来事を送った nd ランタイム（machine）・
// 知らせを確認した持ち主（owner）・途絶えの知らせを直したサーバー（server）
export const STORAGE_RECORD_TTL_SECONDS = 90 * 86_400;
export const storageRecordRow = versionlessRow(1, {
  machine_id: idOf("mch"),
  at: utcDateTime,
  source: z.enum(["machine", "owner", "server"]),
  lines: z
    .array(
      z.union([
        storageLogLine,
        // だれがどの入口（フロントのログインか、委任）で、どの知らせを確認したか。level は途絶えの知らせだけなら null
        z.object({ type: z.literal("acknowledged"), ...logAt, user_id: idOf("usr"), via: z.enum(["human", "delegation"]), level: storageAlertLevel.nullable(), silence: z.boolean() }),
        z.object({ type: z.literal("silence_explained"), ...logAt, since: utcDateTime, cause: storageSilenceCause }),
      ]),
    )
    .min(1)
    .max(STORAGE_LOG_MAX),
  expire_at: expireAt,
});
export type StorageRecordRow = z.infer<typeof storageRecordRow>;
export const storageRecordKey = (row: Pick<StorageRecordRow, "machine_id" | "at" | "source">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `STORAGE_LOG#${row.at}#${row.source}` });

// 利用者の削除待ち（USER#<利用者> / PURGE_USER）。利用者を消すトランザクション（users.delete）が作り、定期ジョブが消し終えたら消す
export const userPurgeMarkRow = versionlessRow(1, {
  user_id: idOf("usr"),
  requested_at: utcDateTime,
  purge_pending: z.literal(PURGE_PENDING),
});
export type UserPurgeMarkRow = z.infer<typeof userPurgeMarkRow>;
export const userPurgeMarkKey = (row: UserPurgeMarkRow): RowKey => ({ pk: `USER#${row.user_id}`, sk: "PURGE_USER" });

// チームの削除待ち（TEAM#<チーム> / PURGE_TEAM）。チームを消すトランザクション（teams.delete）が作り、定期ジョブが表 teams の
// チームの区切りの残りの行（招待・月の使った量・GitHub の導入など）を消し終えたら消す（#131）。索引には鍵の列で載り、チームの ID は区切りの鍵から読む
export const teamPurgeMarkRow = versionlessRow(1, {
  team_id: idOf("team"),
  requested_at: utcDateTime,
  purge_pending: z.literal(PURGE_PENDING),
});
export type TeamPurgeMarkRow = z.infer<typeof teamPurgeMarkRow>;
export const teamPurgeMarkKey = (row: TeamPurgeMarkRow): RowKey => ({ pk: `TEAM#${row.team_id}`, sk: "PURGE_TEAM" });

// 最終閲覧時刻（USER#<利用者> / LOCAL_READ）。マシンの行とは別の行にし、マシンの行の条件つきの書き込みと競合させない。1 日で TTL
export const readMarkRow = overwriteRow(1, {
  user_id: idOf("usr"),
  read_at: utcDateTime,
  expire_at: expireAt,
});
export type ReadMarkRow = z.infer<typeof readMarkRow>;
export const readMarkKey = (row: ReadMarkRow): RowKey => ({ pk: `USER#${row.user_id}`, sk: "LOCAL_READ" });

// 行の版の読み手と書き手。今の行はどれも版 1 で、前の版を持たない（新しい行なので旧形式の補いは要らない）
export const machineCodec = rowCodec({ latest: { version: 1, schema: machineRow }, writeVersion: 1, keyOf: machineKey });
export const storageWatchCodec = rowCodec({ latest: { version: 1, schema: storageWatchRow }, writeVersion: 1, keyOf: storageWatchKey });
export const storageRecordCodec = rowCodec({ latest: { version: 1, schema: storageRecordRow }, writeVersion: 1, keyOf: storageRecordKey });
export const registrationCodec = rowCodec({ latest: { version: 1, schema: registrationRow }, writeVersion: 1, keyOf: registrationKey });
export const machineCountCodec = rowCodec({ latest: { version: 1, schema: machineCountRow }, writeVersion: 1, keyOf: machineCountKey });
export const sessionNumberCodec = rowCodec({ latest: { version: 1, schema: sessionNumberRow }, writeVersion: 1, keyOf: sessionNumberKey });
export const retiredKeyCodec = rowCodec({ latest: { version: 1, schema: retiredKeyRow }, writeVersion: 1, keyOf: retiredKeyKey });
export const connectionCodec = rowCodec({ latest: { version: 1, schema: connectionRow }, writeVersion: 1, keyOf: connectionKey });
export const localSessionCodec = rowCodec({ latest: { version: 1, schema: localSessionRow }, writeVersion: 1, keyOf: localSessionKey });
export const chunkCodec = rowCodec({ latest: { version: 1, schema: chunkRow }, writeVersion: 1, keyOf: chunkKey });
export const tailCodec = rowCodec({ latest: { version: 1, schema: tailRow }, writeVersion: 1, keyOf: tailKey });
export const statusCodec = rowCodec({ latest: { version: 1, schema: statusRow }, writeVersion: 1, keyOf: statusKey });
export const runsCodec = rowCodec({ latest: { version: 1, schema: runsRow }, writeVersion: 1, keyOf: runsKey });
export const localInputCodec = rowCodec({
  latest: { version: 2, schema: localInputRow },
  previous: {
    version: 1,
    schema: localInputRowV1,
    upgrade: (row) => ({ ...row, schema_version: 2 }),
    // 画像を持つ行は版 1 で表せない。この書き手で書くと writeRow が value_lost で投げる
    downgrade: (row: LocalInputRow): z.infer<typeof localInputRowV1> => {
      const { images, ...previous } = row;
      void images;
      return { ...previous, schema_version: 1 };
    },
  },
  writeVersion: 1,
  keyOf: localInputKey,
});
// 画像を持つ行の書き手。画像を持つ行は、画像を受け取れる nd ランタイムがつながってからしかできない。そのバージョンは、版 2 を読める API と同じ反映で配るので、
// 前の読み手が版 2 の行に当たることは無く、画像を持たない行は反映の途中でも、API を前に戻しても読める
export const localInputWithImagesCodec = rowCodec({ latest: { version: 2, schema: localInputRow }, writeVersion: 2, keyOf: localInputKey });
export const sessionContainerCodec = rowCodec({ latest: { version: 1, schema: sessionContainerRow }, writeVersion: 1, keyOf: sessionContainerKey });
export const givenSecretCodec = rowCodec({ latest: { version: 1, schema: givenSecretRow }, writeVersion: 1, keyOf: givenSecretKey });
export const sessionQueueCodec = rowCodec({ latest: { version: 1, schema: sessionQueueRow }, writeVersion: 1, keyOf: sessionQueueKey });
export const sessionEditorCodec = rowCodec({ latest: { version: 1, schema: sessionEditorRow }, writeVersion: 1, keyOf: sessionEditorKey });
export const sessionHandoffCodec = rowCodec({ latest: { version: 1, schema: sessionHandoffRow }, writeVersion: 1, keyOf: sessionHandoffKey });
export const consultationDiffCodec = rowCodec({ latest: { version: 1, schema: consultationDiffRow }, writeVersion: 1, keyOf: consultationDiffKey });
export const ndfValuesCodec = rowCodec({ latest: { version: 1, schema: ndfValuesRow }, writeVersion: 1, keyOf: ndfValuesKey });
export const ndfSchemaCodec = rowCodec({ latest: { version: 1, schema: ndfSchemaRow }, writeVersion: 1, keyOf: ndfSchemaKey });
export const ndfViewCodec = rowCodec({ latest: { version: 1, schema: ndfViewRow }, writeVersion: 1, keyOf: ndfViewKey });
export const queueViewCodec = rowCodec({ latest: { version: 1, schema: queueViewRow }, writeVersion: 1, keyOf: queueViewKey });
export const talkViewCodec = rowCodec({ latest: { version: 1, schema: talkViewRow }, writeVersion: 1, keyOf: talkViewKey });
export const talkChunkCodec = rowCodec({ latest: { version: 1, schema: talkChunkRow }, writeVersion: 1, keyOf: talkChunkKey });
export const ndfUserSettingsCodec = rowCodec({ latest: { version: 1, schema: ndfUserSettingsRow }, writeVersion: 1, keyOf: ndfUserSettingsKey });
export const ndfUserReceiptCodec = rowCodec({ latest: { version: 1, schema: ndfUserReceiptRow }, writeVersion: 1, keyOf: ndfUserReceiptKey });
export const ndfChangeCodec = rowCodec({ latest: { version: 1, schema: ndfChangeRow }, writeVersion: 1, keyOf: ndfChangeKey });
export const ndfPullCodec = rowCodec({ latest: { version: 1, schema: ndfPullRow }, writeVersion: 1, keyOf: ndfPullKey });
export const githubRequestCodec = rowCodec({ latest: { version: 1, schema: githubRequestRow }, writeVersion: 1, keyOf: githubRequestKey });
export const secretScanCodec = rowCodec({ latest: { version: 1, schema: secretScanRow }, writeVersion: 1, keyOf: secretScanKey });
export const secretTransferCodec = rowCodec({ latest: { version: 1, schema: secretTransferRow }, writeVersion: 1, keyOf: secretTransferKey });
export const settingPlanCodec = rowCodec({ latest: { version: 1, schema: settingPlanRow }, writeVersion: 1, keyOf: settingPlanKey });
export const authLoginCodec = rowCodec({ latest: { version: 1, schema: authLoginRow }, writeVersion: 1, keyOf: authLoginKey });
export const authStatesCodec = rowCodec({ latest: { version: 1, schema: authStatesRow }, writeVersion: 1, keyOf: authStatesKey });
export const devContainersCodec = rowCodec({ latest: { version: 1, schema: devContainersRow }, writeVersion: 1, keyOf: devContainersKey });
export const purgeMarkCodec = rowCodec({ latest: { version: 1, schema: purgeMarkRow }, writeVersion: 1, keyOf: purgeMarkKey });
export const userPurgeMarkCodec = rowCodec({ latest: { version: 1, schema: userPurgeMarkRow }, writeVersion: 1, keyOf: userPurgeMarkKey });
export const teamPurgeMarkCodec = rowCodec({ latest: { version: 1, schema: teamPurgeMarkRow }, writeVersion: 1, keyOf: teamPurgeMarkKey });
export const readMarkCodec = rowCodec({ latest: { version: 1, schema: readMarkRow }, writeVersion: 1, keyOf: readMarkKey });
