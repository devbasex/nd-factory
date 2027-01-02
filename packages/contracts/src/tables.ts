import type { AnyRowCodec } from "./row-codec.ts";
import { answerCodec, answeredDigestCodec, approvalCodec, approvalRefCodec, materialPartCodec, openApprovalCodec } from "./rows/decisions.ts";
import { assignmentCodec, githubFlowCodec, githubInstallationCodec, primaryRepositoryCodec, projectCodec, repositoryCodec } from "./rows/projects.ts";
import { accountGroupsCodec } from "./rows/account-groups.ts";
import { auditCodec } from "./rows/audit.ts";
import { costRecordCodec } from "./rows/usage.ts";
import { mfaChallengeCodec, mfaConfirmationCodec, mfaMethodCodec, mfaPhoneRequestCodec, mfaRecoveryCodec, mfaSummaryCodec } from "./rows/mfa.ts";
import { firstGuideCodec } from "./rows/first-guides.ts";
import { allowedDomainCodec, browserPresenceCodec, cognitoSubjectCodec, delegationCodec, delegationUsedCodec, githubCodeCodec, localBrowserCodec, loginCodec, loginDeleteCodec, loginLinkCodec, loginSubjectCodec, pluginCodec, sessionRevocationCodec, understandingCodec, userCodec } from "./rows/users.ts";
import { CONNECTOR_ROWS } from "./rows/connectors.ts";
import { destinationCodec, noticeCodec } from "./rows/notices.ts";
import { idempotencyCodec } from "./rows/idempotency.ts";
import { secretCodec, secretDeletedCodec, secretNameCodec, secretShareCodec, secretShareTargetCodec, secretValueCodec, secretViewsCodec } from "./rows/secrets.ts";
import { invitationCodec, seatCodec, teamCodec, usageMonthCodec } from "./rows/teams.ts";
import { authLoginCodec, authStatesCodec, chunkCodec, connectionCodec, consultationDiffCodec, devContainersCodec, githubRequestCodec, localInputCodec, localSessionFormsCodec, machineCountCodec, ndfChangeCodec, ndfPullCodec, ndfSchemaCodec, ndfUserReceiptCodec, ndfUserSettingsCodec, ndfValuesCodec, ndfViewCodec, purgeMarkCodec, ownIssuesCodec, queueViewCodec, readMarkCodec, registrationCodec, retiredKeyCodec, runsCodec, secretCheckCodec, secretScanCodec, secretTransferCodec, sessionBranchesCodec, sessionCommandsCodec, sessionContainerCodec, sessionEditorCodec, sessionHandoffCodec, sessionNumberCodec, sessionPositionCodec, sessionQueueCodec, statusCodec, storageRecordCodec, storageWatchCodec, tailCodec, talkChunkCodec, talkViewCodec, projectPurgeMarkCodec, teamPurgeMarkCodec, userPurgeMarkCodec } from "./rows/local.ts";
import { subPatrolPointerCodec } from "./rows/local/sub-patrols.ts";
import { cloudSetupCodec, cloudSetupLatestCodec } from "./rows/local/cloud-setups.ts";
import { acceptanceStartCodec, acceptanceTestCodec, acceptanceTestsCodec } from "./rows/local/acceptance-tests.ts";
import { browserConnectionCodec } from "./rows/local/browser-connections.ts";
import { firstGuideViewCodec } from "./rows/local/first-guide-views.ts";
import { localEnvCodec } from "./rows/local/local-envs.ts";
import { machineStatusLinkCodec } from "./rows/local/machine-status-links.ts";
import { machineStatusReadCodec } from "./rows/local/machine-status-reads.ts";
import { machineMarkCodec, sessionMarkCodec } from "./rows/local/change-marks.ts";
import { frontWatchCodec } from "./rows/local/front-watches.ts";
import { detachChangesCodec } from "./rows/local/machine-detaches.ts";
import { machineAuthCodec, machineBytesCodec, machineFormsCodec, machineProofCodec, machineProofsBeforeCodec, machinePulseCodec } from "./rows/local/machine-parts.ts";
import { missionTokenCodec } from "./rows/local/mission-tokens.ts";
import { receivingKeyCodec } from "./rows/local/receiving-keys.ts";
import { sessionCarryCodec } from "./rows/local/session-carries.ts";
import { sessionTerminalCodec } from "./rows/local/session-terminals.ts";
import { developmentConfirmationCodec } from "./development/confirmation.ts";
import { settingChangeCodec } from "./rows/local/setting-changes.ts";
import { settingPlanCodec } from "./rows/local/setting-proposals.ts";
import { settingsBackupCodec } from "./rows/local/settings-backups.ts";
import { issueRunCodec, laneCodec, laneSlotsCodec, sprintCodec, sprintRefCodec } from "./rows/sprints.ts";
import { progressEventCodec } from "./rows/events.ts";
import { TTL_ATTRIBUTE } from "./rows/common.ts";
import { archivedProjectsMarkCodec, developerModeCodec, globalFlagCodec, noticeFlagMarkCodec, saasOwnerCodec, saasOwnerMarkCodec, usageDayCodec, userFlagCodec } from "./rows/saas.ts";

// サービスの 14 の表の仕様（docs/nd-factory/detail/database.md の「サービスのテーブル」）。
// infra の ServiceTable がこの仕様から表と索引を作る。表の名前は <prefix>-<environment>-<suffix>

export const TABLE_PURPOSES = ["users", "teams", "projects", "sprints", "events", "decisions", "notices", "usage", "audit", "idempotency", "local", "secrets", "saas", "connectors"] as const;

export type TablePurpose = (typeof TABLE_PURPOSES)[number];

// 使わなくなり、2 回の反映で消すテーブル（docs/operations/retire-unused-tables.md）。どの関数にも権限と環境変数を渡さず、infra は消す設定で作る
const RETIRED_TABLE_PURPOSES: readonly TablePurpose[] = ["sprints", "events", "usage"];

export const isRetiredTable = (purpose: TablePurpose): boolean => RETIRED_TABLE_PURPOSES.includes(purpose);

// 関数が読み書きするテーブル
export const SERVED_TABLE_PURPOSES: readonly TablePurpose[] = TABLE_PURPOSES.filter((purpose) => !isRetiredTable(purpose));

// 行の書き方。上書き（作った後に書き換える行の種類はどれも version を持ち、読んだ version と incarnation で照らす）・
// 作った後に書き換えない（追記だけ・作ると消すだけ・期限で消える。version を持たず、書き直すのは表の移しだけ）。
// docs/nd-factory/detail/core.md の行の書き手の決定 2
export type RowWrites = "overwrite" | "append";

// 索引。鍵は元の行の列そのもので、索引のための写しの列を持たない。どの索引も結果整合で、候補を出すだけに使う（決定 14）
export type IndexSpec = {
  readonly name: string;
  readonly partitionKey: string;
  readonly sortKey: string;
  // 鍵のほかに写す列
  readonly projection: readonly string[];
};

// 行の種類。skPattern は並びの鍵で行の種類を決める正規表現（区切りの鍵だけの表は null）で、上から当てて最初に当たったものを使う
export type RowSpec = {
  readonly name: string;
  readonly skPattern: RegExp | null;
  readonly codec: AnyRowCodec;
  readonly writes: RowWrites;
  // 前の版の行を、書き手が次の書き込みで別の行と一緒に移す種類。1 行の置き換えでは分けた行を作れず値を失うので、表の移しは前の版の行に触れない
  readonly isMovedByWriter?: true;
};

export type TableSpec = {
  readonly purpose: TablePurpose;
  readonly suffix: string;
  readonly partitionKey: "pk";
  readonly sortKey: "sk" | null;
  readonly ttlAttribute: typeof TTL_ATTRIBUTE | null;
  readonly indexes: readonly IndexSpec[];
  readonly rows: readonly RowSpec[];
};

export class TableSpecError extends Error {
  override name = "TableSpecError";
}

function noDuplicates(what: string, values: readonly string[]): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) throw new TableSpecError(`${what}が重なる: ${value}`);
    seen.add(value);
  }
}

// 表の仕様を照らして目的ごとの表にする。名前の末尾・索引の名前・行の種類の名前の重なりと、並びの鍵の有無と行の種類の食い違いで投げる
export function defineTables(specs: readonly TableSpec[]): Readonly<Record<TablePurpose, TableSpec>> {
  noDuplicates("表の目的", specs.map((s) => s.purpose));
  noDuplicates("表の名前の末尾", specs.map((s) => s.suffix));
  noDuplicates("索引の名前", specs.flatMap((s) => s.indexes.map((i) => i.name)));
  noDuplicates("行の種類の名前", specs.flatMap((s) => s.rows.map((r) => r.name)));
  for (const spec of specs) {
    if (spec.rows.length === 0) throw new TableSpecError(`${spec.purpose} に行の種類が無い`);
    for (const row of spec.rows) {
      if ((spec.sortKey === null) !== (row.skPattern === null)) throw new TableSpecError(`${spec.purpose} の ${row.name} の skPattern が並びの鍵の有無と合わない`);
    }
    if (spec.sortKey === null && spec.rows.length !== 1) throw new TableSpecError(`${spec.purpose} は並びの鍵が無く、行の種類は 1 つだけ`);
  }
  const missing = TABLE_PURPOSES.filter((p) => !specs.some((s) => s.purpose === p));
  if (missing.length > 0) throw new TableSpecError(`表の仕様が無い: ${missing.join(", ")}`);
  return Object.fromEntries(specs.map((s) => [s.purpose, s])) as Record<TablePurpose, TableSpec>;
}

// 埋め終わったとみなして queryIndex で読む索引。どれも、埋めている間の守り（#3099）を入れる前からある。
// ここには足さない。新しい索引は queryNewIndex で読み、読めない間の読み方を呼び手が持つ（docs/nd-factory/detail/database.md の「索引を足す」）
export const SETTLED_INDEXES = ["account-labels", "user-seats", "team-projects", "transfers", "machine-lanes", "team-lanes", "waiting", "digest-pending", "purge-pending", "local-sessions"] as const;

export type SettledIndex = (typeof SETTLED_INDEXES)[number];

const ID = "[^#]+";

function table(purpose: TablePurpose, opts: { sortKey?: boolean; ttl?: boolean; indexes?: readonly IndexSpec[]; rows: readonly RowSpec[] }): TableSpec {
  return {
    purpose,
    suffix: `db-${purpose}`,
    partitionKey: "pk",
    sortKey: opts.sortKey === false ? null : "sk",
    ttlAttribute: opts.ttl === true ? TTL_ATTRIBUTE : null,
    indexes: opts.indexes ?? [],
    rows: opts.rows,
  };
}

export const TABLES = defineTables([
  table("users", {
    // ログインをつなぐ流れの行・セッションの取り消しの行・使った認可コードの印の行・多要素認証の問いと確認済みと登録し直しの行・Chrome でフロントを開いていることの行が TTL で消える
    ttl: true,
    // メールアドレスから利用者の候補を引く（saas_users.get。#1752）。account_label のある行（ログインの組と、ログインをつなぐ流れ）だけが載る
    indexes: [{ name: "account-labels", partitionKey: "account_label", sortKey: "user_id", projection: ["email_verified"] }],
    rows: [
      { name: "user", skPattern: /^USER$/, codec: userCodec, writes: "overwrite" },
      { name: "login_subject", skPattern: /^LOGIN$/, codec: loginSubjectCodec, writes: "overwrite" },
      // 解除の予約（#106）。TTL を持たず、解除の確定でだけ消える
      { name: "login_delete", skPattern: /^LOGIN_DELETE$/, codec: loginDeleteCodec, writes: "overwrite" },
      { name: "cognito_subject", skPattern: /^COGNITO$/, codec: cognitoSubjectCodec, writes: "overwrite" },
      { name: "session_revocation", skPattern: new RegExp(`^REVOKED#${ID}$`), codec: sessionRevocationCodec, writes: "append" },
      { name: "github_code", skPattern: /^GHCODE$/, codec: githubCodeCodec, writes: "append" },
      { name: "login_link", skPattern: new RegExp(`^LINK#${ID}$`), codec: loginLinkCodec, writes: "overwrite" },
      { name: "login", skPattern: new RegExp(`^LOGIN#${ID}#.+$`), codec: loginCodec, writes: "overwrite" },
      { name: "delegation", skPattern: new RegExp(`^DELEGATION#${ID}$`), codec: delegationCodec, writes: "overwrite" },
      // 委任の最後に使った時刻（委任の行と分ける。決定 10）
      { name: "delegation_used", skPattern: new RegExp(`^DELEGATION_USED#${ID}$`), codec: delegationUsedCodec, writes: "overwrite" },
      { name: "allowed_domain", skPattern: /^ALLOWED_DOMAIN#.+$/, codec: allowedDomainCodec, writes: "overwrite" },
      { name: "local_browser", skPattern: new RegExp(`^LOCAL_BROWSER#${ID}$`), codec: localBrowserCodec, writes: "overwrite" },
      { name: "browser_presence", skPattern: new RegExp(`^BROWSER_PRESENCE#${ID}$`), codec: browserPresenceCodec, writes: "overwrite" },
      { name: "plugin", skPattern: new RegExp(`^PLUGIN#${ID}$`), codec: pluginCodec, writes: "overwrite" },
      { name: "understanding", skPattern: /^UNDERSTANDING#[a-z_]+#.+$/, codec: understandingCodec, writes: "append" },
      { name: "mfa_summary", skPattern: /^MFA$/, codec: mfaSummaryCodec, writes: "overwrite" },
      { name: "mfa_method", skPattern: new RegExp(`^MFA#${ID}$`), codec: mfaMethodCodec, writes: "overwrite" },
      { name: "mfa_challenge", skPattern: new RegExp(`^MFA_CHALLENGE#${ID}$`), codec: mfaChallengeCodec, writes: "append" },
      { name: "mfa_confirmation", skPattern: new RegExp(`^CONFIRMED#${ID}$`), codec: mfaConfirmationCodec, writes: "overwrite" },
      { name: "mfa_recovery", skPattern: new RegExp(`^MFA_RECOVERY#${ID}$`), codec: mfaRecoveryCodec, writes: "append" },
      { name: "mfa_phone_request", skPattern: new RegExp(`^MFA_PHONE_REQUEST#${ID}$`), codec: mfaPhoneRequestCodec, writes: "overwrite" },
      { name: "secret_views", skPattern: /^SECRET_VIEWS$/, codec: secretViewsCodec, writes: "overwrite" },
      { name: "first_guide", skPattern: /^FIRST_GUIDE$/, codec: firstGuideCodec, writes: "overwrite" },
      { name: "account_groups", skPattern: /^ACCOUNT_GROUPS$/, codec: accountGroupsCodec, writes: "overwrite" },
    ],
  }),
  table("teams", {
    ttl: true,
    // 主体が属するチームの候補（ScopeReader.seatsOf）。db-teams で user_id の列を持つのは席の行だけ
    indexes: [{ name: "user-seats", partitionKey: "user_id", sortKey: "team_id", projection: ["role"] }],
    rows: [
      { name: "team", skPattern: /^TEAM$/, codec: teamCodec, writes: "overwrite" },
      { name: "seat", skPattern: new RegExp(`^SEAT#${ID}$`), codec: seatCodec, writes: "overwrite" },
      { name: "invitation", skPattern: new RegExp(`^INVITE#${ID}$`), codec: invitationCodec, writes: "overwrite" },
      { name: "usage_month", skPattern: /^USAGE#\d{4}-\d{2}$/, codec: usageMonthCodec, writes: "overwrite" },
    ],
  }),
  table("projects", {
    ttl: true,
    // チームに今割り当てたプロジェクトの候補（projectsOfTeams）。current_team_id のあるプロジェクトの行だけが載る
    // 割り当てを移す途中のプロジェクト（transfers）。移す先のチームの一覧は並びの鍵で絞り、定期の処理は区切りの全部を引く
    indexes: [
      { name: "team-projects", partitionKey: "current_team_id", sortKey: "project_id", projection: ["name", "current_assign_id"] },
      { name: "transfers", partitionKey: "transfer_pending", sortKey: "transfer_to_team_id", projection: ["project_id", "transfer_in_progress"] },
    ],
    rows: [
      { name: "project", skPattern: /^PROJECT$/, codec: projectCodec, writes: "overwrite" },
      { name: "repository", skPattern: new RegExp(`^REPO#${ID}$`), codec: repositoryCodec, writes: "overwrite" },
      { name: "assignment", skPattern: new RegExp(`^ASSIGN#${ID}#${ID}$`), codec: assignmentCodec, writes: "append" },
      { name: "github_flow", skPattern: new RegExp(`^GHFLOW#${ID}$`), codec: githubFlowCodec, writes: "overwrite" },
      { name: "github_installation", skPattern: new RegExp(`^GHINST#${ID}#\\d+$`), codec: githubInstallationCodec, writes: "overwrite" },
      { name: "primary_repository", skPattern: /^PRIMARY#[^#/]+\/[^#/]+$/, codec: primaryRepositoryCodec, writes: "overwrite" },
    ],
  }),
  // sprints と events は、廃止したスプリントの表（#632）。サービスは読み書きしない。
  // 定義は、消す設定を反映するまで残す。外すのは 2 回目の反映で、持ち主の承認を受けてから（docs/operations/retire-unused-tables.md）
  table("sprints", {
    indexes: [
      { name: "machine-lanes", partitionKey: "open_machine_id", sortKey: "queued_at", projection: ["project_id", "sprint_id", "lane_id"] },
      { name: "team-lanes", partitionKey: "open_team_id", sortKey: "queued_at", projection: ["project_id", "sprint_id", "lane_id", "waiting_issues"] },
    ],
    rows: [
      { name: "lane", skPattern: new RegExp(`^LANE#${ID}#${ID}$`), codec: laneCodec, writes: "overwrite" },
      { name: "lane_slots", skPattern: /^LANE_SLOTS$/, codec: laneSlotsCodec, writes: "overwrite" },
      { name: "issue_run", skPattern: /^RUN$/, codec: issueRunCodec, writes: "append" },
      { name: "sprint_ref", skPattern: /^REF$/, codec: sprintRefCodec, writes: "append" },
      { name: "sprint", skPattern: new RegExp(`^SPRINT#${ID}$`), codec: sprintCodec, writes: "overwrite" },
    ],
  }),
  table("events", {
    rows: [{ name: "progress_event", skPattern: /^SEQ#\d+$/, codec: progressEventCodec, writes: "append" }],
  }),
  table("decisions", {
    // 見えるプロジェクトの待っている依頼。古い順。waiting_since のある依頼だけが載る
    indexes: [{ name: "waiting", partitionKey: "project_id", sortKey: "waiting_since", projection: ["approval_id"] }],
    rows: [
      { name: "answer", skPattern: new RegExp(`^APPROVAL#${ID}#ANSWER#${ID}$`), codec: answerCodec, writes: "overwrite" },
      { name: "approval", skPattern: new RegExp(`^APPROVAL#${ID}$`), codec: approvalCodec, writes: "overwrite" },
      { name: "open_approval", skPattern: new RegExp(`^OPEN#${ID}#${ID}$`), codec: openApprovalCodec, writes: "overwrite" },
      { name: "approval_ref", skPattern: /^REF$/, codec: approvalRefCodec, writes: "append" },
      { name: "approval_material", skPattern: /^MATERIAL#\d{2}$/, codec: materialPartCodec, writes: "append" },
    ],
  }),
  table("notices", {
    ttl: true,
    // digest-pending は、まとめて受け取る通知先へ送るのを待つ通知の行だけが載るスパースインデックス（定期の関数が待つ通知を表を走査せずに引く）
    indexes: [{ name: "digest-pending", partitionKey: "digest_pending", sortKey: "sk", projection: ["user_id"] }],
    rows: [
      { name: "notice", skPattern: new RegExp(`^NOTICE#${ID}#${ID}$`), codec: noticeCodec, writes: "overwrite" },
      { name: "destination", skPattern: new RegExp(`^DEST#${ID}$`), codec: destinationCodec, writes: "overwrite" },
    ],
  }),
  table("usage", {
    rows: [{ name: "cost_record", skPattern: /^COST#.+$/, codec: costRecordCodec, writes: "overwrite" }],
  }),
  table("audit", {
    ttl: true,
    rows: [{ name: "audit", skPattern: /^\d{4}-\d{2}-\d{2}T.+$/, codec: auditCodec, writes: "append" }],
  }),
  table("idempotency", {
    sortKey: false,
    ttl: true,
    rows: [{ name: "idempotency", skPattern: null, codec: idempotencyCodec, writes: "overwrite" }],
  }),
  table("local", {
    // 手元のマシンと手元の会話（#399）。TTL で消える行（登録・接続・チャンク・末尾・状態・ndf run の進み具合・セッションのキュー・前に答えた問い・引継ぎ文書の写し・エディターを開いた印・手元の Chrome への接続・ミッションの証明・ndf設定の値と定義と見ている場所と変更・最終閲覧時刻・手元の会話・手元の入力・NDF の認証のログイン・ストレージの記録）と消えない行（マシン・数・短いセッション ID の採番・止めたキー・セッションのコンテナ・NDF の認証の状態・ndf設定のユーザーの設定と受け取り・設定の控えの状態・削除待ち・ストレージの見張り）が同居する。
    // purge-pending は削除待ちのフラグの行だけが載るスパースインデックス（マシンの削除待ちは PURGE、利用者の削除待ちは PURGE_USER、チームの削除待ちは PURGE_TEAM、アーカイブしたプロジェクトの削除待ちは PURGE_PROJECT、ストレージの見張りは STORAGE_WATCH、再開用のコピーは CARRY#<セッション> で見分ける）
    ttl: true,
    // local-sessions は手元の会話の行だけが載る索引。起動の時刻は、マシンの区切りでは会話の行だけが持つ（チャンクの行は載らない）
    indexes: [
      { name: "purge-pending", partitionKey: "purge_pending", sortKey: "sk", projection: ["machine_id", "user_id"] },
      { name: "local-sessions", partitionKey: "pk", sortKey: "started_at", projection: ["container_id"] },
      // 同じ会話の行を、コンテナごとに引く索引。動いているセッションの一覧が、終わった会話の数によらず読むために使う（#2940）
      { name: "container-sessions", partitionKey: "container_id", sortKey: "started_at", projection: ["machine_id"] },
      // 本体の会話の行だけが載る索引。動いているセッションの一覧が、本体の行を 1 本ずつ読まずに、並べる列をまとめて読むために使う（#2950）
      { name: "listed-sessions", partitionKey: "listed_container_id", sortKey: "started_at", projection: ["container_name", "name", "role", "last_chunk_at", "ndf_version", "open_questions", "state", "continues", "expire_at"] },
    ],
    rows: [
      { name: "machine", skPattern: new RegExp(`^MACHINE#${ID}$`), codec: machineFormsCodec, writes: "overwrite", isMovedByWriter: true },
      // マシンの行の版 2 から分けた行（#3522）。版 1 のマシンには、proof の行だけがある
      { name: "machine_auth", skPattern: new RegExp(`^MACHINE_AUTH#${ID}$`), codec: machineAuthCodec, writes: "overwrite" },
      { name: "machine_pulse", skPattern: new RegExp(`^MACHINE_PULSE#${ID}$`), codec: machinePulseCodec, writes: "overwrite" },
      { name: "machine_bytes", skPattern: new RegExp(`^MACHINE_BYTES#${ID}$`), codec: machineBytesCodec, writes: "overwrite" },
      { name: "machine_proof", skPattern: /^[0-9a-f]{64}$/, codec: machineProofCodec, writes: "overwrite" },
      { name: "machine_proofs_before", skPattern: /^BEFORE$/, codec: machineProofsBeforeCodec, writes: "overwrite" },
      { name: "machine_count", skPattern: /^MACHINE_COUNT$/, codec: machineCountCodec, writes: "overwrite" },
      { name: "session_number", skPattern: /^SESSION_NUMBER$/, codec: sessionNumberCodec, writes: "overwrite" },
      { name: "registration", skPattern: new RegExp(`^REGISTRATION#${ID}$`), codec: registrationCodec, writes: "overwrite" },
      { name: "retired_key", skPattern: /^RETIRED$/, codec: retiredKeyCodec, writes: "append" },
      { name: "connection", skPattern: new RegExp(`^CONNECTION#${ID}$`), codec: connectionCodec, writes: "overwrite" },
      { name: "read_mark", skPattern: /^LOCAL_READ$/, codec: readMarkCodec, writes: "overwrite" },
      { name: "user_purge_mark", skPattern: /^PURGE_USER$/, codec: userPurgeMarkCodec, writes: "append" },
      { name: "team_purge_mark", skPattern: /^PURGE_TEAM$/, codec: teamPurgeMarkCodec, writes: "append" },
      { name: "project_purge_mark", skPattern: /^PURGE_PROJECT$/, codec: projectPurgeMarkCodec, writes: "append" },
      { name: "purge_mark", skPattern: /^PURGE$/, codec: purgeMarkCodec, writes: "append" },
      { name: "storage_watch", skPattern: /^STORAGE_WATCH$/, codec: storageWatchCodec, writes: "append" },
      { name: "storage_record", skPattern: /^STORAGE_LOG#\d{4}-\d{2}-\d{2}T[0-9:.]+Z#(?:machine|owner|server)$/, codec: storageRecordCodec, writes: "append" },
      { name: "session_commands", skPattern: new RegExp(`^COMMANDS#${ID}#${ID}$`), codec: sessionCommandsCodec, writes: "overwrite" },
      { name: "status", skPattern: new RegExp(`^STATUS#${ID}#${ID}$`), codec: statusCodec, writes: "overwrite" },
      { name: "runs", skPattern: /^RUNS$/, codec: runsCodec, writes: "overwrite" },
      { name: "local_input", skPattern: new RegExp(`^INPUT#${ID}$`), codec: localInputCodec, writes: "overwrite" },
      { name: "session_container", skPattern: new RegExp(`^CONTAINER#${ID}$`), codec: sessionContainerCodec, writes: "overwrite" },
      { name: "session_branches", skPattern: new RegExp(`^BRANCHES#${ID}$`), codec: sessionBranchesCodec, writes: "overwrite" },
      // 前に答えた問い（同じ問いへ前の答えを送り直すための索引。行の形は rows/decisions.ts）
      { name: "answered_digest", skPattern: new RegExp(`^ANSWERED#${ID}#[0-9a-f]{64}$`), codec: answeredDigestCodec, writes: "overwrite" },
      { name: "machine_mark", skPattern: /^MARK$/, codec: machineMarkCodec, writes: "overwrite" },
      { name: "front_watch", skPattern: /^FRONTCHECK$/, codec: frontWatchCodec, writes: "overwrite" },
      { name: "session_mark", skPattern: new RegExp(`^MARK#${ID}$`), codec: sessionMarkCodec, writes: "overwrite" },
      { name: "session_queue", skPattern: new RegExp(`^QUEUE#${ID}$`), codec: sessionQueueCodec, writes: "overwrite" },
      { name: "session_editor", skPattern: new RegExp(`^EDITOR#${ID}$`), codec: sessionEditorCodec, writes: "overwrite" },
      { name: "machine_status_link", skPattern: new RegExp(`^MACHINE_STATUS#${ID}$`), codec: machineStatusLinkCodec, writes: "overwrite" },
      { name: "machine_status_read", skPattern: new RegExp(`^MACHINE_STATUS_READ#${ID}$`), codec: machineStatusReadCodec, writes: "overwrite" },
      { name: "local_env", skPattern: new RegExp(`^LOCAL_ENV#${ID}$`), codec: localEnvCodec, writes: "overwrite" },
      { name: "session_terminal", skPattern: new RegExp(`^TERMINAL#${ID}$`), codec: sessionTerminalCodec, writes: "overwrite" },
      { name: "browser_connection", skPattern: new RegExp(`^BROWSER#${ID}$`), codec: browserConnectionCodec, writes: "overwrite" },
      { name: "session_handoff", skPattern: new RegExp(`^HANDOFF#${ID}#${ID}$`), codec: sessionHandoffCodec, writes: "overwrite" },
      { name: "session_carry", skPattern: new RegExp(`^CARRY#${ID}$`), codec: sessionCarryCodec, writes: "overwrite" },
      { name: "detach_changes", skPattern: /^DETACH_CHANGES$/, codec: detachChangesCodec, writes: "overwrite" },
      { name: "receiving_key", skPattern: /^RECEIVING_KEY$/, codec: receivingKeyCodec, writes: "overwrite" },
      { name: "mission_token", skPattern: new RegExp(`^MISSION#${ID}$`), codec: missionTokenCodec, writes: "overwrite" },
      { name: "consultation_diff", skPattern: new RegExp(`^DIFF#${ID}$`), codec: consultationDiffCodec, writes: "overwrite" },
      { name: "ndf_values", skPattern: new RegExp(`^NDF_VALUES#${ID}$`), codec: ndfValuesCodec, writes: "overwrite" },
      { name: "ndf_schema", skPattern: new RegExp(`^NDF_SCHEMA#${ID}$`), codec: ndfSchemaCodec, writes: "overwrite" },
      { name: "ndf_view", skPattern: /^NDF_VIEW$/, codec: ndfViewCodec, writes: "overwrite" },
      { name: "own_issues", skPattern: new RegExp(`^OWN_ISSUES#${ID}(#AUTHORED)?$`), codec: ownIssuesCodec, writes: "overwrite" },
      { name: "acceptance_test", skPattern: new RegExp(`^ACCEPTANCE#${ID}#${ID}#${ID}$`), codec: acceptanceTestCodec, writes: "overwrite" },
      { name: "acceptance_tests", skPattern: new RegExp(`^ACCEPTANCES#${ID}#${ID}$`), codec: acceptanceTestsCodec, writes: "overwrite" },
      { name: "acceptance_start", skPattern: new RegExp(`^ACCEPTANCE_START#${ID}#${ID}$`), codec: acceptanceStartCodec, writes: "overwrite" },
      { name: "queue_view", skPattern: /^QUEUE_VIEW$/, codec: queueViewCodec, writes: "overwrite" },
      { name: "first_guide_view", skPattern: new RegExp(`^GUIDE_VIEW#${ID}$`), codec: firstGuideViewCodec, writes: "overwrite" },
      { name: "talk_view", skPattern: /^TALK_VIEW$/, codec: talkViewCodec, writes: "overwrite" },
      { name: "talk_chunk", skPattern: new RegExp(`^TALK#${ID}#${ID}#\\d{16}$`), codec: talkChunkCodec, writes: "append" },
      { name: "ndf_user_settings", skPattern: /^NDF_SETTINGS$/, codec: ndfUserSettingsCodec, writes: "overwrite" },
      { name: "settings_backup", skPattern: /^SETTINGS_BACKUP$/, codec: settingsBackupCodec, writes: "overwrite" },
      { name: "ndf_user_receipt", skPattern: /^NDF_USER$/, codec: ndfUserReceiptCodec, writes: "overwrite" },
      { name: "ndf_change", skPattern: new RegExp(`^NDF_CHANGE(?:_IN)?#${ID}$`), codec: ndfChangeCodec, writes: "overwrite" },
      { name: "ndf_pull", skPattern: new RegExp(`^NDF_PULL#${ID}$`), codec: ndfPullCodec, writes: "overwrite" },
      { name: "sub_patrol_pointer", skPattern: /^SUB_PATROL#[a-z0-9-]+\/[a-z0-9._-]+$/, codec: subPatrolPointerCodec, writes: "overwrite" },
      { name: "auth_login", skPattern: new RegExp(`^AUTH#${ID}$`), codec: authLoginCodec, writes: "overwrite" },
      { name: "cloud_setup", skPattern: new RegExp(`^CLOUD_SETUP#${ID}$`), codec: cloudSetupCodec, writes: "overwrite" },
      { name: "cloud_setup_latest", skPattern: /^CLOUD_SETUP_LATEST#(?:aws|gcp)$/, codec: cloudSetupLatestCodec, writes: "overwrite" },
      { name: "auth_states", skPattern: /^AUTHS$/, codec: authStatesCodec, writes: "overwrite" },
      { name: "github_request", skPattern: new RegExp(`^GITHUB#${ID}#${ID}$`), codec: githubRequestCodec, writes: "overwrite" },
      { name: "secret_scan", skPattern: new RegExp(`^SECRET_SCAN#${ID}$`), codec: secretScanCodec, writes: "overwrite" },
      { name: "secret_transfer", skPattern: new RegExp(`^SECRET_TRANSFER#${ID}$`), codec: secretTransferCodec, writes: "overwrite" },
      { name: "secret_check", skPattern: new RegExp(`^SECRET_CHECK#${ID}$`), codec: secretCheckCodec, writes: "overwrite" },
      { name: "setting_plan", skPattern: new RegExp(`^SETTING_PLAN#${ID}$`), codec: settingPlanCodec, writes: "overwrite" },
      { name: "setting_change", skPattern: new RegExp(`^SETTING_CHANGE#${ID}$`), codec: settingChangeCodec, writes: "append" },
      { name: "development_confirmation", skPattern: new RegExp(`^DEVELOPMENT_CONFIRMATION#[0-9a-f]{64}#${ID}$`), codec: developmentConfirmationCodec, writes: "append" },
      { name: "dev_containers", skPattern: /^DEV_CONTAINERS$/, codec: devContainersCodec, writes: "overwrite" },
      { name: "tail", skPattern: new RegExp(`^TAIL#${ID}#${ID}#${ID}$`), codec: tailCodec, writes: "overwrite" },
      { name: "chunk", skPattern: new RegExp(`^SESSION#${ID}#${ID}(?:#SUB#${ID})?#CHUNK#\\d{16}$`), codec: chunkCodec, writes: "append" },
      { name: "local_session", skPattern: new RegExp(`^SESSION#${ID}#${ID}(?:#SUB#${ID})?$`), codec: localSessionFormsCodec, writes: "overwrite", isMovedByWriter: true },
      // 会話の行の版 2 から分けた、送り済みの位置の行（#3522）。版 1 の会話には無い
      { name: "session_position", skPattern: new RegExp(`^FILES#${ID}#${ID}(?:#SUB#${ID})?$`), codec: sessionPositionCodec, writes: "overwrite" },
    ],
  }),
  table("secrets", {
    // 消した記録の行だけが TTL で消える
    ttl: true,
    rows: [
      { name: "secret", skPattern: new RegExp(`^SECRET#${ID}$`), codec: secretCodec, writes: "overwrite" },
      { name: "secret_value", skPattern: new RegExp(`^VALUE#${ID}$`), codec: secretValueCodec, writes: "overwrite" },
      { name: "secret_name", skPattern: new RegExp(`^NAME#${ID}(?:#${ID})?$`), codec: secretNameCodec, writes: "append" },
      { name: "secret_deleted", skPattern: new RegExp(`^DELETED#${ID}$`), codec: secretDeletedCodec, writes: "append" },
      { name: "secret_share", skPattern: new RegExp(`^SHARED#${ID}$`), codec: secretShareCodec, writes: "append" },
      { name: "secret_share_target", skPattern: new RegExp(`^SHARED_TO#${ID}#${ID}$`), codec: secretShareTargetCodec, writes: "append" },
    ],
  }),
  // その環境を運営するための値（フィーチャートグル。#1750。SaaS オーナー。#1751。開発者モード。#2209）。検証環境と本番環境はスタックが別なので、値は混ざらない
  table("saas", {
    ttl: true,
    rows: [
      { name: "global_flag", skPattern: /^GLOBAL#[^#]+$/, codec: globalFlagCodec, writes: "overwrite" },
      { name: "user_flag", skPattern: new RegExp(`^USER#${ID}#[^#]+$`), codec: userFlagCodec, writes: "overwrite" },
      { name: "notice_flag_mark", skPattern: /^MARK#notice$/, codec: noticeFlagMarkCodec, writes: "append" },
      { name: "archived_projects_mark", skPattern: /^MARK#archived_projects$/, codec: archivedProjectsMarkCodec, writes: "append" },
      { name: "saas_owner_mark", skPattern: /^MARK$/, codec: saasOwnerMarkCodec, writes: "overwrite" },
      { name: "saas_owner", skPattern: new RegExp(`^OWNER#${ID}$`), codec: saasOwnerCodec, writes: "append" },
      { name: "developer_mode", skPattern: new RegExp(`^DEVELOPER#${ID}$`), codec: developerModeCodec, writes: "append" },
      { name: "usage_day", skPattern: /^DAY#\d{4}-\d{2}-\d{2}$/, codec: usageDayCodec, writes: "append" },
    ],
  }),
  // コネクタ。書き込みの確認と証明の行が TTL で消える
  table("connectors", { ttl: true, rows: CONNECTOR_ROWS }),
]);

// 行の種類の名前から RowCodec を引く
export const ROW_CODECS: Readonly<Record<string, AnyRowCodec>> = Object.fromEntries(Object.values(TABLES).flatMap((t) => t.rows.map((r) => [r.name, r.codec])));