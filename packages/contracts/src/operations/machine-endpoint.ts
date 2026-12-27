import { z } from "zod";
import { LOCAL_STATUS_MAX_BYTES, type LocalSessionStatus, parseLocalSessionStatus } from "../local-session-status.ts";
import { localEnvName } from "../rows/local/local-envs.ts";
import { subPatrolChange } from "../rows/local/sub-patrols.ts";
import { evaluatedFlag, FEATURE_FLAGS_MAX, ndfFlag } from "../feature-flags.ts";
import {
  agentId,
  authLoginPhase,
  authLoginProblem,
  authPublicKey,
  authUrl,
  authUserCode,
  NDF_AUTHS_MAX,
  ndfAccountName,
  ndfAuthKind,
  ndfAuthState,
  ndfAuthStatus,
  NDF_SETTING_TEXT_MAX,
  NDF_SETTING_VALUE_MAX,
  NDF_SETTINGS_MAX,
  ndfDefinitions,
  NDF_PULL_CHANGES_MAX,
  ndfPullOutcome,
  ndfPullState,
  ndfRepositoryChange,
  ndfDockerfileChange,
  ndfSettingKey,
  ndfSettingReading,
  ndfWrittenSetting,
  ndfWrittenValue,
  sealedCode,
  sealedSecrets,
  BATCH_BODY_LIMIT,
  BATCH_MAX_CHUNKS,
  branchName,
  imageBuildSteps,
  collectorState,
  DEV_CONTAINERS_MAX,
  devContainer,
  devContainerRequest,
  containerHostState,
  containerId,
  failureText,
  fileId,
  gapReason,
  handoffBody,
  handoffFacts,
  handoffName,
  INPUT_ANSWER_MAX, INPUT_IMAGES_MAX, inputAnswers, inputFailure, inputImageFacts, inputOrigin, inputQuestionId,
  keyStorage,
  localRole,
  localSessionStateShape,
  machineOs,
  machineStorage,
  offlineReason,
  STORAGE_LOG_MAX,
  storageAlertLevel,
  storageLogLine,
  OPEN_QUESTIONS_MAX,
  PLACES_MAX,
  placeState,
  questionAnswers,
  questionId,
  SESSION_CONTAINERS_MAX,
  SESSION_HANDOFFS_MAX,
  dockerProblem,
  projectImageProblem,
  repositoryFacts,
  machineOwnService,
  nodeSwitchProblem,
  runtimeUpdateProblem,
  consultation,
  CONSULTATION_DIFF_BYTES_MAX,
  CONSULTATION_MATERIALS_MAX,
  QUEUE_ITEMS_MAX,
  QUEUE_REASON_MAX,
  OWN_ISSUES_REPOSITORIES_MAX,
  ownIssuesFound,
  ownIssuesMore,
  ownIssuesRow,
  QUEUE_ADDS_MAX,
  queueAdd,
  queueOrder,
  QUEUE_RUNS_MAX,
  queueItem,
  queueRun,
  queueRunTarget,
  consultationDiff,
  diffBytes,
  handoverTexts,
  HANDOVER_ISSUES_MAX,
  issueUrl,
  sessionInstructionKind,
  sessionProblem,
  sessionContainerState,
  sessionName,
  sessionNumber,
  sessionQueue,
  sessionStep,
  stopLeft,
  talkId,
  unsavedWork,
  wrapperId,
  SECRET_TRANSFER_ENTRIES_MAX,
  secretTransferPlanEntry,
  githubPublication,
  githubRepositoryId,
  githubRequestRow,
  githubSendProblem,
  SESSION_CARRY_RECIPIENTS_MAX,
  signedReceivingKey,
  secretCheckResult,
  secretTransferResult,
  machineStopMark,
  machineStopOrder,
  machineStopProgress,
} from "../rows/local.ts";
import { SETTING_PLAN_CHANGES_MAX, sessionSettingChange, settingPlanChange } from "../rows/local/setting-proposals.ts";
import { ISSUE_STEP, sha256Hex, STOP_TEXT_MAX, uuid } from "../rows/common.ts";
import { ANSWER_REASON_MAX, approvalIssuer, approvalMaterial, askMaterial, askOption, deliveryReason, relayMaterial, VERIFY_STEPS_MAX } from "../rows/decisions.ts";
import { SECRET_VALUE_MAX_BYTES, secretDelivery, secretDescription, secretKind, secretName, secretToolId } from "../rows/secrets.ts";
import { SECRET_CANDIDATES_MAX, secretCandidate, secretLocation } from "../secret-sources.ts";
import { contextExtensionAnswer, contextExtensionResult, contextExtensionWait } from "../rows/local/context-extension.ts";
import { substitution } from "../rows/local/acceptance-environments.ts";
import { ACCEPTANCE_REPOSITORIES_MAX, ACCEPTANCE_TESTS_MAX, acceptanceTest, acceptanceTestId, acceptanceTestsHeading } from "../rows/local/acceptance-tests.ts";
import { browserEndReason, browserPurpose } from "../rows/local/browser-connections.ts";
import { MACHINE_TERMINALS_MAX, machineTerminals, TERMINALS_PER_SESSION } from "../rows/local/session-terminals.ts";
import { localBrowserOrigins } from "../rows/users.ts";
import { auditGithub } from "../rows/audit.ts";
import { featureUsageReport } from "../rows/saas.ts";
import { awsRoleArn, cloudName } from "../cloud-federation.ts";
import { idOf } from "../ids.ts";
import { SETTINGS_BACKUP_PATHS } from "../settings-backup.ts";
import { CARRY_LIMITS, CARRY_PARTS, type CarryPart } from "../session-carry.ts";
import { docPaths } from "../document-outline.ts";
import { sessionCommands } from "../session-commands.ts";
import { colorTheme, commitSha, conversationLanguage, githubRepo, issueTracker, timeZone, utcDateTime } from "../values.ts";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { missionToken } from "../tokens.ts";
import { ownedBy } from "./marks.ts";

// 手元のマシン向けの HTTP のルート（受け持つ子 #7。オーガナイザーのルートは #10 の organizers.ts）と、nd ランタイムが送る要求・応答の形。
// どの行（行の作り手 self）も操作の表の入力と結果の形を決めない。nd ランタイムのリクエストは dispatch を通らず、操作の表の「要素の配列」の決まり（I12）に
// 当てはまらないので、要求・応答・メタデータ・WebSocket の通知の形は、このファイルの zod の値として別に持つ
// （docs/nd-factory/detail/machine-conversations.md の「会話ログの照合」）
const { self } = ownedBy("#7");
const { self: selfApproval } = ownedBy("#8");
const { self: selfLocal } = ownedBy("#399");
const { self: selfInput } = ownedBy("#400");
const { self: selfContainer } = ownedBy("#617");
const { self: selfRegistration } = ownedBy("#619");
const { self: selfAuth } = ownedBy("#626");
const { self: selfUpdate } = ownedBy("#700");
const { self: selfSettings } = ownedBy("#752");
const { self: selfSecret } = ownedBy("#754");
const { self: selfCloud } = ownedBy("#1019");
const { self: selfHandoff } = ownedBy("#1162");
const { self: selfDiff } = ownedBy("#819");
const { self: selfScan } = ownedBy("#1505");
const { self: selfSetting } = ownedBy("#1598");
const { self: selfTalk } = ownedBy("#1458");
const { self: selfGithub } = ownedBy("#1597");
const { self: selfMessage } = ownedBy("#1983");
const { self: selfBackup } = ownedBy("#2119");
const { self: selfCarry } = ownedBy("#2256");
const { self: selfBrowser } = ownedBy("#2261");
const { self: selfCopy } = ownedBy("#2257");
const { self: selfReceiving } = ownedBy("#2248");
const { self: selfMission } = ownedBy("#2498");
const { self: selfConnector } = ownedBy("#2537");
const { self: selfCheck } = ownedBy("#2186");
const { self: selfAcceptance } = ownedBy("#2520");
const { self: selfUsage } = ownedBy("#2635");

export const MACHINE_ENDPOINT_OPERATIONS = [
  self("machine", "machine.heartbeats.create", "write"),
  // 同じ問いへ前の答えを送り直した依頼を、主体 system で操作の記録に残す
  selfApproval("machine", "machine.approvals.create", "write", { auditKeys: ["approval_id"] }),
  selfApproval("machine", "machine.approval_answers.list", "write"),
  selfApproval("machine", "machine.approval_answer_results.create", "write"),
  // バトラーかオーガナイザーが自分で答えた・人へ出した・取り下げた依頼を、返した者とともに操作の記録に残す
  selfApproval("machine", "machine.approval_triages.create", "write", { auditKeys: ["machine_id", "approval_id"] }),
  selfLocal("machine", "machine.local_messages.create", "write"),
  selfInput("machine", "machine.local_inputs.list", "write"),
  selfInput("machine", "machine.local_input_results.create", "write"),
  selfContainer("machine", "machine.session_instructions.list", "write"),
  selfContainer("machine", "machine.session_reports.create", "write"),
  selfRegistration("machine", "machine.registrations.create", "write"),
  selfRegistration("machine", "machine.registration_confirmations.create", "write"),
  selfAuth("machine", "machine.auth_logins.list", "write"),
  selfAuth("machine", "machine.auth_reports.create", "write"),
  selfUpdate("machine", "machine.runtime_updates.create", "write"),
  selfSettings("machine", "machine.ndf_setting_reports.create", "write"),
  selfSettings("machine", "machine.ndf_settings.list", "write"),
  selfSettings("machine", "machine.ndf_setting_results.create", "write"),
  // どのセッションへどのシークレットを渡したかを、操作の記録に残す
  selfSecret("machine", "machine.session_secrets.list", "write", { auditKeys: ["machine_id", "session_id", "secret_ids"] }),
  selfCloud("machine", "machine.cloud_tokens.list", "write", { auditKeys: ["machine_id", "session_id", "project_id", "token_ids"] }),
  // どのセッションへミッションの証明を発行したかを、操作の記録に残す
  selfMission("machine", "machine.mission_tokens.create", "write", { auditKeys: ["machine_id", "session_id"] }),
  // どのセッションへコネクタの証明を発行したかを、操作の記録に残す
  selfConnector("machine", "machine.connector_proofs.create", "write", { auditKeys: ["machine_id", "session_id"], reasons: [FEATURE_DISABLED] }),
  selfHandoff("machine", "machine.session_handoffs.create", "write", { auditKeys: ["machine_id", "session_id"] }),
  // どのセッションの引継ぎ文書を、どのセッションへ渡したかを、操作の記録に残す。本文は残さない
  selfHandoff("machine", "machine.session_handoffs.get", "write", { auditKeys: ["machine_id", "session_id", "from_session_id", "name"] }),
  // 起こす直前に、このマシンで動かしてよいかを確かめる。別の PC から移す準備の途中なら、同じトランザクションで元の PC の行を移動済みにする
  selfCarry("machine", "machine.session_carries.claim", "write", { auditKeys: ["machine_id", "session_id"] }),
  // 再開用のコピーの送り先を渡す・置き終えたことを受ける・受け取り先を渡す・受け取り終えたら消す。どのセッションの分かだけを残し、署名した URL は残さない
  selfCopy("machine", "machine.session_carries.create", "write", { auditKeys: ["machine_id", "session_id"] }),
  selfCopy("machine", "machine.session_carries.complete", "write", { auditKeys: ["machine_id", "session_id"] }),
  selfCopy("machine", "machine.session_carries.get", "write", { auditKeys: ["machine_id", "session_id"] }),
  selfCopy("machine", "machine.session_carries.settle", "write", { auditKeys: ["machine_id", "session_id"] }),
  // 受け取りキーの公開鍵を登録し、同じ持ち主のほかの所有PC の公開鍵を読む
  selfReceiving("machine", "machine.receiving_keys.create", "write"),
  selfReceiving("machine", "machine.receiving_keys.list", "write"),
  // 相談の push していない差分。本文とパスは記録に残さない
  selfDiff("machine", "machine.consultation_diffs.create", "write", { auditKeys: ["machine_id", "session_id"] }),
  // PC の認証情報の候補を探す依頼を読み、候補を返す。どの依頼に返したかだけを操作の記録に残し、名前と場所は残さない
  selfScan("machine", "machine.secret_scans.list", "write"),
  selfScan("machine", "machine.secret_scans.update", "write", { auditKeys: ["machine_id", "scan_ids"] }),
  // 確定した転送を読み、確定した候補の値を送る。どの確定に送ったかと、作るか置き換えたシークレットの ID だけを操作の記録に残し、名前・場所・値は残さない。
  // 値を受けるのは、暗号化だけができる受け取りの関数（secret-intake-fn）である
  selfScan("machine", "machine.secret_transfers.list", "write", { auditKeys: ["machine_id", "transfer_ids"] }),
  selfScan("machine", "machine.secret_transfers.deliver", "write", { auditKeys: ["machine_id", "transfer_id", "secret_ids"] }),
  // 「ndf-home」のセッションの中のコマンドが探した候補と、AI が書いた送るものを出す。どのセッションのどの探した結果と転送かだけを操作の記録に残し、名前と場所は残さない
  selfScan("machine", "machine.secret_transfer_plans.create", "write", { auditKeys: ["machine_id", "session_id", "scan_id", "transfer_id"] }),
  // シークレットの接続の確認の依頼を読み、結果の種類を返す。どの依頼かだけを操作の記録に残し、名前と結果は残さない
  selfCheck("machine", "machine.secret_checks.list", "write", { auditKeys: ["machine_id", "check_ids"] }),
  selfCheck("machine", "machine.secret_checks.update", "write", { auditKeys: ["machine_id", "check_id"] }),
  // ミッションのセッションが、今の設定を読むか、AI が書いた設定の案を出す。どのセッションのどの案かだけを操作の記録に残し、中身は残さない
  selfSetting("machine", "machine.setting_plans.create", "write", { auditKeys: ["machine_id", "session_id", "plan_id"] }),
  // 持ち主が開いた実行の会話の会話ログを、続きから送る（session-queues.md の「実行の会話の履歴」）。本文は記録に残さない
  selfTalk("machine", "machine.run_talk_messages.create", "write"),
  // GitHub の仲立ちが、本人への依頼・公開の文の結果・扱った書き込みを送り、許可と出してよい文を受け取る。宛先の名前と文は記録に残さない
  selfGithub("machine", "machine.github_requests.update", "write", { auditKeys: ["machine_id", "session_id"] }),
  // ミッションのセッションのオーガナイザーが、同じ持ち主の別のセッションのオーガナイザーへ文を送る。どのセッションからどのセッションへ送ったかを残し、文は残さない
  selfMessage("machine", "machine.session_messages.create", "write", { auditKeys: ["machine_id", "session_id", "to_session_id", "input_id"] }),
  // セッションの AI が、手元の Chrome への接続を頼む。どのセッションのどの接続を、どのオリジンで頼んだかを残し、目的の文は残さない
  selfBrowser("machine", "machine.browser_connections.create", "write", { auditKeys: ["machine_id", "session_id", "connection_id"] }),
  // セッションの、直前の接続が切れた理由と時刻を読む。どのセッションの分を読んだかだけを残す
  selfBrowser("machine", "machine.browser_connections.get", "write", { auditKeys: ["machine_id", "session_id"] }),
  // 受け入れテストの一覧を受ける。どのセッションの分を受けたかだけを残し、中身は残さない
  selfAcceptance("machine", "machine.acceptance_tests.create", "write", { auditKeys: ["machine_id", "session_id"] }),
  // 設定の控えの中身を受け取り、書いた結果を返す。中身と要約値は記録に残さない
  selfBackup("machine", "machine.settings_backups.get", "write"),
  selfBackup("machine", "machine.settings_backups.update", "write"),
  // SaaS オーナーの PC のセッションの中で、機能の使われ方を読む。読んだことだけを残す
  selfUsage("machine", "machine.feature_usage.get", "write"),
] as const;

// ---- コマンド 1 つの登録（#619） ----
// 登録コードを Bearer に載せ、端末キーで署名した proof を付ける（ath は登録コードの要約値）。token はまだ無い

// 見つけた: 登録コード・マシンの名前・OS・端末キー。登録済みのマシンは、そのマシンの ID を existing_machine_id に入れる
export const registrationClaimRequest = z.strictObject({
  name: z.string().min(1).max(64),
  os: machineOs,
  key_storage: keyStorage,
  registration_jwk: z.record(z.string(), z.unknown()),
  existing_machine_id: idOf("mch").optional(),
});
export type RegistrationClaimRequest = z.infer<typeof registrationClaimRequest>;
// 登録先のアカウントの表示の名前（端末に出す）と、更新になるか
export const registrationClaimResponse = z.strictObject({ account: z.string().max(32), update: z.boolean() });
export type RegistrationClaimResponse = z.infer<typeof registrationClaimResponse>;

// 確認: フロントの確認コード。null は端末で断った
export const registrationConfirmRequest = z.strictObject({ confirm_code: z.string().regex(/^\d{6}$/).nullable() });
export type RegistrationConfirmRequest = z.infer<typeof registrationConfirmRequest>;
// registered は新しい登録で、端末キーに結んだ token を返す。updated は登録済みのマシンの更新。declined は断った
export const registrationConfirmResponse = z.discriminatedUnion("result", [
  z.strictObject({ result: z.literal("registered"), token: z.string().min(1) }),
  z.strictObject({ result: z.literal("updated") }),
  z.strictObject({ result: z.literal("declined") }),
]);
export type RegistrationConfirmResponse = z.infer<typeof registrationConfirmResponse>;
// 拒みの理由。registration_invalid はコードが無い・違う・別の端末キー、registration_closed は期限切れ・使用済み・閉じた、
// confirm_code_mismatch は確認コードの違い（attempts_left を添える）
export const REGISTRATION_REJECT_REASONS = ["registration_invalid", "registration_closed", "confirm_code_mismatch"] as const;

// ---- 版と量の上限 ----

// nd ランタイムがすべての要求（WebSocket の $connect を含む）に載せるヘッダ。426 の応答のヘッダは ND-Runtime-Min-Version
export const RUNTIME_VERSION_HEADER = "ND-Runtime-Version";
export const RUNTIME_MIN_VERSION_HEADER = "ND-Runtime-Min-Version";

// サーバーが受ける最小の版の既定。形の互換を外す変更のときだけ人が上げる（反映のたびの nd ランタイムの版にしない）。
// 設置の設定の local.min_runtime_version で上げられる。0.3.0 は、PC のシェルの会話を送る版（0.2 台まで）を受けない最初の版（#744）
export const ND_RUNTIME_MIN_VERSION = "0.3.0";

// 同じヘッダの並びで、nd ランタイムが使える機能の名前を , でつないで知らせる。サービスは、機能の有無をこれで決める（runtime-update.md の「使える機能の知らせ」）。
// runtime_update はフロントの操作と自動の更新（#700）、consultation は相談のセッション、continue_run は止まった実行の続き、
// repository_settings はリポジトリの変更の受け取り（知らせない版は repositories を知らず、応答の全体を読めない）。
// cloud_tokens はクラウドの 1 時間の証明の受け取りと入れ替え（知らせない版のマシンでは、始めるページが更新を案内する）。
// images は会話の文に添えた画像の受け取り（知らせない版には、画像を添えた文を返さない）。
// handoff は引継ぎ文書の写しと、始める段階 handoff（#1162。知らせない版のマシンでは、「前のセッションから続ける」を選べない）。
// editor はセッションのエディターの接続チケットの受け取りと中継への接続（知らせない版のマシンでは、エディターを開けない）。
// consultation_diff は相談の push していない差分の送信と、読んだ差分の元と GitHub の先端を照らす push（#819。知らせない版のマシンでは、相談を始められない）。
// consultation_materials は相談の「材料を足す」の写し（#820。知らせない版のマシンでは、材料を選んだ相談を始められない）。
// handover は相談から既存のプロジェクトへ Issue を渡す指示 hand（#821。知らせない版のマシンでは、渡せない）。
// secret_transfer は PC の認証情報を探して確定した分を送る転送（#1505。知らせない版のマシンでは、「PC から転送」で選べず、更新を案内する）。
// session_dockerfile はリポジトリの変更でのプロジェクトの Dockerfile の書き込み（#1576。知らせない版のマシンには、Dockerfile の変更を受けない）。
// mission はミッションのセッション（#1596。セッションごとのブランチと、区切りのコミットの Pull Request とマージ。知らせない版のマシンでは、ミッションのセッションを始められない）。
// machine_stop はフロントから休ませる・戻す指示の受け取り（#1769。知らせない版のマシンには、指示を渡せない）。
// runtime_container は nd ランタイムのコンテナの配布物の受け取り（#1765。知らせない版は、更新の応答の auto_update を読めない）。
// repository_prepare はプロジェクトに足したリポジトリの .ndf/ の用意（#1601。知らせない版は prepare を知らず、応答の全体を読めない）。
// current_settings は「設定の案」の今の設定に足した値の読み取り（#2183。知らせない版は知らない項目で応答の全体を読めないので、足した値を載せない）。
// github_check は、結果の届かない公開の文を GitHub で探す依頼 checks の受け取り（#1985。知らせない版は checks を知らず、応答の全体を読めない）。GitHub の仲立ちを外した今の版は知らせず、前の版だけが知らせる。
// session_move は別の PC で再開するときの、再開用のコピーの受け渡し（#2247。知らせない版のマシンは、移す先に選べない）。
// context_extension は会話の量の上限の延長の待ちと答えの受け渡し（#2333。知らせない版には、始める指示に context_extension を付けない）。
// carry_list は移動済みのセッションの、引き継がなかったものの一覧だけに答える中継の接続（#2386。知らせない版は carry_only を知らず、応答の全体を読めない）。
// message_cancel は、渡し始めた後の文の取り消しを添えた応答の停止の受け取り（#2375。知らせない版は message_id を知らず、応答の全体を読めないので渡さない）。
// account_secrets はミッションのセッションへの、アカウントのシークレットの全部の受け取り（#2413。分けて届く組を受け取る。知らせない版のマシンでは、渡さずに始める）。
// direct_github は、ミッションのセッションの AI が本人のログインで直に push してマージすること（#2420。知らせない版には、これまでどおり push の指示を出す）。
// mission_token はミッションの証明の受け取りと差し替え（#2506。知らせない版のマシンには、発行しない）。
// approval_evidence は、承認の答えに付けた答えた時刻の受け取り（#2418。知らせない版は answered_at を知らず、応答の全体を読めない）。
// browser_finished は、手元の Chrome への接続が切れた理由 finished（AI が使い終わった）の読み取り（#2516。知らせない版は知らない理由で応答の全体を読めないので、page にして返す）。
// direct_transfer は、確定を待たずに始めた転送の結果と断る理由の読み取り（#2540。知らせない版は応答の全体を読めないので、前と同じく案として受ける）。
// secret_check はシークレットの接続の確認の依頼の受け取り（#2186。知らせない版には、印も依頼も渡さない）。
// own_issues は計画に無い自分の Issue / チケットを読む頼みと、計画に入れる頼みの受け取り（#2275・#2615。知らせない版には、どちらも頼まない）。
// editor_rename は、セッションのエディターからのファイルの名前の変更（#2674。知らせない版のマシンでは、フロントが頼まない）。
// mission_development は、ミッションのセッションを開発のセッションと同じに始めること（#2422。Docker・ndf run・計画・キュー・待機モード・引継ぎの写し。知らせない版のミッションのセッションでは、開発の操作を断る）。
// sub_patrols はサブリポジトリの巡回の変更の受け取り（#2840。知らせない版は sub_patrol を知らず、応答の全体を読めない）。
// 機能を足すときは、nd ランタイムが扱えるようにする変更で名前を足す。先に名前だけを足すときは、RUNTIME_FEATURES でなく RuntimeFeature に足す（nd ランタイムは RUNTIME_FEATURES の全部を知らせる）
export const RUNTIME_FEATURES_HEADER = "ND-Runtime-Features";
export const RUNTIME_FEATURES = ["runtime_update", "consultation", "continue_run", "repository_settings", "cloud_tokens", "images", "handoff", "editor", "consultation_diff", "consultation_materials", "handover", "secret_transfer", "session_dockerfile", "mission", "machine_stop", "runtime_container", "repository_prepare", "current_settings", "session_move", "context_extension", "carry_list", "message_cancel", "account_secrets", "direct_github", "mission_token", "approval_evidence", "browser_finished", "direct_transfer", "own_issues", "secret_check", "editor_rename", "mission_development", "sub_patrols", "terminal"] as const;
export type RuntimeFeature = (typeof RUNTIME_FEATURES)[number] | "github_check";

// 1 つのチャンクの本文の上限（バイト）と、末尾として持つ直前のバイト数
export const CHUNK_LIMIT = 262_144;
export const TAIL_BYTES = 4_096;

// 1 つの要求の statuses の個数の上限
export const STATUS_BATCH_MAX = 16;

// 426 と 429 の本文。待つ秒はヘッダ Retry-After だけに置く。min_version は 426 のときだけ
export const machineProblem = z.discriminatedUnion("status", [
  z.strictObject({ type: z.literal("about:blank"), status: z.literal(426), reason: z.literal("runtime_outdated"), min_version: z.string().min(1).max(64) }),
  z.strictObject({ type: z.literal("about:blank"), status: z.literal(429), reason: z.enum(["request_limit", "storage_limit"]) }),
]);
export type MachineProblem = z.infer<typeof machineProblem>;

// ---- チャンク ----

// 要求の再送の間隔（秒）。フロントを見ている間は 2、見ていなければ 60（設計書の決定 11）
export const requestIntervalSeconds = z.union([z.literal(2), z.literal(60)]);

// base64 の文字列（改行なし・= で埋める）の形。長い文字列でも正規表現の戻りが起きないよう、文字の集合と長さの 4 の倍数で見る
function isBase64(value: string): boolean {
  return value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value);
}

// base64 を復号した長さ（バイト）。形が違えば null
export function base64DecodedLength(value: string): number | null {
  if (!isBase64(value)) return null;
  const pad = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return (value.length / 4) * 3 - pad;
}

// 手元の会話 1 つの識別。同じ要求に同じ組が 2 つ入らない
const sessionIdent = (v: { container_id: string; session_id: string; agent_id?: string | undefined }): string => `${v.container_id}\u0000${v.session_id}\u0000${v.agent_id ?? ""}`;

// チャンクのメタデータ（本文は持たない）。container_id・role・agent_id・parent_file_id・tool_use_id は表示のための情報で、認可に使わない（決定 13・20）
const chunkEnvelopeShape = {
  container_id: containerId,
  session_id: wrapperId,
  role: localRole,
  file_id: fileId,
  offset: z.int().min(0),
  length: z.int().min(1).max(CHUNK_LIMIT),
  sha256: z.union([sha256Hex, z.literal("")]),
  // offset の直前の 4,096 バイト（offset が 4,096 より小さければ 0 からの全部）の SHA-256。offset が 0 なら空の文字列
  prev_tail_sha256: z.union([sha256Hex, z.literal("")]),
  read_at: utcDateTime,
  agent_id: agentId.optional(),
  parent_file_id: fileId.optional(),
  tool_use_id: z.string().min(1).max(128).optional(),
};

// サブエージェントの 3 項目の整合と、offset が 0 のときの直前の SHA-256
function checkEnvelope(v: { offset: number; prev_tail_sha256: string; agent_id?: string | undefined; parent_file_id?: string | undefined; tool_use_id?: string | undefined }, ctx: z.RefinementCtx): void {
  if (v.offset === 0 && v.prev_tail_sha256 !== "") ctx.addIssue({ code: "custom", path: ["prev_tail_sha256"], message: "offset が 0 のときは空の文字列" });
  if ((v.agent_id === undefined) !== (v.parent_file_id === undefined)) ctx.addIssue({ code: "custom", path: ["parent_file_id"], message: "agent_id と parent_file_id は両方か、どちらも持たない" });
  if (v.tool_use_id !== undefined && v.agent_id === undefined) ctx.addIssue({ code: "custom", path: ["tool_use_id"], message: "tool_use_id は agent_id があるときだけ" });
}

export const chunkEnvelope = z.strictObject(chunkEnvelopeShape).superRefine(checkEnvelope);

// 本文つきのチャンク。body は本文の base64 で、復号した長さが length と等しい
const bodyChunk = z.strictObject({ ...chunkEnvelopeShape, body: z.string().min(1) }).superRefine((v, ctx) => {
  checkEnvelope(v, ctx);
  const decoded = base64DecodedLength(v.body);
  if (decoded === null) ctx.addIssue({ code: "custom", path: ["body"], message: "base64 の形でない" });
  else if (decoded > CHUNK_LIMIT) ctx.addIssue({ code: "custom", path: ["body"], message: `本文は ${CHUNK_LIMIT} バイトまで` });
  else if (decoded !== v.length) ctx.addIssue({ code: "custom", path: ["body"], message: "復号した長さが length と違う" });
  if (v.sha256 === "") ctx.addIssue({ code: "custom", path: ["sha256"], message: "本文つきのチャンクは sha256 を持つ" });
});

// 欠落範囲のマーカー。本文を持たず、会話ログから読めなくなった範囲を offset と length で指す。sha256 は空の文字列
const gapChunk = z
  .strictObject({ ...chunkEnvelopeShape, gap: z.literal(true), gap_reason: gapReason })
  .superRefine((v, ctx) => {
    checkEnvelope(v, ctx);
    if (v.sha256 !== "") ctx.addIssue({ code: "custom", path: ["sha256"], message: "欠落範囲のマーカーの sha256 は空の文字列" });
  });

// 本文か gap の片方だけを持つ（どちらも持つ・どちらも無いは落ちる）
export const chunkItem = z.union([bodyChunk, gapChunk]);
export type ChunkItem = z.infer<typeof chunkItem>;

// 本文を持つチャンクの復号した長さ（欠落範囲のマーカーは 0）
function bodyLength(item: ChunkItem): number {
  return "body" in item ? (base64DecodedLength(item.body) ?? 0) : 0;
}

// セッションの状態。nd ランタイムが status のファイルを読んだまま、加工せずに載せる。JSON にした UTF-8 の長さが LOCAL_STATUS_MAX_BYTES まで
export const statusItem = z.strictObject({
  container_id: containerId,
  session_id: wrapperId,
  status: z.custom<LocalSessionStatus>((value) => parseLocalSessionStatus(value) !== null && new TextEncoder().encode(JSON.stringify(value)).length <= LOCAL_STATUS_MAX_BYTES, "status の形か大きさが違う"),
  read_at: utcDateTime,
});
export type StatusItem = z.infer<typeof statusItem>;

const statusList = z.array(statusItem).max(STATUS_BATCH_MAX);

// 同じ組の status が 2 つ入らない（chunkRequest と heartbeatRequest が同じ検査を使う）
function checkStatuses(statuses: readonly StatusItem[], ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  for (const [i, s] of statuses.entries()) {
    const key = `${s.container_id}\u0000${s.session_id}`;
    if (seen.has(key)) ctx.addIssue({ code: "custom", path: ["statuses", i], message: "同じ手元の会話の status が 2 つある" });
    seen.add(key);
  }
}

// chunks は 0 個以上 BATCH_MAX_CHUNKS 個まで、復号した本文の合計が BATCH_BODY_LIMIT まで。同じ手元の会話（container_id・session_id・agent_id の組）は 1 つまで。
// chunks と statuses の少なくとも片方は 1 個以上
export const chunkRequest = z
  .strictObject({
    chunks: z.array(chunkItem).max(BATCH_MAX_CHUNKS),
    statuses: statusList.optional(),
  })
  .superRefine((v, ctx) => {
    const statuses = v.statuses ?? [];
    if (v.chunks.length === 0 && statuses.length === 0) ctx.addIssue({ code: "custom", path: ["chunks"], message: "chunks と statuses の両方が空" });
    let total = 0;
    const seen = new Set<string>();
    for (const [i, c] of v.chunks.entries()) {
      total += bodyLength(c);
      const key = sessionIdent(c);
      if (seen.has(key)) ctx.addIssue({ code: "custom", path: ["chunks", i], message: "同じ手元の会話のチャンクが 2 つある" });
      seen.add(key);
    }
    if (total > BATCH_BODY_LIMIT) ctx.addIssue({ code: "custom", path: ["chunks"], message: `本文の合計は ${BATCH_BODY_LIMIT} バイトまで` });
    checkStatuses(statuses, ctx);
  });
export type ChunkRequest = z.infer<typeof chunkRequest>;

// チャンクごとの結果。offset_gap と log_changed は要求の全体を 409 にせず、200 の応答の中のそのチャンクの結果として返す。
// deferred はこの要求では書かなかったことを示し、nd ランタイムは同じチャンクを次の要求で送る
export const chunkResult = z.discriminatedUnion("result", [
  z.strictObject({ result: z.literal("stored"), next_offset: z.int().min(0) }),
  z.strictObject({ result: z.literal("duplicate"), next_offset: z.int().min(0) }),
  z.strictObject({ result: z.literal("offset_gap"), expected_offset: z.int().min(0) }),
  z.strictObject({ result: z.literal("log_changed"), expected_offset: z.int().min(0) }),
  z.strictObject({ result: z.literal("deferred") }),
]);

export const chunkResponse = z.strictObject({
  results: z.array(chunkResult).max(BATCH_MAX_CHUNKS),
  // 常に空の配列。フロントからの入力は machine.local_inputs.list で渡す（前の版の nd ランタイムがこの形を確かめるので、項目は残す）
  inputs: z.array(z.never()),
  request_interval_seconds: requestIntervalSeconds,
});
export type ChunkResponse = z.infer<typeof chunkResponse>;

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

// ---- セッションの承認 ----

// セッションのコンテナの中の実行を指す。会話のコンテナの ID は、セッションの ID と同じ。issue が null なら、Issue を持たないリリースの確認か質問
const approvalIdent = { container_id: idOf("ses"), repository: githubRepo, issue: z.int().min(1).nullable() };
// 承認の依頼 1 件の材料。要約値は、切る前・伏せ字の前の値から nd ランタイムだけが計算する。
// issuer は依頼を出した者（#1385）。送らない前の nd ランタイムの依頼は、オーガナイザーが出したものとして今のとおり人へ出す。
// tracker は依頼のリポジトリのチケットの管理先で、GitHub でないときだけ付ける（#2359）
export const approvalRequest = z.strictObject({ ...approvalIdent, pr: z.int().min(1).nullable(), step: ISSUE_STEP, what: z.string().min(1).max(200), digest: sha256Hex, material: approvalMaterial, issuer: approvalIssuer.optional(), tracker: issueTracker.optional() });
export type ApprovalRequest = z.infer<typeof approvalRequest>;
// closed は、その承認をもう待っていない。何も変えない
export const approvalResponse = z.strictObject({ result: z.enum(["recorded", "closed"]), request_interval_seconds: requestIntervalSeconds });

// セッションのコンテナごとの、今待っている承認の要約値。読めなかったコンテナは載せない（サーバーは前の依頼を保つ）
export const WAITING_APPROVALS_MAX = 50;
export const waitingPlace = z.strictObject({ container_id: idOf("ses"), repository: githubRepo, digests: z.array(sha256Hex).max(WAITING_APPROVALS_MAX) });
export type WaitingPlace = z.infer<typeof waitingPlace>;
// 依頼をまだ作っていない承認。nd ランタイムは machine.approvals.create で承認資料を送る
const wantedApproval = z.object({ container_id: idOf("ses"), digest: sha256Hex });
export type WantedApproval = z.infer<typeof wantedApproval>;

// 1 回のやりとりに載る答えの数
export const APPROVAL_ANSWERS_MAX = 64;
export const approvalAnswersRequest = z.strictObject({});
const answerIdent = { answer_id: uuid, ...approvalIdent, digest: sha256Hex };
// 答えた時刻。ミッションのセッションに置く承認の証拠に書く。使える機能 approval_evidence を知らせない版は知らない項目で応答の全体を読めないので、付けない
const answeredAt = { answered_at: utcDateTime.optional() };
// 人が読んだ承認（digest）への答え。その承認を待たなくなるまで、同じ形で返す
export const approvalAnswer = z.discriminatedUnion("kind", [
  z.strictObject({ ...answerIdent, ...answeredAt, kind: z.literal("approval"), word: z.enum(["approved", "request_changes"]), reason: z.string().min(1).max(ANSWER_REASON_MAX).nullable() }),
  // `ndf ask` の質問への回答。コンテナの中で `ndf ask answer` を打つ。渡せなければ結果の issue は null
  z.strictObject({
    ...answerIdent,
    ...answeredAt,
    kind: z.literal("ask"),
    question_id: askMaterial.shape.question_id,
    option: askOption.shape.label.nullable(),
    note: z.string().min(1).max(ANSWER_REASON_MAX).nullable(),
    // 回答した人の呼び名。NDF が回答に残す
    by: z.string().min(1).max(100),
    // 検証依頼の「期待と違う」で、違った手順の番号。ほかの回答には無い。検証依頼は、それを読める nd ランタイムだけが送るので、前の版には届かない
    step: z.int().min(1).max(VERIFY_STEPS_MAX).optional(),
    // 受け入れテストを、要る環境の代わりに別の環境で行ったこと。代えていない回答には無い。行の ID を付けた検証依頼への回答だけが持ち、行の ID を送る nd ランタイムはこれを読めるので、前の版には届かない
    substitution: substitution.optional(),
  }),
]);
export type ApprovalAnswer = z.infer<typeof approvalAnswer>;
export const approvalAnswersResponse = z.strictObject({ answers: z.array(approvalAnswer).max(APPROVAL_ANSWERS_MAX), request_interval_seconds: requestIntervalSeconds });

// 渡せなかった答え。渡ったことは、その承認を待たなくなったことで分かるので知らせない
export const approvalAnswerResult = z.strictObject({ ...answerIdent, state: z.literal("failed"), reason: deliveryReason, text: z.string().max(STOP_TEXT_MAX).nullable() });
export type ApprovalAnswerResult = z.infer<typeof approvalAnswerResult>;
export const approvalAnswerResultsRequest = z.strictObject({ results: z.array(approvalAnswerResult).min(1).max(APPROVAL_ANSWERS_MAX) });
// closed は、もう答えを待っていない依頼の結果。何も変えない
export const approvalAnswerResultsResponse = z.strictObject({ results: z.array(z.enum(["recorded", "closed"])).max(APPROVAL_ANSWERS_MAX), request_interval_seconds: requestIntervalSeconds });

// ---- オーガナイザーが先に捌く（#1385） ----
// コンテナの中の `nd-approvals answer|escalate|withdraw` の返し。nd ランタイムが、返しを書いたコンテナと依頼の要約値（`nd-approvals` の digest）を添えて送る。
// サーバーは、そのマシンのそのコンテナの依頼だけを捌かせる（docs/nd-factory/detail/decisions.md の「オーガナイザーが先に捌く」）
export const APPROVAL_TRIAGES_MAX = 10;
// request_id は返し 1 件の ID（UUID）。自分で答えた答えの ID になり、応答を失って送り直しても 2 回答えない
const triageText = z.string().min(1).max(ANSWER_REASON_MAX);
const triageShapes = <E extends z.ZodRawShape>(extra: E) => {
  const ident = { ...extra, request_id: uuid, digest: sha256Hex };
  return z.discriminatedUnion("action", [
    // 自分で答える。答えの語と文の決まりは人の答えと同じ
    z.strictObject({
      ...ident,
      action: z.literal("answer"),
      word: z.enum(["approved", "request_changes", "reply", "as_expected", "different", "cannot"]),
      option: askOption.shape.label.optional(),
      text: triageText.optional(),
      step: z.int().min(1).max(VERIFY_STEPS_MAX).optional(),
    }),
    // 人へ出す。取り次ぎの資料を付ける
    z.strictObject({ ...ident, action: z.literal("escalate"), relay: relayMaterial }),
    // 取り下げる。`ndf ask` の質問と検証依頼だけ。受けたら nd ランタイムが NDF で質問を取り下げる
    z.strictObject({ ...ident, action: z.literal("withdraw"), reason: triageText }),
    // キューの失敗を人へ回す（#1507）。digest は、頼む文に書かれた失敗の要約値。reason は人へ回すわけ、todo は人がすること
    z.strictObject({ ...ident, action: z.literal("escalate-failure"), reason: failureText, todo: failureText }),
  ]);
};
// コンテナの中のコマンドが共有の場所へ書く返し。どのコンテナのものかは、書いた場所で nd ランタイムが決める
export const triageReturn = triageShapes({});
export type TriageReturn = z.infer<typeof triageReturn>;
export const approvalTriage = triageShapes({ container_id: idOf("ses") });
export type ApprovalTriage = z.infer<typeof approvalTriage>;
export const approvalTriagesRequest = z.strictObject({ triages: z.array(approvalTriage).min(1).max(APPROVAL_TRIAGES_MAX) });
// 断る理由。not_found はそのコンテナの依頼が無い、state_mismatch はもう待っていない、triage_closed はオーガナイザー待ちでない（期限を過ぎたか人へ出した）、
// human_only はオーガナイザーが答えられない依頼、cannot_withdraw は取り下げられない依頼、item_invalid は答えか取り次ぎの資料の形が区分に合わない、
// language_mismatch は取り次ぎの資料の言語が利用者の言語と違う
export const TRIAGE_REFUSALS = ["not_found", "state_mismatch", "triage_closed", "human_only", "cannot_withdraw", "item_invalid", "language_mismatch"] as const;
export const triageRefusal = z.enum(TRIAGE_REFUSALS);
export type TriageRefusal = z.infer<typeof triageRefusal>;
// recorded は受けた。取り下げなら、nd ランタイムが NDF で取り下げる質問の ID（question_id）を添える
export const approvalTriageResult = z.discriminatedUnion("result", [
  z.strictObject({ result: z.literal("recorded"), question_id: askMaterial.shape.question_id.nullable() }),
  z.strictObject({ result: z.literal("refused"), status: z.int().min(400).max(499), reason: triageRefusal }),
]);
export type ApprovalTriageResult = z.infer<typeof approvalTriageResult>;
export const approvalTriagesResponse = z.strictObject({ results: z.array(approvalTriageResult).max(APPROVAL_TRIAGES_MAX), request_interval_seconds: requestIntervalSeconds });

// ---- セッションのコンテナの指示と知らせ（session-containers.md の「セッションのコンテナ」） ----

// セッションのコンテナに、要るときだけ入れるクラウドの CLI
export const sessionCli = z.enum(["aws", "gcloud"]);
export type SessionCli = z.infer<typeof sessionCli>;
// 渡すと、その設定を読むクラウドの CLI が要るシークレットの名前（docs/nd-factory/detail/secrets.md の「AWS と Google Cloud」）
const CLI_OF_SECRET: Readonly<Partial<Record<string, SessionCli>>> = { AWS_CONFIG_FILE: "aws", GOOGLE_APPLICATION_CREDENTIALS: "gcloud" };
/** シークレットの名前の並びを渡すのに要るクラウドの CLI。並びは sessionCli の順で、要らなければ空 */
export const clisOfSecretNames = (names: readonly string[]): SessionCli[] => sessionCli.options.filter((cli) => names.some((name) => Object.hasOwn(CLI_OF_SECRET, name) && CLI_OF_SECRET[name] === cli));

const containerIdent = { session_id: idOf("ses"), generation: z.int().min(1) };

// 相談の材料のプロジェクト 1 つ（docs/nd-factory/detail/work-repository.md の「材料を足す」）。nd ランタイムが、リポジトリから Issue・文書・MVV を読んで写しを作る。
// repositories は登録したリポジトリで主を先に置き、branch と doc_paths は文書ビューアと同じ版と置き場（branch が null なら既定のブランチ）。
// progress は、持ち主のマシンのそのプロジェクトのセッションのキューと実行（フロントの進捗と同じ値。工程の細目は載せない）
export const consultationMaterial = z.strictObject({
  project_id: idOf("prj"),
  name: z.string().min(1).max(100),
  repositories: z.array(z.strictObject({ github_repo: githubRepo, primary: z.boolean(), branch: branchName.nullable(), doc_paths: docPaths })).min(1).max(100),
  progress: z.strictObject({ items: z.array(queueItem).max(QUEUE_ITEMS_MAX), runs: z.array(queueRun).max(QUEUE_RUNS_MAX) }),
});
export type ConsultationMaterial = z.infer<typeof consultationMaterial>;
// teams は、使用するチームを判定できる nd ランタイムだけが付ける。付けない前の版には、使用するチームの外の start を返さず、team_id と enabled_team_ids も載せない
// consultations は、相談のセッションを扱える nd ランタイムだけが付ける。付けない前の版は GitHub のログインを渡して始めるので、相談の start と push を返さず、consultation と commit も載せない
// secrets は、シークレットを受け取れる nd ランタイムだけが付ける。付けない前の版には、渡すシークレットのある start を返さず、失敗にして更新を案内する
// runs は、止まった実行の続きを流せる nd ランタイムだけが付ける。付けない前の版には run を返さない
// clis は、クラウドの CLI を入れられる nd ランタイムだけが付ける。付けない前の版には clis を載せず、CLI の無いまま始めさせる
// cloud_tokens は、クラウドの 1 時間の証明を受け取って入れ替えられる nd ランタイムだけが付ける。付けない前の版には cloud_tokens を載せず、連携を渡さない
// handoffs は、引継ぎ文書を受け取って置ける nd ランタイムだけが付ける。付けない前の版には handoff を載せない
// languages は、対話の言語を Claude Code へ渡せる nd ランタイムだけが付ける。付けない前の版には language を載せない
// editors は、セッションのエディターの中継へつなげる nd ランタイムだけが付ける。付けない前の版には editors を載せない
// browsers は、手元の Chrome への接続の中継へつなげる nd ランタイムだけが付ける。付けない前の版には browsers を載せない
// terminals は、ターミナルパネルの指示（下の sessionTerminalInstruction）を読める nd ランタイムだけが付ける。付けない前の版には terminals を載せない
// materials は、相談の材料の写しを作れる nd ランタイムだけが付ける。付けない前の版には materials を載せない
// handovers は、既存のプロジェクトへ Issue を渡せる nd ランタイムだけが付ける。付けない前の版には hand を返さない
// forces は、強制で止められる nd ランタイムだけが付ける。付けない前の版には force を載せず、区切ってから止めさせる
export const sessionInstructionsRequest = z.strictObject({ forces: z.literal(true).optional(),  materials: z.literal(true).optional(), teams: z.literal(true).optional(), consultations: z.literal(true).optional(), secrets: z.literal(true).optional(), runs: z.literal(true).optional(), clis: z.literal(true).optional(), cloud_tokens: z.literal(true).optional(), handoffs: z.literal(true).optional(), languages: z.literal(true).optional(), editors: z.literal(true).optional(), browsers: z.literal(true).optional(), handovers: z.literal(true).optional(), terminals: z.literal(true).optional() });
// まだ終えていない指示を、終えたと知らせるまで同じ形で返す。start は、始めるときと再開するときの両方。
// confirmed は、人が失うと確かめた中身（delete のときだけ。確かめていなければ null）。consultation は相談のセッションの印、commit は人が確かめた、push するコミット（push のときだけ）。
// consultation.web は、これを必ず読む前の版の nd ランタイムのために、いつも true を載せる。今の版は読まない。
// base は、人が読んだ差分の元のコミット（push のときだけ。空のリポジトリなら null）。GitHub のブランチの先端がこれと違えば push しない。consultation_diff を知らせた版にだけ載せる。
// secrets は、受け取るシークレットがある start と、アカウントのシークレットをすべて受け取るミッションのセッションの start にだけ付く（テーマの相談には付かない）。issue は、続きを流す Issue の番号（run のときだけ）。
// clis は、渡すシークレットに AWS か Google Cloud の設定がある start にだけ付く。
// cloud_tokens は、クラウドの 1 時間の証明を渡すと決めた start にだけ付く（docs/nd-factory/detail/secrets.md の「渡し方」）。
// handoff は、「前のセッションから続ける」で始めた start にだけ付く。段階 handoff で machine.session_handoffs.get から文書を受け取って置く（session-handoffs.md の「置く決まり」）。
// language は、持ち主の対話の言語（選んでいなければフロントの表示の言語）で、start にだけ付く（session-claude.md の「対話の言語」）。
// carry は、別の PC から移す準備の途中の start にだけ付く。再開用のコピーを受け取り、作業場所を作り直して戻してから起こす（session-move.md の「移した先での戻し方」）。起こしてよいと確かめた後の start には付かない。
// force は、強制再起動・強制停止・強制削除の stop と delete にだけ付く。区切りを待たず、会話の ID と止めた実行の番号だけを残して止める（session-restarts.md の「止める前の支度と強制」）。
// handover は、人が読んだ文と送信先と、そのときの公開の範囲（hand のときだけ）。同じ指示は 1 回だけ返し、返した後は texts をサーバーに残さない（work-repository.md の「既存のプロジェクトへ伝える」）
export const handoverInstruction = z.strictObject({ repository: githubRepo, private: z.boolean(), texts: handoverTexts });
export type HandoverInstruction = z.infer<typeof handoverInstruction>;
// context_extension は、会話の量の上限の延長に答えられると NDF へ名乗る start にだけ付く（docs/nd-factory/context-extension.md）。機能 context_extension を知らせた版にだけ載せる。
// materials は、相談の start にだけ付く、人が選んだプロジェクトのうち持ち主に今も見えるもの（work-repository.md の「材料を足す」）。consultation には選んだ ID を載せない
export const sessionInstruction = z.strictObject({ materials: z.array(consultationMaterial).max(CONSULTATION_MATERIALS_MAX).optional(), ...containerIdent, kind: sessionInstructionKind, repository: githubRepo, branch: branchName.nullable(), confirmed: unsavedWork.nullable(), team_id: idOf("team").optional(), consultation: consultation.optional(), commit: commitSha.optional(), base: commitSha.nullable().optional(), secrets: z.literal(true).optional(), clis: z.array(sessionCli).min(1).max(sessionCli.options.length).optional(), cloud_tokens: z.literal(true).optional(), handoff: z.literal(true).optional(), issue: z.int().min(1).optional(), language: conversationLanguage.optional(), handover: handoverInstruction.optional(), force: z.literal(true).optional(), context_extension: z.literal(true).optional(), carry: z.literal(true).optional() });
export type SessionInstruction = z.infer<typeof sessionInstruction>;
// 開いたセッションのエディター 1 つへ、nd ランタイムがつなぐための値（docs/nd-factory/detail/session-editor.md の「開くまでの流れ」）。
// ticket は nd ランタイム用の接続チケットで、渡すのは 1 回だけ（サーバーは SHA-256 の要約値だけを持ち、60 秒で切れる）。ヘッダー nd-editor-ticket に載せて relay_url へつなぐ。
// repository は、ファイルを開くセッションのリポジトリ。carry_only は移動済みのセッションの接続で、引き継がなかったものの一覧だけに答え、ファイルの操作には答えない
export const EDITOR_TICKET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const sessionEditorInstruction = z.strictObject({ session_id: idOf("ses"), editor_id: idOf("edt"), repository: githubRepo, relay_url: z.url({ protocol: /^wss$/ }), ticket: z.string().regex(EDITOR_TICKET_PATTERN), carry_only: z.literal(true).optional() });
export type SessionEditorInstruction = z.infer<typeof sessionEditorInstruction>;
// ターミナルパネルのターミナル 1 つを、開いてよい（open）か、すぐ終えるか（close）。nd ランタイムは、open を受けた ID だけを開く（docs/nd-factory/terminal-panel.md の「API の操作」）。
// close は、nd ランタイムがその ID を持たないとハートビートで知らせるまで、受け取りのたびに載せる
export const sessionTerminalInstruction = z.strictObject({ session_id: idOf("ses"), terminal_id: idOf("trm"), action: z.enum(["open", "close"]) });
export type SessionTerminalInstruction = z.infer<typeof sessionTerminalInstruction>;
// 1 回の応答で渡すエディターの数の上限
export const SESSION_EDITORS_MAX = 16;
// 1 回の応答で渡すターミナルの指示の数の上限（エディターの数 × セッションごとの 8 つ）
export const SESSION_TERMINALS_MAX = SESSION_EDITORS_MAX * TERMINALS_PER_SESSION;
// ---- 手元の Chrome への接続（docs/nd-factory/local-browser.md の「nd ランタイムとの間の形」） ----

// セッションの AI が頼む接続（machine.browser_connections.create）。目的とオリジン（無ければ空）だけを送り、カードに出す。押すのは本人で、頼んだだけではつながらない。
// つないだ後にオリジンを足すときも、同じ操作で足す分だけを頼む
export const browserConnectionsCreateRequest = z.strictObject({ ...containerIdent, purpose: browserPurpose, origins: localBrowserOrigins });
export type BrowserConnectionsCreateRequest = z.infer<typeof browserConnectionsCreateRequest>;
export const browserConnectionsCreateResponse = z.strictObject({ connection_id: idOf("bcn"), request_interval_seconds: requestIntervalSeconds });
// セッションの、直前の接続が切れた理由と時刻（machine.browser_connections.get）。切れた接続が無ければ null。waiting は、本人の許可を待っている頼みがあること。
// 目的・オリジン・接続の ID は返さない。開発者モードでなくなって切れたこと（developer）は、本人が切った page として返す（前の版の nd ランタイムも読める）
export const browserConnectionsGetRequest = z.strictObject({ session_id: idOf("ses") });
export const browserConnectionStatus = z.strictObject({ ended: z.strictObject({ reason: browserEndReason.exclude(["developer"]), ended_at: utcDateTime }).nullable(), waiting: z.boolean() });
export type BrowserConnectionStatus = z.infer<typeof browserConnectionStatus>;
export const browserConnectionsGetResponse = z.strictObject({ ...browserConnectionStatus.shape, request_interval_seconds: requestIntervalSeconds });
// 機能の使われ方（machine.feature_usage.get。docs/nd-factory/feature-usage.md）。持ち主が SaaS オーナーでないマシンには 404 not_found
export const featureUsageRequest = z.strictObject({});
export const featureUsageResponse = z.strictObject({ ...featureUsageReport.shape, request_interval_seconds: requestIntervalSeconds });
// 本人がつないだ接続 1 つへ、nd ランタイムがつなぐための値。relay_url と ticket の扱いはエディターと同じ（渡すのは 1 回だけ）
export const browserConnectionInstruction = z.strictObject({ session_id: idOf("ses"), connection_id: idOf("bcn"), relay_url: z.url({ protocol: /^wss$/ }), ticket: z.string().regex(EDITOR_TICKET_PATTERN) });
export type BrowserConnectionInstruction = z.infer<typeof browserConnectionInstruction>;
// 1 回の応答で渡す接続の数の上限
export const BROWSER_CONNECTIONS_MAX = 16;
// enabled_team_ids は、指示に出るチームのうち、持ち主が今席を持ち、このマシンで使用するもの。editors と terminals と browsers は、要求に同じ名前を付けた nd ランタイムにだけ載せる
export const sessionInstructionsResponse = z.strictObject({ instructions: z.array(sessionInstruction).max(SESSION_CONTAINERS_MAX), enabled_team_ids: z.array(idOf("team")).max(SESSION_CONTAINERS_MAX).optional(), editors: z.array(sessionEditorInstruction).max(SESSION_EDITORS_MAX).optional(), terminals: z.array(sessionTerminalInstruction).max(SESSION_TERMINALS_MAX).optional(), browsers: z.array(browserConnectionInstruction).max(BROWSER_CONNECTIONS_MAX).optional(), request_interval_seconds: requestIntervalSeconds });

// step は段階が進んだこと、それ以外は指示が終わったこと。unsaved は、確認の要る中身が見つかり、消さなかった（state は今のコンテナの状態）
export const sessionReport = z.discriminatedUnion("kind", [
  z.strictObject({ ...containerIdent, kind: z.literal("step"), step: sessionStep }),
  // repository は、クローンして確かめた値。知らせない前の版の nd ランタイムは付けない。live_secrets は、後から渡した値をシェルが始まるたびに読む仕組みを置けたこと。
  // project_image は、プロジェクトのイメージを用意できず、共通のイメージで始めた理由（project-images.md の「組み立ての失敗」）。用意できたか Dockerfile が無ければ付けない。
  // docker_problem は、ミッションのセッションでサイドカーを起こせず、Docker の無いまま始めた理由
  z.strictObject({ ...containerIdent, kind: z.literal("running"), repository: repositoryFacts.optional(), live_secrets: z.literal(true).optional(), project_image: projectImageProblem.optional(), docker_problem: dockerProblem.optional() }),
  // 動いているセッションへ後から渡した組（版 revision）を、コンテナの置き場へ置けた（secrets.md の「届ける道」）。指示とは別に、動いている間に送る。
  // missing_clis は、組を使うのに要るのに入れられなかったクラウドの CLI（secrets.md の「クラウドの CLI」）。どれも入ったか要らなければ付けない
  z.strictObject({ ...containerIdent, kind: z.literal("secrets_placed"), revision: z.int().min(1), missing_clis: z.array(sessionCli).min(1).max(sessionCli.options.length).optional() }),
  // unsaved は、止めた後に残っている未保存の変更。無いか、数えない前の版の nd ランタイムなら付けない。
  // left は、止める前の支度で済まなかったもの（push できなかったブランチ・区切れなかった実行）。無いか、支度をしない強制と前の版の nd ランタイムなら付けない
  // local_env は、最後のセッションだったので連れて止めた検証環境の名前。止めていなければ付けない
  z.strictObject({ ...containerIdent, kind: z.literal("stopped"), unsaved: unsavedWork.optional(), left: stopLeft.optional(), local_env: localEnvName.optional() }),
  z.strictObject({ ...containerIdent, kind: z.enum(["deleted", "pushed", "run_started"]) }),
  z.strictObject({ ...containerIdent, kind: z.literal("unsaved"), state: z.enum(["running", "stopped"]), unsaved: unsavedWork }),
  // hand の結果。urls は作った Issue（作った順）、problem は途中で止まった理由で、全部を作れたら null
  z.strictObject({ ...containerIdent, kind: z.literal("handed"), urls: z.array(issueUrl).max(HANDOVER_ISSUES_MAX + 1), problem: sessionProblem.nullable() }),
  z.strictObject({ ...containerIdent, kind: z.literal("failed"), step: sessionStep, problem: sessionProblem }),
]);
export type SessionReport = z.infer<typeof sessionReport>;
export const sessionReportsRequest = z.strictObject({ reports: z.array(sessionReport).min(1).max(SESSION_CONTAINERS_MAX) });
// closed は、前の世代の指示か、もう無いセッションの知らせ。何も変えない
export const sessionReportsResponse = z.strictObject({ results: z.array(z.enum(["recorded", "closed"])).max(SESSION_CONTAINERS_MAX), request_interval_seconds: requestIntervalSeconds });

// Claude Code を起こす直前の確かめ（docs/nd-factory/session-move.md の「2 台で動かさない守り」）。closed は、今の世代の始める指示でないか、移すのを取りやめたもの。
// closed か、答えが届かなければ起こさない。このマシンに無いセッションは 404 not_found
export const sessionCarryClaimRequest = z.strictObject(containerIdent);
export const sessionCarryClaimResponse = z.strictObject({ result: z.enum(["granted", "closed"]), request_interval_seconds: requestIntervalSeconds });

// ---- 再開用のコピーの受け渡し（#2257。docs/nd-factory/session-move.md の「コピーの受け渡し」） ----
// 送り先と受け取り先は、期限のある署名した URL で渡す。URL はログと操作の記録に書かない

// 暗号文は、圧縮した中身より宛先と区切りごとの印の分だけ大きい。その分を上限に足す
const CARRY_SEAL_BYTES = 1_000_000;
const carryPart = <const P extends CarryPart>(part: P) => ({
  ...containerIdent,
  part: z.literal(part),
  // 一覧の created_at と同じ値。世代と合わせて、コピー 1 つを見分ける
  created_at: utcDateTime,
  // 暗号文の大きさ。送り先は、ちょうどこの大きさだけを受ける
  bytes: z.int().min(1).max(CARRY_LIMITS.partBytes[part] + CARRY_SEAL_BYTES),
  // この分の一覧の omitted の数
  omitted: z.int().min(0),
});
// create（送り先を受け取る）と complete（置き終えた）は同じ中身を送る。最初の分を置き終えてから、後の分を送る。
// recipients はコピーを開ける、持ち主のほかの所有PC。ほかの人の PC か、無い PC があれば 404 not_found
export const sessionCarryPartRequest = z.discriminatedUnion("part", [
  z.strictObject({ ...carryPart("first"), recipients: z.array(idOf("mch")).min(1).max(SESSION_CARRY_RECIPIENTS_MAX) }),
  z.strictObject(carryPart("rest")),
]);
export type SessionCarryPartRequest = z.infer<typeof sessionCarryPartRequest>;
// closed は、停止中でなくなったか、古いか、もう置き終えたコピー。送らない
export const sessionCarryCreateResponse = z.discriminatedUnion("result", [
  // url へ、fields をこの順に載せた multipart/form-data の POST で送る。最後の欄 file に暗号文を入れる
  z.strictObject({ result: z.literal("ready"), url: z.url({ protocol: /^https$/ }), fields: z.array(z.strictObject({ name: z.string().min(1), value: z.string() })), expires_at: utcDateTime, request_interval_seconds: requestIntervalSeconds }),
  z.strictObject({ result: z.literal("closed"), request_interval_seconds: requestIntervalSeconds }),
]);
// closed は、送る間に停止中でなくなったなど、受けないコピー。置いた暗号文はサーバーが消す
export const sessionCarryCompleteResponse = z.strictObject({ result: z.enum(["recorded", "closed"]), request_interval_seconds: requestIntervalSeconds });
// 移す先の PC が、自分の行の世代で求める
export const sessionCarryGetRequest = z.strictObject({ ...containerIdent, part: z.enum(CARRY_PARTS) });
export const sessionCarryGetResponse = z.discriminatedUnion("result", [
  // machine_id（元の PC）・generation・created_at は、一覧の同じ名前の項目と照らす
  z.strictObject({ result: z.literal("ready"), url: z.url({ protocol: /^https$/ }), bytes: z.int().min(1), machine_id: idOf("mch"), generation: z.int().min(1), created_at: utcDateTime, expires_at: utcDateTime, request_interval_seconds: requestIntervalSeconds }),
  // waiting は、元の PC が後の分をまだ置き終えていない
  z.strictObject({ result: z.enum(["waiting", "closed"]), request_interval_seconds: requestIntervalSeconds }),
]);
// 移す先の PC が、後の分まで受け取り終えた。サーバーはコピーの行と置き場の中身を消す。closed は、移す先でないか、後の分がまだ届いていない
export const sessionCarrySettleRequest = z.strictObject(containerIdent);
export const sessionCarrySettleResponse = z.strictObject({ result: z.enum(["settled", "closed"]), request_interval_seconds: requestIntervalSeconds });

// ---- 受け取りキー（#2248。docs/nd-factory/detail/machine-security.md の「受け取りキー」） ----

// 端末キーで署名した公開鍵。署名が合わなければ 400 body_invalid。どちらの経路も、フィーチャートグル session_move が Off の間は 404 feature_disabled
export const receivingKeysCreateRequest = z.strictObject({ signed_key: signedReceivingKey });
export const receivingKeysCreateResponse = z.strictObject({ result: z.literal("recorded"), request_interval_seconds: requestIntervalSeconds });
export const receivingKeysListRequest = z.strictObject({});
// 同じ持ち主のほかの所有PC の分だけ。fingerprint は登録した端末キーのもので、nd ランタイムは signed_key の署名をこれと照らしてから使う
export const receivingKeysListResponse = z.strictObject({
  keys: z.array(z.strictObject({ machine_id: idOf("mch"), fingerprint: z.string().min(1).max(128), signed_key: signedReceivingKey })).max(SESSION_CARRY_RECIPIENTS_MAX),
  request_interval_seconds: requestIntervalSeconds,
});
export type ReceivingKeysListResponse = z.infer<typeof receivingKeysListResponse>;

// 始める途中のセッション 1 つに渡すシークレットの受け取り。public_key は、受け取り 1 回だけのキーペアの公開鍵（docs/nd-factory/detail/secrets.md の「コンテナへの展開」）
const sealedRequest = { ...containerIdent, public_key: authPublicKey };
// after は、分けて届く組の続きを求めるときの、前の応答の next_after
export const sessionSecretsRequest = z.strictObject({ ...sealedRequest, after: idOf("sec").optional() });
// 包む前の平文（JSON）。値はこの中にだけある。コンテナの置き場の一覧も同じ形で、ミッションのセッションでは分けて届いた全部が並ぶので、件数の上限を持たない
export const sessionSecrets = z.array(z.strictObject({ name: secretName, kind: secretKind, value: z.string().min(1) }));
export type SessionSecrets = z.infer<typeof sessionSecrets>;
// 渡せなければ null。理由も名前も返さない。revision は包んだ組の版（セッションの行の secrets_revision。後から足していなければ 0）で、
// 動いているセッションへ置けたら、nd ランタイムがこの版を知らせる。この項目を知らない前の API は載せない
const sealedResponse = { sealed: sealedSecrets.nullable(), request_interval_seconds: requestIntervalSeconds };
// next_after は、1 回に届ける量か件数に収まらず、続きがあるときだけ付く（ミッションのセッションだけ）
export const sessionSecretsResponse = z.strictObject({ ...sealedResponse, revision: z.int().min(0).optional(), next_after: idOf("sec").optional() });

// 始める途中か動いているセッション 1 つに渡す、クラウドの 1 時間の証明の受け取り（docs/nd-factory/detail/secrets.md の「渡し方」）。
// 要求と応答はシークレットの受け取りと同じ形で、包む用途だけを分ける。期限の前に、同じ要求で次の証明を受け取る
export const cloudTokensRequest = z.strictObject(sealedRequest);
export const cloudTokensResponse = z.strictObject(sealedResponse);

// 動いているミッションのセッション 1 つに渡す、ミッションの証明の発行（docs/nd-factory/mission-freedom.md の「証明の発行」）。
// 要求と応答はクラウドの証明の受け取りと同じ形で、包む用途だけを分ける。期限の前に、同じ要求で次の証明を受け取る。
// フィーチャートグル mission_token が Off の間は 404 feature_disabled
export const missionTokensRequest = z.strictObject(sealedRequest);
export const missionTokensResponse = z.strictObject(sealedResponse);
// 包む前の平文（JSON）。証明はこの中にだけある
export const missionTokenPlain = z.strictObject({ token: missionToken, expires_at: utcDateTime });
export type MissionToken = z.infer<typeof missionTokenPlain>;

// 始める途中か動いているセッション 1 つに渡す、コネクタの証明の発行（docs/nd-factory/connectors.md の「コネクタの証明」）。
// 要求と応答はクラウドの証明の受け取りと同じ形で、包む用途だけを分ける。フィーチャートグル connectors が Off の間は 404 feature_disabled
export const connectorProofsRequest = z.strictObject(sealedRequest);
export const connectorProofsResponse = z.strictObject(sealedResponse);
// 包む前の平文（JSON）。証明はこの中にだけある。証明は意味の無い 32 バイトの乱数（base64url）
export const connectorProofPlain = z.strictObject({ proof: z.string().regex(/^[A-Za-z0-9_-]{43}$/), expires_at: utcDateTime });
export type ConnectorProof = z.infer<typeof connectorProofPlain>;

// ---- 相談の、push していない差分（#819。work-repository.md の「書く前の差分」） ----

// diff が null なら、push していないコミットが無い（サーバーは前の差分を消す）。generation は、送ったときのセッションの世代
export const consultationDiffsRequest = z
  .strictObject({ session_id: idOf("ses"), diff: consultationDiff.nullable() })
  .refine((r) => r.diff === null || diffBytes(r.diff.files) <= CONSULTATION_DIFF_BYTES_MAX, { message: `差分の本文は ${CONSULTATION_DIFF_BYTES_MAX} バイトまで` });
// closed は、このマシンに無いセッションか、相談でないセッション。何も変えない
export const consultationDiffsResponse = z.strictObject({ result: z.enum(["recorded", "closed"]), request_interval_seconds: requestIntervalSeconds });

// ---- 実行の会話の会話ログ（#1458。session-queues.md の「届け方」） ----

// 開いた実行の会話の会話ログの、offset からのチャンク 1 つ（最後の改行まで・CHUNK_LIMIT まで）。body は本文のバイト列の base64。
// offset は、ハートビートの応答の run_talk_viewed が知らせた、サーバーが次に受ける位置から読む
export const runTalkChunkRequest = z.strictObject({
  session_id: idOf("ses"),
  talk: talkId,
  offset: z.int().min(0),
  length: z.int().min(1).max(CHUNK_LIMIT),
  sha256: sha256Hex,
  body: z.string().min(1),
});
export type RunTalkChunkRequest = z.infer<typeof runTalkChunkRequest>;
// stored は受けた。duplicate は同じ位置をもう受けていた。offset_gap は位置がサーバーの次に受ける位置と違う（next_offset から読み直す）。
// closed は、持ち主がその会話を開いていない（読み続けない）
export const runTalkChunkResponse = z.strictObject({ result: z.enum(["stored", "duplicate", "offset_gap", "closed"]), next_offset: z.int().min(0), request_interval_seconds: requestIntervalSeconds });
export type RunTalkChunkResponse = z.infer<typeof runTalkChunkResponse>;

// ---- 前のセッションから続ける（#1162。session-handoffs.md の「写しの決まり」） ----

// セッション 1 つの引継ぎ文書の写しの、今の全部。同じ SHA-256 のものは書かず、無くなった名前の写しは消す。相談のセッションの分は受けない
export const sessionHandoffDocument = z.strictObject({ ...handoffFacts.shape, body: handoffBody, sha256: sha256Hex });
export type SessionHandoffDocument = z.infer<typeof sessionHandoffDocument>;
export const sessionHandoffsRequest = z.strictObject({ session_id: idOf("ses"), handoffs: z.array(sessionHandoffDocument).max(SESSION_HANDOFFS_MAX) });
// closed は、このマシンに無いセッションか、写さないセッション（相談）の写し。何も書かない
export const sessionHandoffsResponse = z.strictObject({ result: z.enum(["recorded", "closed"]), request_interval_seconds: requestIntervalSeconds });

// 始める途中のセッション 1 つの、選ばれた引継ぎ文書の受け取り
export const sessionHandoffGetRequest = z.strictObject(containerIdent);
// 渡せなければ null。理由を返さない
export const sessionHandoffGetResponse = z.strictObject({ handoff: z.strictObject({ repository: githubRepo, name: handoffName, body: handoffBody, sha256: sha256Hex }).nullable(), request_interval_seconds: requestIntervalSeconds });

// 包む前の平文（JSON）。証明はこの中にだけある
export const cloudTokens = z.strictObject({
  expires_at: utcDateTime,
  aws: z.strictObject({ token: z.string().min(1), role_arn: awsRoleArn, session_name: idOf("ses") }).optional(),
  // credentials は、外部アカウントの設定のファイルの中身（JSON の文）
  gcp: z.strictObject({ token: z.string().min(1), credentials: z.string().min(1) }).optional(),
});
export type CloudTokens = z.infer<typeof cloudTokens>;

// ハートビートに載せる、このマシンにある自分の作ったコンテナ。sessions は Docker に聞けた回だけ載せる
export const heartbeatContainers = z.strictObject({
  state: containerHostState,
  // standby_at は、動いているセッションが待機モードに入った時刻（入っていなければ null。session-restarts.md の「待機モード」）。
  // nd ランタイムがまだ確かめていないセッションと、この項目を知らない前の版は載せない（サーバーは前の値を残す）
  sessions: z.array(z.strictObject({ session_id: idOf("ses"), state: z.enum(["running", "stopped"]), standby_at: utcDateTime.nullable().optional() })).max(SESSION_CONTAINERS_MAX).optional(),
  // マシンの空いているメモリ（バイト）。この項目を知らない前の版は載せない
  free_memory_bytes: z.int().min(0).optional(),
});
export type HeartbeatContainers = z.infer<typeof heartbeatContainers>;

// ハートビートに載せるセッションのキュー。動いているコンテナのうち、読めて前に送った値から変わったものだけ
export const heartbeatQueue = z.strictObject({ session_id: idOf("ses"), queue: sessionQueue });
export type HeartbeatQueue = z.infer<typeof heartbeatQueue>;

// ---- 受け入れテスト（#2520。acceptance-tests.md） ----

// ハートビートに載せる、セッション 1 つの一覧の要約値と数。lists は、そのセッションで読んだリポジトリの全部で、サーバーは、ここに無いリポジトリの一覧を消す。
// 読めなかったリポジトリは、前に読んだ要約値のまま載せる
const acceptanceSummary = z.strictObject({ github: githubRepo, ...acceptanceTestsHeading.pick({ digest: true, total: true }).shape });
export const acceptanceSummaries = z.strictObject({ session_id: idOf("ses"), lists: z.array(acceptanceSummary).max(ACCEPTANCE_REPOSITORIES_MAX) });
export type AcceptanceSummaries = z.infer<typeof acceptanceSummaries>;
export const acceptanceWanted = z.strictObject({ session_id: idOf("ses"), github: githubRepo });
export type AcceptanceWanted = z.infer<typeof acceptanceWanted>;

/** 1 つの要求で送る受け入れテストの行の数の上限。要求と DynamoDB のトランザクションの大きさの上限に収める */
export const ACCEPTANCE_BATCH_MAX = 50;
const isUnique = (values: readonly string[]): boolean => new Set(values).size === values.length;
// 1 つのリポジトリの一覧（machine.acceptance_tests.create）。行を ACCEPTANCE_BATCH_MAX 件ずつ先に送り、最後の要求に見出し（heading）を添える。見出しを受けるまで、前の一覧を出す。
// test_ids は出す行の全部で、並びの順（待っているものがある行は後ろ）。伏せ字と、欄と数の上限で切ることは、nd ランタイムが先に行う
export const acceptanceTestsCreateRequest = z.strictObject({
  session_id: idOf("ses"),
  github: githubRepo,
  tests: z.array(acceptanceTest).max(ACCEPTANCE_BATCH_MAX).refine((tests) => isUnique(tests.map(({ test_id }) => test_id)), { message: "同じ行の ID が 2 つある" }),
  heading: acceptanceTestsHeading.extend({ test_ids: z.array(acceptanceTestId).max(ACCEPTANCE_TESTS_MAX).refine(isUnique, { message: "同じ行の ID が 2 つある" }) }).optional(),
});
export type AcceptanceTestsCreateRequest = z.infer<typeof acceptanceTestsCreateRequest>;
// incomplete は、見出しの test_ids に、まだ受けていない行がある。見出しは書かないので、nd ランタイムは一覧を初めから送り直す
export const acceptanceTestsCreateResponse = z.strictObject({ result: z.enum(["recorded", "incomplete"]), request_interval_seconds: requestIntervalSeconds });

// 順番待ちの並び順の指示（#1580。session-queues.md の「順番待ちの並び順」）。API が応答に載せ、nd ランタイムが github の clone で `ndf supervisor --order` を打つ
export const queueOrderWanted = z.strictObject({ session_id: idOf("ses"), ...queueOrder.pick({ order_id: true, repo: true, github: true, names: true }).shape });
export type QueueOrderWanted = z.infer<typeof queueOrderWanted>;
// 打った結果。applied は NDF が受けた、failed は渡せなかった（text は理由。伏せてから切る）
export const queueOrderResult = z.strictObject({ session_id: idOf("ses"), order_id: queueOrder.shape.order_id, state: z.enum(["applied", "failed"]), text: z.string().max(QUEUE_REASON_MAX).nullable() });
export type QueueOrderResult = z.infer<typeof queueOrderResult>;

// 計画に無い自分の Issue / チケットを読む頼み（#2275。own-issues.md）。repositories はセッションのプロジェクトのリポジトリで、
// nd ランタイムはこの外を読まない。コンテナの gh のアカウントが github_user_ids のどれとも違えば、読んだものを捨てて account_mismatch を返す
export const ownIssuesWanted = z.strictObject({ session_id: idOf("ses"), ...ownIssuesRow.pick({ read_id: true, github_user_ids: true }).shape, repositories: z.array(githubRepo).min(1).max(OWN_ISSUES_REPOSITORIES_MAX) });
export type OwnIssuesWanted = z.infer<typeof ownIssuesWanted>;
// more は、読めた分だけを先に返した印。同じ read_id の結果がもう 1 度届くまで、API は頼みを待ちのまま残す
export const ownIssuesResult = z.strictObject({ session_id: idOf("ses"), read_id: ownIssuesRow.shape.read_id, found: ownIssuesFound, more: ownIssuesMore.optional() });
export type OwnIssuesResult = z.infer<typeof ownIssuesResult>;
// 計画に入れる頼み。how が plan なのにリポジトリが計画から外れているか、run_once なのに計画にあれば、nd ランタイムは打たずに failed で返す（頼んだ後に変わった）
export const queueAddWanted = z.strictObject({ session_id: idOf("ses"), ...queueAdd.pick({ add_id: true, github: true, tracker: true, number: true, how: true, github_user_ids: true }).shape });
export type QueueAddWanted = z.infer<typeof queueAddWanted>;
// 打った結果。applied は NDF が受けた、failed は断られた（text は理由。伏せてから切る）
export const queueAddResult = z.strictObject({ session_id: idOf("ses"), add_id: queueAdd.shape.add_id, state: z.enum(["applied", "failed"]), text: z.string().max(QUEUE_REASON_MAX).nullable() });
export type QueueAddResult = z.infer<typeof queueAddResult>;

// 会話の量の上限の延長（#2333。docs/nd-factory/context-extension.md の「nd ランタイムと API」）。待ちはセッションの中継の会話のものだけで、
// セッションの ID だけで指す。バトラー・ワーカー・レフェリーの会話を指す項目は無い
const contextExtensionReport = z.strictObject({ session_id: idOf("ses"), wait: contextExtensionWait.nullable() });
export type ContextExtensionReport = z.infer<typeof contextExtensionReport>;
const contextExtensionAnswerIdent = { session_id: idOf("ses"), wait_id: contextExtensionWait.shape.wait_id, answer_id: uuid };
const contextExtensionOutcome = z.strictObject({ ...contextExtensionAnswerIdent, result: contextExtensionResult });
export type ContextExtensionOutcome = z.infer<typeof contextExtensionOutcome>;
const contextExtensionAnswered = z.strictObject({ ...contextExtensionAnswerIdent, answer: contextExtensionAnswer });
export type ContextExtensionAnswered = z.infer<typeof contextExtensionAnswered>;

// 一時停止（paused）の間は sessions と statuses を空にし、places を載せない（決定 26）。
// 全コンテナで sessions は最大 50、places は PLACES_MAX（32）個まで
export const heartbeatRequest = z
  .object({
    sessions: z.array(heartbeatSession).max(50),
    places: z.array(heartbeatPlace).max(PLACES_MAX).optional(),
    statuses: statusList.optional(),
    // セッションのコンテナの実行が待っている承認。この項目を知らない前の版と、一時停止の間は載せない（サーバーは前の依頼を保つ）
    approvals_waiting: z.array(waitingPlace).max(SESSION_CONTAINERS_MAX).optional(),
    // セッションのコンテナの今の状態。この項目を知らない前の版と、一時停止の間は載せない
    containers: heartbeatContainers.optional(),
    // PC 本体のストレージ（disk-space.md）。まだ測っていなければ載せない。一時停止の間も載せる。この項目を知らない前の版は載せず、
    // この項目を知らない前の版の API は読み飛ばす（形が z.object なので、知らない項目で断らない）
    storage: machineStorage.optional(),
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
    own_issues_results: z.array(ownIssuesResult).max(SESSION_CONTAINERS_MAX).optional(),
    queue_add_results: z.array(queueAddResult).max(SESSION_CONTAINERS_MAX * QUEUE_ADDS_MAX).optional(),
    // 会話の量の上限の延長の待ち（#2333）。始まったときと終わったとき（wait が null）に載せ、待つ間は毎回載せる。載せないセッションは、サーバーが前の値を保つ。
    // この項目を知らない前の版と、一時停止の間は載せない
    context_extensions: z.array(contextExtensionReport).max(SESSION_CONTAINERS_MAX).optional(),
    // 延長の答えを NDF へ渡した結果。2xx を受けるまで載せる。一時停止の間も載せる
    context_extension_results: z.array(contextExtensionOutcome).max(SESSION_CONTAINERS_MAX).optional(),
    // 満杯で Docker が止まる前に動いていて、再開してほしいセッション（#1762。storage-reserve.md の「止まる前のセッションの再開」）。
    // 応答の resumes_settled に載るまで毎回載せる。この項目を知らない前の版と、一時停止の間は載せない
    resume_sessions: z.array(idOf("ses")).max(SESSION_CONTAINERS_MAX).optional(),
    // 自分のものと確かめた開発コンテナの一覧の全部。前に送ったものから変わったときだけ載せる。この項目を知らない前の版と、会話を送らない設定のマシンと、一時停止の間は載せない
    dev_containers: z.array(devContainer).max(DEV_CONTAINERS_MAX).optional(),
    // 開発コンテナの会話へのフロントからの送信と回答を、持ち主が PC で許しているか。毎回載せる。この項目を知らない前の版は載せず、サーバーは許していないものとして扱う
    dev_container_input: z.boolean().optional(),
    // 利用者が PC を休ませた印の写し。印がある間は毎回載せる。この項目を知らない前の版は載せない
    stop: machineStopMark.optional(),
    // フロントから受けた休ませる・戻す操作の、止める途中の進みと失敗。印（stop）は strictObject で前の版の API が知らない項目を断るので、分けて載せる
    stop_progress: machineStopProgress.optional(),
    // 応答の stop_wanted を受けた ID。サーバーは、同じ ID の指示を消す
    stop_taken: uuid.optional(),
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

// セッションのコンテナの `nd-doc` に伝える、共有文書の置き場（docs/nd-factory/shared-documents.md の「置き場をコンテナへ伝える」）。秘密は入らない。
// github_repo は、決めていなければ null。team_id は、置き場を決めるページの URL に使う
export const sharedDocumentPlace = z.object({ web_origin: z.url(), team_id: idOf("team"), project_id: idOf("prj"), github_repo: githubRepo.nullable() });
export type SharedDocumentPlace = z.infer<typeof sharedDocumentPlace>;
const sessionDocumentPlace = z.object({ session_id: idOf("ses"), place: sharedDocumentPlace });
export type SessionDocumentPlace = z.infer<typeof sessionDocumentPlace>;
// 開発コンテナの `nd-doc` に伝える、プロジェクト 1 つの置き場。repositories は登録したリポジトリの全部で、今いるリポジトリの origin からプロジェクトを選ぶのに使う
export const projectDocumentPlace = sharedDocumentPlace.extend({ repositories: z.array(githubRepo) });
export type ProjectDocumentPlace = z.infer<typeof projectDocumentPlace>;

// セッションのコンテナの中の AI に伝える、短いセッション ID（session-claude.md の「短いセッション ID」）。sessions は、同じ一覧に載せるほかのセッションで、
// 新しい番号から SESSION_NUMBER_ENTRIES_MAX 件まで。name は人が付けた名前で、付けていなければ null
export const SESSION_NUMBER_ENTRIES_MAX = 100;
export const sessionNumberEntry = z.object({ short_id: sessionNumber, name: sessionName.nullable(), repository: githubRepo, branch: branchName.nullable(), state: sessionContainerState });
export type SessionNumberEntry = z.infer<typeof sessionNumberEntry>;
export const sessionNumbers = z.object({ short_id: sessionNumber, sessions: z.array(sessionNumberEntry).max(SESSION_NUMBER_ENTRIES_MAX) });
export type SessionNumbers = z.infer<typeof sessionNumbers>;
const sessionNumbersOf = z.object({ session_id: idOf("ses"), numbers: sessionNumbers });
export type SessionNumbersOf = z.infer<typeof sessionNumbersOf>;

// セッションのコンテナの中の AI とスクリプトに伝える、プロジェクトの設定の写し（session-claude.md の「プロジェクトの設定の写し」）。秘密の値は入れない。
// repositories は登録したリポジトリの全部で、主（primary）を先に置く。secrets と clouds は、このセッションに渡すと決めたものだけ。
// consultation は相談のセッションか（相談では ndf supervisor の計画へ加えない）。リポジトリの追加には上限が無いので、写しは主から SESSION_PROJECT_REPOSITORIES_MAX 件までにする
export const SESSION_PROJECT_REPOSITORIES_MAX = 100;
// 写しに名前と用途を載せるシークレットの数。ミッションのセッションに渡す数には上限が無いので、写しだけを切る。載らない分も値は渡り、名前は環境変数 ND_SECRET_NAMES にある
export const SESSION_PROJECT_SECRETS_MAX = 200;
// label はシークレットの「ツールの名前 の 何の値か」。文にするのは API で、ツールを足しても nd ランタイムの更新を待たない。ツールの分からないものと、前の版の API の応答には無い
export const sessionProjectSecret = z.object({ name: secretName, kind: secretKind, description: secretDescription.nullable(), label: z.string().min(1).max(200).optional() });
export const sessionProject = z.object({
  name: z.string().min(1).max(100),
  consultation: z.boolean(),
  repositories: z.array(z.object({ github_repo: githubRepo, primary: z.boolean() })).min(1).max(SESSION_PROJECT_REPOSITORIES_MAX),
  secrets: z.array(sessionProjectSecret).max(SESSION_PROJECT_SECRETS_MAX),
  clouds: z.array(cloudName).max(cloudName.options.length),
});
export type SessionProject = z.infer<typeof sessionProject>;
const sessionProjectOf = z.object({ session_id: idOf("ses"), project: sessionProject });
export type SessionProjectOf = z.infer<typeof sessionProjectOf>;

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
  // まだ渡していない答えがある。nd ランタイムは machine.approval_answers.list を呼ぶ
  has_approval_answers: z.literal(true).optional(),
  // 終えていないセッションのコンテナの指示がある。nd ランタイムは machine.session_instructions.list を呼ぶ
  has_session_instructions: z.literal(true).optional(),
  // 始めるか、暗号文を受け取るか、止めるべき NDF の認証のログインか、認証を外す指示がある。nd ランタイムは machine.auth_logins.list を呼ぶ
  has_auth_logins: z.literal(true).optional(),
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
  own_issues_wanted: z.array(ownIssuesWanted).max(SESSION_CONTAINERS_MAX).optional(),
  queue_adds_wanted: z.array(queueAddWanted).max(SESSION_CONTAINERS_MAX * QUEUE_ADDS_MAX).optional(),
  // 要求の acceptance_tests のうち、一覧を送ってほしいもの（要約値か数が違うか、残す期限が近い。#2520）。nd ランタイムは machine.acceptance_tests.create で送る
  acceptance_tests_wanted: z.array(acceptanceWanted).max(SESSION_CONTAINERS_MAX * ACCEPTANCE_REPOSITORIES_MAX).optional(),
  // 延長の待ちへの答えのうち、まだ結果を受けていないもの（#2333）。期限の 60 秒後まで毎回載せる
  context_extension_answers: z.array(contextExtensionAnswered).max(SESSION_CONTAINERS_MAX).optional(),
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
  // 始めるか動いているセッションごとの、プロジェクトの設定の写しの全部。nd ランタイムは、開始と再開のたびと、変わったときにコンテナへ置き、載っていないセッションのコンテナから消す
  session_projects: z.array(sessionProjectOf).max(SESSION_CONTAINERS_MAX).optional(),
  // 後から渡したシークレットを、まだ置いていない動いているセッション（secrets.md の「届ける道」）。revision は届ける組の版。
  // nd ランタイムは machine.session_secrets.list で今の組を受け取って置き場を入れ替え、置けたら知らせ secrets_placed を送る。同じ版で置けなかったものは、版が上がるまで試し直さない
  session_secrets_wanted: z.array(z.strictObject({ ...containerIdent, revision: z.int().min(1) })).max(SESSION_CONTAINERS_MAX).optional(),
  // 受けた止めた印の世代。戻している途中（starting）の印は、Docker の状態を読めた回にだけ、止めたセッションの再開を書いてから載せる。
  // nd ランタイムは、自分の印の世代と同じなら印を消す（違えば、受けた後に印を書き換えたので残す）
  stop_seen: z.int().min(1).optional(),
  // フロントから受けて、まだ PC が受けていない休ませる・戻す操作（pc-stop.md の「止めた印」）。受けた ID が届くまで毎回載せる
  stop_wanted: machineStopOrder.optional(),
  // マシンの持ち主に効くフィーチャートグルの名前と真偽（#1750）。API が評価した結果だけで、ほかの利用者の値は載せない。
  // この項目を知らない前の API は載せず、nd ランタイムはどのフラグも Off として扱う
  feature_flags: z.array(evaluatedFlag).max(FEATURE_FLAGS_MAX).optional(),
  // マシンの持ち主のユーザーのスコープに書く NDF のフラグの全部（#1701）。決めていないフラグは載せない。nd ランタイムは、前に受けて今は無いフラグを消す。
  // 一時停止の間と、値を読めなかった回は、項目ごと載せない（nd ランタイムは前の値を保つ）
  ndf_features: z.array(ndfFlag).max(FEATURE_FLAGS_MAX).optional(),
});
export type HeartbeatResponse = z.infer<typeof heartbeatResponse>;

// ---- nd ランタイムの更新（#700。runtime-update.md の「フロントからの更新」） ----

// report は、進めている更新の段階か、失敗。省くと、入れる版があるかだけを聞く。
// このルートだけは、最小の版より古い nd ランタイムからも受ける（古い版が自分を更新できるように）
export const runtimeUpdateRequest = z.strictObject({
  report: z
    .strictObject({
      phase: z.enum(["fetching", "verifying", "replacing", "restarting", "failed"]),
      version: z.string().min(1).max(64),
      problem: runtimeUpdateProblem.optional(),
    })
    .refine((v) => (v.phase === "failed") === (v.problem !== undefined), { message: "problem は failed のときだけ" })
    .optional(),
});
export type RuntimeUpdateRequest = z.infer<typeof runtimeUpdateRequest>;
// 配っている版の配布物。manifest は、配布キーで署名した配布のマニフェスト（コンパクト JWS）で、nd ランタイムが自分で確かめる
export const runtimeRelease = z.strictObject({ version: z.string().min(1).max(64), url: z.string().min(1), manifest: z.string().min(1).max(4096) });
export type RuntimeRelease = z.infer<typeof runtimeRelease>;
// wanted は、今入れるか。requested は持ち主がフロントで求めた、auto は自動の更新、null は今は入れない。release が null なら、入れる版が無い
export const runtimeUpdateResponse = z.strictObject({
  release: runtimeRelease.nullable(),
  wanted: z.enum(["requested", "auto"]).nullable(),
  // 自動の更新がオンか。本体の版が変わらない更新（コンテナの部分だけ）を入れるかを、nd ランタイムが決める。機能 runtime_container を知らせた版にだけ載せる
  auto_update: z.boolean().optional(),
  request_interval_seconds: requestIntervalSeconds,
});
export type RuntimeUpdateResponse = z.infer<typeof runtimeUpdateResponse>;

// ---- ndf設定（#752。detail/ndf-settings.md） ----

// 見る場所 1 つの読み取り。定義は要約値だけを送り、応答が求めたときに、同じ読み取りへ本体を添えて送り直す
export const ndfSettingReportRequest = z.strictObject({ reading: ndfSettingReading, definitions: ndfDefinitions.optional() });
export type NdfSettingReportRequest = z.infer<typeof ndfSettingReportRequest>;
// closed は、サーバーが知らない場所（削除したセッションなど）の読み取りで、何も残さない。definitions_wanted は、定義の本体を持っていないこと
export const ndfSettingReportResponse = z.strictObject({ result: z.enum(["recorded", "closed"]), definitions_wanted: z.boolean(), request_interval_seconds: requestIntervalSeconds });
export type NdfSettingReportResponse = z.infer<typeof ndfSettingReportResponse>;

// 1 回に渡す変更の数の上限。残りは次の回に渡す
export const NDF_CHANGE_BATCH_MAX = 50;
export const ndfSettingsRequest = z.strictObject({});
// 所有PC のスコープの変更 1 つ。value が null なら削除。expected は、フロントで見ていた今の値（無ければ null）
export const machineNdfChange = z.strictObject({ change_id: idOf("nsc"), key: ndfSettingKey, value: ndfWrittenValue.nullable(), expected: z.string().min(1).max(NDF_SETTING_VALUE_MAX).nullable() });
export type MachineNdfChange = z.infer<typeof machineNdfChange>;
// リポジトリの変更。number が null なら、changes と dockerfile（プロジェクトの Dockerfile。変えなければ無い）をまとめて Pull Request にする。
// 番号があれば、その Pull Request がまだ開いているかだけを確かめる。prepare なら、.ndf/ の無いリポジトリへ、NDF に作らせた設定を足す。
// sub_patrol なら、メインのリポジトリの設定 `queue.sub_patrols` のうち、1 つのサブリポジトリの値だけを変える。changes には載せない
export const machineNdfPull = z.strictObject({ change_id: idOf("nsc"), team_id: idOf("team"), repository: githubRepo, number: ndfPullOutcome.number, changes: z.array(ndfRepositoryChange).max(NDF_PULL_CHANGES_MAX), dockerfile: ndfDockerfileChange.optional(), prepare: z.literal(true).optional(), sub_patrol: subPatrolChange.optional() });
export type MachineNdfPull = z.infer<typeof machineNdfPull>;
// user はユーザーの設定の全体と版。フロントから 1 度も保存していなければ null で、PC のファイルには触れない
export const ndfSettingsResponse = z.strictObject({
  user: z.strictObject({ version: z.int().min(1), values: z.array(ndfWrittenSetting).max(NDF_SETTINGS_MAX) }).nullable(),
  changes: z.array(machineNdfChange).max(NDF_CHANGE_BATCH_MAX),
  // リポジトリの変更と、この PC で使用するチーム。渡すものが無いときと、受け取れない前の nd ランタイムには付けない
  repositories: z.strictObject({ enabled_team_ids: z.array(idOf("team")), pulls: z.array(machineNdfPull).min(1).max(NDF_CHANGE_BATCH_MAX) }).optional(),
  request_interval_seconds: requestIntervalSeconds,
});
export type NdfSettingsResponse = z.infer<typeof ndfSettingsResponse>;

// 変更ごとの結果と、ユーザーの設定を受け取った結果。current は conflict のときの、変える先の今の値（無ければ null）、text と problem は断った理由
export const ndfChangeResult = z.strictObject({
  change_id: idOf("nsc"),
  state: z.enum(["applied", "conflict", "failed"]),
  current: z.string().min(1).max(NDF_SETTING_VALUE_MAX).nullable(),
  text: z.string().max(NDF_SETTING_TEXT_MAX),
});
export type NdfChangeResult = z.infer<typeof ndfChangeResult>;
export const ndfPullResult = z.strictObject({ change_id: idOf("nsc"), state: ndfPullState.exclude(["pending", "handed", "withdrawn"]), ...ndfPullOutcome });
export type NdfPullResult = z.infer<typeof ndfPullResult>;
export const ndfSettingResultsRequest = z
  .strictObject({ results: z.array(ndfChangeResult).max(NDF_CHANGE_BATCH_MAX), user: z.strictObject({ version: z.int().min(1), problem: z.string().max(NDF_SETTING_TEXT_MAX).nullable() }).optional(), pulls: z.array(ndfPullResult).min(1).max(NDF_CHANGE_BATCH_MAX).optional() })
  .refine((v) => v.results.length > 0 || v.user !== undefined || v.pulls !== undefined, { message: "results・user・pulls のどれかを載せる" });
export type NdfSettingResultsRequest = z.infer<typeof ndfSettingResultsRequest>;
export const ndfSettingResultsResponse = z.strictObject({ results: z.array(z.enum(["recorded", "closed"])).max(NDF_CHANGE_BATCH_MAX), request_interval_seconds: requestIntervalSeconds });

// ---- PC の認証情報の候補（#1505。docs/nd-factory/secret-transfer.md の「見つける場所」） ----

// 1 回に渡す、探す依頼の数の上限。残りは次の回に渡す
export const SECRET_SCAN_BATCH_MAX = 8;
export const secretScansRequest = z.strictObject({});
// まだ候補を返していない依頼。nd ランタイムは決めた場所を 1 回読み、どの依頼にも同じ候補を返す
export const secretScansResponse = z.strictObject({ scans: z.array(z.strictObject({ scan_id: idOf("scn") })).max(SECRET_SCAN_BATCH_MAX), request_interval_seconds: requestIntervalSeconds });
export type SecretScansResponse = z.infer<typeof secretScansResponse>;
// 依頼ごとの候補。候補は名前・種類・場所・大きさ・推す扱いだけで、値の欄を形の上で持たない
export const secretScanResult = z.strictObject({ scan_id: idOf("scn"), candidates: z.array(secretCandidate).max(SECRET_CANDIDATES_MAX) });
export type SecretScanResult = z.infer<typeof secretScanResult>;
export const secretScanResultsRequest = z
  .strictObject({ scans: z.array(secretScanResult).min(1).max(SECRET_SCAN_BATCH_MAX) })
  .refine((v) => new Set(v.scans.map((scan) => scan.scan_id)).size === v.scans.length, { message: "scan_id が重なる" });
export type SecretScanResultsRequest = z.infer<typeof secretScanResultsRequest>;
// closed は、期限を過ぎたか、もう候補を受けた依頼
export const secretScanResultsResponse = z.strictObject({ results: z.array(z.enum(["recorded", "closed"])).max(SECRET_SCAN_BATCH_MAX), request_interval_seconds: requestIntervalSeconds });

// ---- GitHub の仲立ち（#1597。docs/nd-factory/detail/work-repository.md の「GitHub の仲立ち」） ----

export const GITHUB_ASK_BATCH_MAX = 8;
export const GITHUB_WRITE_BATCH_MAX = 40;
const githubTarget = githubRequestRow.pick({ session_id: true, request_id: true, repository: true, repository_id: true, visibility: true });
/** 本人への依頼 1 件。publication が null なら書き込み先の許可 */
export const githubAsk = z.strictObject({ ...githubTarget.shape, publication: githubPublication.nullable() });
export type GithubAsk = z.infer<typeof githubAsk>;
/** 出した公開の文の結果。problem が null なら出した */
export const githubSendResult = z.strictObject({ session_id: idOf("ses"), request_id: uuid, url: issueUrl.nullable(), problem: githubSendProblem.nullable() });
export type GithubSendResult = z.infer<typeof githubSendResult>;
/** 仲立ちが扱った書き込み 1 件。操作の記録に 1 行ずつ残す */
export const githubWrite = z.strictObject({ session_id: idOf("ses"), ...auditGithub.shape });
export type GithubWrite = z.infer<typeof githubWrite>;
export const githubRequestsRequest = z.strictObject({ asks: z.array(githubAsk).max(GITHUB_ASK_BATCH_MAX), results: z.array(githubSendResult).max(GITHUB_ASK_BATCH_MAX), writes: z.array(githubWrite).max(GITHUB_WRITE_BATCH_MAX) });
export type GithubRequestsRequest = z.infer<typeof githubRequestsRequest>;
/** 本人が読んで確定した文。1 回だけ渡し、応答が届かなくても渡し直さない（二重に出さない） */
export const githubSend = z.strictObject({ ...githubTarget.shape, publication: githubPublication });
export type GithubSend = z.infer<typeof githubSend>;
/** 渡した後に結果が届かない文。GitHub を読むだけで、送り直さない。since は文を渡した時刻で、これより前からあるものは数えない */
export const githubCheck = z.strictObject({ ...githubSend.shape, since: utcDateTime });
export type GithubCheck = z.infer<typeof githubCheck>;
export const githubRequestsResponse = z.strictObject({
  // このマシンで今効いている、書き込み先の許可の全部。nd ランタイムは持っている許可をこれに置き換える
  grants: z.array(z.strictObject({ session_id: idOf("ses"), repository_id: githubRepositoryId })),
  publications: z.array(githubSend).max(GITHUB_ASK_BATCH_MAX),
  // github_check を知らせた nd ランタイムにだけ載せる。結果が届くまで、同じ文を何度でも渡す
  checks: z.array(githubCheck).max(GITHUB_ASK_BATCH_MAX).optional(),
  request_interval_seconds: requestIntervalSeconds,
});
export type GithubRequestsResponse = z.infer<typeof githubRequestsResponse>;

// ---- シークレットの接続の確認（#2186。docs/nd-factory/mission-scenarios.md の「接続の確認」） ----

// 1 回に渡す依頼の数の上限。残りは次の回に渡す
export const SECRET_CHECK_BATCH_MAX = 4;
export const secretChecksRequest = z.strictObject({});
// 確認 1 回。打つ操作はツールの ID で決まり、値は session_id のコンテナに置いてあるものを読む。name は値の環境変数の名前。1 回だけ渡す
export const secretCheckOrder = z.strictObject({ check_id: idOf("sck"), ...containerIdent, tool: secretToolId, name: secretName });
export type SecretCheckOrder = z.infer<typeof secretCheckOrder>;
export const secretChecksResponse = z.strictObject({ checks: z.array(secretCheckOrder).max(SECRET_CHECK_BATCH_MAX), request_interval_seconds: requestIntervalSeconds });
// 結果の種類だけを返す。値・相手の応答・コマンドの出力の欄は形の上で持たない
export const secretCheckResultRequest = z.strictObject({ check_id: idOf("sck"), result: secretCheckResult });
export type SecretCheckResultRequest = z.infer<typeof secretCheckResultRequest>;
// closed は、このマシンへ渡していないか、期限を過ぎたか、もう結果を受けた依頼
export const secretCheckResultResponse = z.strictObject({ result: z.enum(["recorded", "closed"]), request_interval_seconds: requestIntervalSeconds });

// ---- PC の認証情報の転送の確定と値（#1505。docs/nd-factory/secret-transfer.md の「値の届け方」） ----

// 1 回に渡す確定の数の上限。残りは次の回に渡す
export const SECRET_TRANSFER_BATCH_MAX = 4;
export const secretTransfersRequest = z.strictObject({});
// 確定した候補 1 件の読み方。index は確定の候補の並びの番号。値は含まない
export const secretTransferOrderEntry = z.strictObject({ index: z.int().min(0).max(SECRET_TRANSFER_ENTRIES_MAX - 1), kind: secretKind, location: secretLocation, source_name: secretName.nullable() });
export type SecretTransferOrderEntry = z.infer<typeof secretTransferOrderEntry>;
export const secretTransferOrder = z.strictObject({ transfer_id: idOf("stf"), entries: z.array(secretTransferOrderEntry).min(1).max(SECRET_TRANSFER_ENTRIES_MAX) });
export type SecretTransferOrder = z.infer<typeof secretTransferOrder>;
// まだ値を送っていない、期限の内の確定
export const secretTransfersResponse = z.strictObject({ transfers: z.array(secretTransferOrder).max(SECRET_TRANSFER_BATCH_MAX), request_interval_seconds: requestIntervalSeconds });
export type SecretTransfersResponse = z.infer<typeof secretTransfersResponse>;

// 候補 1 件の値。読めなかったか上限を超えた候補は、値を持たずに problem を持つ。値の長さはバイトで数えるので、正しい上限は受け取りの関数が照らす。
// 環境変数に入れられない NUL は受けない
// eslint-disable-next-line no-control-regex
const transferValue = z.string().min(1).max(SECRET_VALUE_MAX_BYTES).regex(/^[^\u0000]*$/);
export const secretTransferValue = z.union([
  z.strictObject({ index: z.int().min(0).max(SECRET_TRANSFER_ENTRIES_MAX - 1), value: transferValue }),
  z.strictObject({ index: z.int().min(0).max(SECRET_TRANSFER_ENTRIES_MAX - 1), problem: z.enum(["unreadable", "value_too_long"]) }),
]);
export type SecretTransferValue = z.infer<typeof secretTransferValue>;
// 確定 1 回の値。確定の候補の部分集合でなければ、受け取りの関数が全体を断る
export const secretTransferDeliverRequest = z
  .strictObject({ transfer_id: idOf("stf"), values: z.array(secretTransferValue).min(1).max(SECRET_TRANSFER_ENTRIES_MAX) })
  .refine((v) => new Set(v.values.map((value) => value.index)).size === v.values.length, { message: "index が重なる" });
export type SecretTransferDeliverRequest = z.infer<typeof secretTransferDeliverRequest>;
// recorded は登録を終えた（entries は確定の候補の並びの順の結果）。closed は、期限を過ぎたか、もう値を受けたか、無い確定で、何も登録していない
export const secretTransferDeliverResponse = z.strictObject({
  result: z.enum(["recorded", "closed"]),
  entries: z.array(secretTransferResult.nullable()).max(SECRET_TRANSFER_ENTRIES_MAX),
  request_interval_seconds: requestIntervalSeconds,
});
export type SecretTransferDeliverResponse = z.infer<typeof secretTransferDeliverResponse>;

// ---- 相談しながら送る転送の案（#1505。docs/nd-factory/secret-transfer.md の「相談しながら送る」） ----

// 「ndf-home」のセッションの中の `nd-secret-transfer` が探した候補と、AI が書いた案。entries が空なら、探した候補を残すだけで案は無い。
// 候補は nd ランタイムが PC で探したもので、コンテナの書いたものを使わない。案の行は候補の番号で指し、値の欄を形の上で持たない
export const secretTransferPlanRequest = z.strictObject({
  session_id: idOf("ses"),
  candidates: z.array(secretCandidate).max(SECRET_CANDIDATES_MAX),
  entries: z.array(secretTransferPlanEntry).max(SECRET_TRANSFER_ENTRIES_MAX),
});
export type SecretTransferPlanRequest = z.infer<typeof secretTransferPlanRequest>;
// recorded は探した結果（と案）を残した。transferred はミッションのセッションで、確定を待たずに転送を始めた。refused の理由は、not_solo「ndf-home」のセッションでない・
// not_found 動いているセッションが無い・not_copyable「写す」でない候補か無い候補を指した。転送を始めるときに断った理由は、操作の理由のコードのまま返し、
// index はそれが当たる行の番号。transferred と、この 3 つのほかの理由と index は、機能 direct_transfer を知らせた nd ランタイムにだけ返す
export const secretTransferPlanResponse = z.strictObject({
  result: z.discriminatedUnion("result", [
    z.strictObject({ result: z.literal("recorded"), scan_id: idOf("scn") }),
    z.strictObject({ result: z.literal("transferred"), scan_id: idOf("scn"), transfer_id: idOf("stf") }),
    z.strictObject({ result: z.literal("refused"), reason: z.string().regex(/^[a-z_]{1,64}$/), index: z.int().min(0).optional() }),
  ]),
  request_interval_seconds: requestIntervalSeconds,
});
export type SecretTransferPlanResponse = z.infer<typeof secretTransferPlanResponse>;
export type SecretTransferPlanOutcome = SecretTransferPlanResponse["result"];

// ---- 設定の案（#1598。docs/nd-factory/detail/api.md の「設定の案」） ----

// ミッションのセッションが出す案。changes が空なら、今の設定を読むだけ
export const settingPlanRequest = z.strictObject({ session_id: idOf("ses"), changes: z.array(sessionSettingChange).max(SETTING_PLAN_CHANGES_MAX) });
export type SettingPlanRequest = z.infer<typeof settingPlanRequest>;
// 今の設定。持ち主本人が見られるものだけ。plans は、このセッションの期限の内の案と、変更ごとの状態（新しい順）
// 省ける項目は、機能 current_settings を知らせた nd ランタイムにだけ載せる値で、載せるときはどれも載せる（ミッションシナリオの手順書が使う。#2183）。
// 前の版の API の応答を新しい nd ランタイムが読めるよう、必須にしない。シークレットは値も説明も持たない
const heldSecret = { name: secretName, kind: secretKind, delivery: secretDelivery, has_value: z.boolean() };
const currentSettings = z.strictObject({
  // ndf-home のリポジトリを登録してあるか
  ndf_home: z.boolean().optional(),
  // 通知先を 1 つ以上登録してあるか
  has_notification_target: z.boolean().optional(),
  // 読んだセッションが動いているマシンと、人が話す今の会話（まだ届いていなければ null）。会話へ戻るリンクに使う
  session: z.strictObject({ machine_id: idOf("mch"), conversation_id: wrapperId.nullable() }),
  account: z.strictObject({ display_name: z.string(), locale: z.enum(["ja", "en"]), conversation_language: conversationLanguage, time_zone: timeZone, color_theme: colorTheme }),
  teams: z.array(z.strictObject({ team_id: idOf("team"), name: z.string(), my_role: z.enum(["owner", "member"]) })),
  projects: z.array(
    z.strictObject({
      project_id: idOf("prj"),
      team_id: idOf("team"),
      name: z.string(),
      repositories: z.array(z.strictObject({ github_repo: githubRepo, primary: z.boolean() })).optional(),
      // 共有文書の置き場のリポジトリ。決めていなければ null
      shared_documents: githubRepo.nullable().optional(),
      // 本人の PC で動いているセッション。名前を付ける前の行なら name は null
      sessions: z.array(z.strictObject({ session_id: idOf("ses"), machine_id: idOf("mch"), name: z.string().nullable() })).optional(),
    }),
  ),
  machines: z.array(
    z.strictObject({
      machine_id: idOf("mch"),
      name: z.string(),
      enabled_team_ids: z.array(idOf("team")),
      container: z.int().nullable(),
      machine: z.int().nullable(),
      // NDF の認証の状態。PC がまだ知らせていなければ null。name は Claude アカウントの名前
      ndf_auths: z.array(z.strictObject({ kind: ndfAuthKind, name: ndfAccountName.nullable(), state: ndfAuthState })).nullable().optional(),
    }),
  ),
  secrets: z
    .array(
      z.discriminatedUnion("holder", [
        z.strictObject({ holder: z.literal("user"), ...heldSecret }),
        z.strictObject({ holder: z.literal("team"), team_id: idOf("team"), ...heldSecret }),
        z.strictObject({ holder: z.literal("project"), project_id: idOf("prj"), ...heldSecret }),
      ]),
    )
    .optional(),
  plans: z.array(z.strictObject({ plan_id: idOf("spl"), direct: z.boolean(), changes: z.array(z.strictObject({ kind: z.string(), state: settingPlanChange.shape.state })) })),
});
export type CurrentSettings = z.infer<typeof currentSettings>;
// planned は案を残した（フロントでの確定を待つ）。refused の reason は断った理由（not_mission と、
// 変更ごとの操作の理由）で、index は断った変更の番号（案の全体なら null）
export const settingPlanResponse = z.strictObject({
  result: z.discriminatedUnion("result", [
    z.strictObject({ result: z.literal("settings"), settings: currentSettings }),
    z.strictObject({ result: z.literal("planned"), plan_id: idOf("spl") }),
    z.strictObject({ result: z.literal("refused"), reason: z.string().regex(/^[a-z_]{1,64}$/), index: z.int().min(0).nullable() }),
  ]),
  request_interval_seconds: requestIntervalSeconds,
});
export type SettingPlanOutcome = z.infer<typeof settingPlanResponse>["result"];

// ---- NDF の認証のログイン（#626。machine-auth.md の「フロントからの認証」） ----

// removals は、認証を外す指示と取り消しを受けられる nd ランタイムだけが付ける。付けない前の版には、どちらも返さない
export const authLoginsRequest = z.strictObject({ removals: z.literal(true).optional() });
// requested は始めるログイン、sent は暗号文を受け取るログイン。暗号文は sent のときだけ載る。removal が付いたものは、ログインでなく認証を外す指示
export const machineAuthLogin = z.strictObject({
  login_id: idOf("aul"),
  kind: ndfAuthKind,
  name: ndfAccountName.nullable(),
  state: z.enum(["requested", "sent"]),
  sealed: sealedCode.nullable(),
  removal: z.literal(true).optional(),
});
export type MachineAuthLogin = z.infer<typeof machineAuthLogin>;
// cancelled は、フロントで取り消し、マシンがまだ止め終えたと知らせていないログイン（failed の cancelled を知らせるまで返す）
export const authLoginsResponse = z.strictObject({ logins: z.array(machineAuthLogin).max(NDF_AUTHS_MAX), cancelled: z.array(idOf("aul")).max(NDF_AUTHS_MAX).optional(), request_interval_seconds: requestIntervalSeconds });

// waiting は URL を出したこと（デバイスの形はコード、暗号文を戻す種類は公開鍵を添える）、received は暗号文を受け取ったこと（サーバーは暗号文を消す）。
// preparing は、受け取ったログインの URL を出す前の段階（初回の準備はイメージの組み立ての段を添える。分からなければ null）。準備の間は間隔ごとに送り直し、サーバーはそのたびに期限を延ばす
export const authReport = z.discriminatedUnion("kind", [
  z.strictObject({ login_id: idOf("aul"), kind: z.literal("preparing"), phase: authLoginPhase, steps: imageBuildSteps.nullable() }),
  z.strictObject({ login_id: idOf("aul"), kind: z.literal("waiting"), url: authUrl, user_code: authUserCode.nullable(), public_key: authPublicKey.nullable() }),
  z.strictObject({ login_id: idOf("aul"), kind: z.enum(["received", "succeeded"]) }),
  z.strictObject({ login_id: idOf("aul"), kind: z.literal("failed"), problem: authLoginProblem }),
]);
export type AuthReport = z.infer<typeof authReport>;
// statuses は、知らせる回のマシンの認証の状態のすべて。省くと前の値を保つ
export const authReportsRequest = z
  .strictObject({ reports: z.array(authReport).max(NDF_AUTHS_MAX), statuses: z.array(ndfAuthStatus).max(NDF_AUTHS_MAX).optional() })
  .refine((v) => v.reports.length > 0 || v.statuses !== undefined, { message: "reports か statuses のどちらかを載せる" });
export const authReportsResponse = z.strictObject({ results: z.array(z.enum(["recorded", "closed"])).max(NDF_AUTHS_MAX), request_interval_seconds: requestIntervalSeconds });

// ---- 手元の入力（フロントからの、問いへの答えと会話の文。#400・#401） ----

// 1 回に渡す入力と、1 回に受ける結果の数の上限
export const INPUT_BATCH_MAX = 16;

// messages は会話の文を、interrupts は応答の停止を、origins はエージェントが組んだ会話の文（出所の付いた文）を受け取れる nd ランタイムだけが付ける。
// 付けない前の版には返さない。前の版は出所を読めず、人の印を付けて渡してしまう（#1085）。commands は、許す命令を端末へ打ち込める nd ランタイムだけが付ける。
// session_messages は、別のセッションから届いた文（origin が session_message）を読める nd ランタイムだけが付ける。前の版は知らない出所で応答の全体を読めなくなるので、付けない版には返さない。
// acceptance_tests は、受け入れテストの依頼の文（origin が acceptance_start か acceptance_drop）を読める nd ランタイムだけが付ける。理由は session_messages と同じで、付けない版には返さない
export const inputsRequest = z.strictObject({ messages: z.literal(true).optional(), interrupts: z.literal(true).optional(), origins: z.literal(true).optional(), commands: z.literal(true).optional(), session_messages: z.literal(true).optional(), acceptance_tests: z.literal(true).optional() });

// 渡す前（pending）と、渡し始めて結果を受けていない（claimed）入力を、古い順に返す。会話の文は、会話ごとに最も古い 1 つだけを返す
export const machineInput = z.strictObject({
  input_id: idOf("inp"),
  container_id: containerId,
  session_id: wrapperId,
  question_id: inputQuestionId,
  answers: inputAnswers,
  // 画像を添えた会話の文にだけ付く、並びの順の画像。url は期限付きの取り出し先で、ログに出さない
  images: z.array(z.strictObject({ image_id: idOf("img"), ...inputImageFacts, url: z.string().min(1) })).min(1).max(INPUT_IMAGES_MAX).optional(),
  // 応答の停止にだけ付く
  interrupt: z.literal(true).optional(),
  // 応答の停止にだけ付く、先に取り消す会話の文の ID。会話に渡っていなければその文だけを外し、渡っていれば、その文を読んだ応答を止める
  message_id: idOf("inp").optional(),
  // 許す命令の文にだけ付く。nd ランタイムは hook へ置かず、端末へ打ち込む（machine-inputs.md の「端末へ打ち込む決まり」）
  command: z.literal(true).optional(),
  // エージェントが組んだ会話の文にだけ付く。nd ランタイムは、人の印でなくエージェントの印を頭に付ける
  origin: inputOrigin.optional(),
  // 別のセッションから届いた文にだけ付く、送り元の短いセッション ID の番号。頭の 1 行に書く
  from_short_id: sessionNumber.optional(),
  state: z.enum(["pending", "claimed"]),
});
export type MachineInput = z.infer<typeof machineInput>;

export const inputsResponse = z.strictObject({
  inputs: z.array(machineInput).max(INPUT_BATCH_MAX),
  // 会話の文の頭に添える、持ち主の呼び名。会話の文があるときだけ載せる
  owner_name: z.string().min(1).max(64).optional(),
  request_interval_seconds: requestIntervalSeconds,
});

// claimed は手元へ渡す直前に記す（記した後は取り下げられない）。failed は、渡す時点で問いが閉じていたか、会話が受け取れない。
// pending は会話の文だけが使い、渡し始めたが渡らなかったと分かったときに渡す前へ戻す
// withdrawn も会話の文だけが使い、フロントで取り消した文を、会話に渡る前に外したときに記す
// failure は、渡せなかった会話の文にだけ付ける
export const inputResult = z.strictObject({ input_id: idOf("inp"), state: z.enum(["claimed", "delivered", "failed", "pending", "withdrawn"]), failure: inputFailure.optional() });
export type InputResult = z.infer<typeof inputResult>;
export const inputResultsRequest = z.strictObject({ results: z.array(inputResult).min(1).max(INPUT_BATCH_MAX) });

// 結果ごとの扱い。closed は今の状態と合わない（取り下げた・期限で消えた）もので、nd ランタイムはその入力を渡さずに捨てる
export const inputResultsResponse = z.strictObject({ results: z.array(z.enum(["recorded", "closed"])).max(INPUT_BATCH_MAX), request_interval_seconds: requestIntervalSeconds });

// ---- 別のセッションへ指示を送る（#1983。session-messages.md） ----

// session_id は送り元のセッション。送り先は短いセッション ID の番号で指し、to_name は送り元が見ている送り先の名前（名前が無ければ null）で、今の名前と照らす。
// request_id は送り元が文ごとに決め、送り直しても変えない
export const sessionMessageRequest = z.strictObject({ request_id: uuid, session_id: idOf("ses"), to_short_id: sessionNumber, to_name: sessionName.nullable(), text: z.string().trim().min(1).max(INPUT_ANSWER_MAX) });
export type SessionMessageRequest = z.infer<typeof sessionMessageRequest>;
// 断る理由。not_mission は送り元が動いていないか、送り元と送り先のどちらもミッションのセッションでない、not_found は無い番号（ほかの人のセッションも同じ）、same_session は送り元と同じ、
// name_mismatch は名前が違う、not_running は止まっているか動く途中、no_organizer はオーガナイザーの会話が無い
export const sessionMessageRefusal = z.enum(["not_mission", "not_found", "same_session", "name_mismatch", "not_running", "no_organizer"]);
export type SessionMessageRefusal = z.infer<typeof sessionMessageRefusal>;
// accepted は、渡す前の入力として残した（まだ届いていない）
export const sessionMessageResponse = z.strictObject({
  result: z.discriminatedUnion("result", [z.strictObject({ result: z.literal("accepted"), input_id: idOf("inp") }), z.strictObject({ result: z.literal("refused"), reason: sessionMessageRefusal })]),
  request_interval_seconds: requestIntervalSeconds,
});
export type SessionMessageResponse = z.infer<typeof sessionMessageResponse>;

// ---- 設定の控え（#2119。settings-backup.md の「控えの状態」） ----

export const settingsBackupGetRequest = z.strictObject({});
// 書く中身。digest は中身の要約値で、結果に添えて返す。repository は ndf-home の今の名前。commit は、このサーバーが前に控えを書いたコミットで、
// 1 度も書いていなければ null。nd ランタイムは、そこから控えのファイルが変わっていればマージしない
export const settingsBackupHanded = z.strictObject({
  digest: sha256Hex,
  repository: githubRepo,
  commit: commitSha.nullable(),
  files: z.array(z.strictObject({ path: z.enum(Object.values(SETTINGS_BACKUP_PATHS)), text: z.string().min(1) })).min(1),
});
export type SettingsBackupHanded = z.infer<typeof settingsBackupHanded>;
// backup が null なら、書くものが無いか、ほかのマシンが書いているか、書いてはいけない
export const settingsBackupGetResponse = z.strictObject({ backup: settingsBackupHanded.nullable(), request_interval_seconds: requestIntervalSeconds });
export type SettingsBackupGetResponse = z.infer<typeof settingsBackupGetResponse>;

const pullNumber = z.int().min(1);
// written は既定のブランチへ入った（commit は、控えを書いたコミット。マージのコミットではない。リポジトリの控えが既に同じ中身なら、pull_number は null）、stopped はほかで変わっていたので Pull Request を開いたまま止めた。
// 書けなかったときは送らない。待つ時間が過ぎると、サーバーがもう一度指示を出す
export const settingsBackupUpdateRequest = z.strictObject({
  digest: sha256Hex,
  outcome: z.discriminatedUnion("state", [z.strictObject({ state: z.literal("written"), commit: commitSha, pull_number: pullNumber.nullable() }), z.strictObject({ state: z.literal("stopped"), pull_number: pullNumber })]),
});
export type SettingsBackupUpdateRequest = z.infer<typeof settingsBackupUpdateRequest>;
// closed は、最後に渡したマシンと中身の結果でないので残さなかった
export const settingsBackupUpdateResponse = z.strictObject({ result: z.enum(["recorded", "closed"]), request_interval_seconds: requestIntervalSeconds });
export type SettingsBackupUpdateResponse = z.infer<typeof settingsBackupUpdateResponse>;

// WebSocket の通知。input は渡す前の入力があること、session はセッションのコンテナの指示があること、auth は NDF の認証のログインがあること、
// update は持ち主が nd ランタイムの更新を求めたこと、settings は持ち主が ndf設定のページで見る場所を開いたか、設定を変えたこと、stop は休ませる・戻す操作があること、wake は見ている人が来たことだけを知らせる
export const socketMessage = z.strictObject({ type: z.enum(["wake", "input", "session", "auth", "update", "settings", "stop"]) });
export type SocketMessage = z.infer<typeof socketMessage>;

// ---- 収集コンテナとのやりとり（nd ランタイムと収集コンテナの間の形。サービスへは送らない） ----

const cursor = z.strictObject({
  container_id: containerId,
  agent_id: agentId.optional(),
  path: z.string().min(1),
  device: z.number(),
  inode: z.number(),
  offset: z.int().min(0),
});

// 手元の会話へ渡す文。text は、出所を示す 1 行を頭に付けたもの
export const sessionMessage = z.strictObject({ input_id: idOf("inp"), text: z.string().min(1) });
export type SessionMessage = z.infer<typeof sessionMessage>;

export const collectRequest = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("collect"),
    cursors: z.array(cursor),
    max_bytes: z.int().min(1).max(BATCH_BODY_LIMIT),
    // この時刻（ミリ秒）から後に書かれた会話ログの一覧も返させる（一時停止の記録を送らない範囲へ変換する回だけ）
    changed_since: z.int().min(0).optional(),
  }),
  // 開発コンテナの問いへ答えを置く。answer が null なら、確定した答えの後片付けをする
  z.strictObject({
    op: z.literal("answer"),
    container_id: containerId,
    session_id: wrapperId,
    question_id: questionId,
    answer: z.strictObject({ input_id: idOf("inp"), answers: questionAnswers }).nullable(),
  }),
  // 開発コンテナの会話へ文を置く。message が null なら、確定した文の後片付けをする。cancel があれば、置いてあるその文だけを、hook が受け取る前なら外す
  z.strictObject({ op: z.literal("message"), container_id: containerId, session_id: wrapperId, message: sessionMessage.nullable(), cancel: idOf("inp").optional() }),
  // 会話の文に添える画像 1 枚を、共有ディレクトリの images/<入力の ID>/ に書かせる。body は base64
  z.strictObject({
    op: z.literal("image"),
    container_id: containerId,
    session_id: wrapperId,
    input_id: idOf("inp"),
    number: z.int().min(1).max(INPUT_IMAGES_MAX),
    extension: z.enum(["png", "jpg", "gif", "webp"]),
    body: z.string().min(1),
  }),
  z.strictObject({ op: z.literal("sweep"), docker_ids: z.array(z.string().min(1)), now: z.int().min(0) }),
  // 実行の会話の会話ログを、offset から 1 チャンク読む（#1458）。path はコンテナの会話ログの置き場（projects/）の下の「<フォルダ>/<会話の ID>.jsonl」
  z.strictObject({ op: z.literal("talk"), container_id: containerId, path: z.string().regex(/^[^/\\]+\/[A-Za-z0-9_-]{1,128}\.jsonl$/), offset: z.int().min(0) }),
]);
export type CollectRequest = z.infer<typeof collectRequest>;

// 読めなかったものは理由の種類だけを返す。outside_volume は会話ログの実パスが /nd-relay/<コンテナの ID>/ の外にあるもの（設計書の決定 23）
const skipped = z.strictObject({ skipped: z.enum(["unreadable", "too_large", "invalid_json", "rejected_path", "outside_volume"]) });

const collectSession = z.union([
  z.strictObject({
    container_id: containerId,
    // セッションファイルの中身
    file: z.record(z.string(), z.unknown()),
    subagents: z.array(z.strictObject({ path: z.string().min(1), agent_id: agentId, tool_use_id: z.string().min(1).max(128).optional() })),
  }),
  skipped.extend({ container_id: containerId }),
]);

const collectStatus = z.union([
  z.strictObject({ container_id: containerId, session_id: wrapperId, status: z.record(z.string(), z.unknown()) }),
  skipped.extend({ container_id: containerId, session_id: wrapperId }),
]);

// 共有ディレクトリにある問い 1 つの状態。answer は置いてある答えの入力の ID、result は確定した答えの入力の ID と、その答えが通ったか
export const questionState = z.strictObject({
  session_id: wrapperId,
  question_id: questionId,
  open: z.boolean(),
  answer: idOf("inp").nullable(),
  result: z.strictObject({ input_id: idOf("inp"), delivered: z.boolean() }).nullable(),
});
export type QuestionState = z.infer<typeof questionState>;

// 会話の文の受け渡しの状態。phase は、文を待っている（idle）・作業中（busy）・受け取れない（closed）。
// message は置いてある文の、handed は待っていた hook が受け取った文の、入力の ID。landed は、handed の文が会話ログに載ったか（確かめられなければ無い）
export const messageState = z.strictObject({
  session_id: wrapperId,
  phase: z.enum(["idle", "busy", "closed"]),
  message: idOf("inp").nullable(),
  handed: idOf("inp").nullable(),
  landed: z.boolean().optional(),
});
export type MessageState = z.infer<typeof messageState>;

const collectRead = z.strictObject({
  path: z.string().min(1),
  device: z.number(),
  inode: z.number(),
  size: z.int().min(0),
  // readChunk の結果（本文は base64）
  offset: z.int().min(0),
  body: z.string(),
  prev_tail_sha256: z.union([sha256Hex, z.literal("")]),
});

const changedLog = z.strictObject({
  path: z.string().min(1),
  size: z.int().min(0),
  // 最後に書かれた時刻と、作られた時刻（分からなければ 0）。ミリ秒
  modified_at: z.int(),
  created_at: z.int(),
});

export const collectResponse = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("collect"),
    // /nd-relay の下のコンテナ。container.json を読めたか・container.json の name・最後に変わった時刻
    containers: z.array(
      z.strictObject({
        container_id: containerId,
        container_json: z.boolean(),
        container_name: z.string().min(1).max(64).nullable(),
        changed_at: z.int().min(0).nullable(),
        docker_container_id: z.string().min(1).optional(),
      }),
    ),
    sessions: z.array(collectSession),
    statuses: z.array(collectStatus),
    reads: z.array(collectRead),
    // changed_since から後に書かれた会話ログ（本文は読まない）。一覧を作れなかったコンテナは載せない
    changed_logs: z.array(z.strictObject({ container_id: containerId, logs: z.array(changedLog) })).optional(),
    questions: z.array(questionState.extend({ container_id: containerId })).optional(),
    messages: z.array(messageState.extend({ container_id: containerId })).optional(),
  }),
  z.strictObject({ op: z.literal("answer") }),
  // 文を置いた後の状態。コンテナが無ければ null
  z.strictObject({ op: z.literal("message"), state: messageState.nullable() }),
  // 書いた画像の、コンテナの中の絶対パス。その会話が無いか、書けなければ null
  z.strictObject({ op: z.literal("image"), path: z.string().min(1).nullable() }),
  // 消したコンテナの ID の並び
  z.strictObject({ op: z.literal("sweep"), removed: z.array(containerId) }),
  // body は offset からのチャンクの base64（増えていないか、行の途中なら空）。missing は会話ログが無い（gone）か、置き場の外にある・リンクである（outside）
  z.strictObject({ op: z.literal("talk"), body: z.string(), missing: z.enum(["gone", "outside"]).optional() }),
]);
export type CollectResponse = z.infer<typeof collectResponse>;
