import type { OperationDef } from "@nd-factory/contracts/operation";
import type { BrowserConnectionInstruction, BrowserConnectionsCreateRequest, BrowserConnectionStatus, SessionEditorInstruction, SessionReport } from "@nd-factory/contracts/machine-endpoint";
import type { LocalInputRow, MachineRow } from "@nd-factory/contracts/rows/local";
import type { Target } from "@nd-factory/core/authorize";
import type { Handler } from "@nd-factory/core/dispatch";
import type { Logger } from "@nd-factory/core/log";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { messagesCreate } from "./accept.ts";
import { acceptanceDeliveredWrites } from "./acceptance-starts.ts";
import { acceptanceTestHandlers, acceptanceTestsCreate, acceptanceTestsWanted } from "./acceptance-tests.ts";
import type { CloudSigner } from "../cloud-oidc/tokens.ts";
import { type IssuedCloudTokens, issueCloudTokens } from "./cloud-tokens.ts";
import { contextExtensionAnswers, contextExtensionHandlers, contextExtensionsHeartbeat } from "./context-extensions.ts";
import { containersHeartbeat, firstMessagesHeartbeat, queueOrderResults, queueOrdersWanted, queuesHeartbeat, restedResumes, sessionContainersHandlers, sessionDocumentPlaces, sessionInstructions, sessionNumberLists, sessionProjects, type SecretsGivenNotice, sessionReportsCreate, sessionSecretsWanted, sessionsResume } from "./containers.ts";
import type { PrivateRepositoryCheck } from "../secrets/delivery.ts";
import type { SecretDecryptor } from "../secrets/encrypt.ts";
import { buildDevContainersWrite, devContainerDocumentPlaces, devContainersListHandler, devContainersUpdateHandler } from "./dev-containers.ts";
import { hasInputs, inputResultsCreate, inputsList, localInputsCreateHandler, localInputsInterruptHandler, localInputsListHandler, localInputsWithdrawHandler } from "./inputs.ts";
import { type ImageStore, localInputImagesCreateHandler, removeImages } from "./input-images.ts";
import { machineConcurrencyUpdateHandler } from "./machine-concurrency.ts";
import { machineSessionCarryUpdateHandler } from "./machine-session-carry.ts";
import { machineTeamsUpdateHandler } from "./machine-teams.ts";
import { authLoginsList, authReportsCreate, hasAuthLogins, ndfAuthHandlers } from "./ndf-auths.ts";
import { hasNdfSettingChanges, ndfFlagsForMachine, ndfSettingChangeHandlers, ndfSettingResultsCreate, ndfSettingsForMachine } from "./ndf-setting-changes.ts";
import { ndfSettingReportsCreate, ndfSettingsListHandler, ndfSettingsViewed } from "./ndf-settings.ts";
import { subPatrolsGetHandler, subPatrolsUpdateHandler } from "./sub-patrols.ts";
import { ownIssuesAsks, ownIssuesHandlers, ownIssuesResults, queueAddResults } from "./own-issues.ts";
import { queueRunViewed } from "./queue-views.ts";
import { runTalkChunkCreate, runTalkMessagesListHandler, runTalkViewed } from "./run-talks.ts";
import { sessionMessageCreate, type SessionMessageOutcome, sessionMessagesDismissHandler, sessionMessagesListHandler } from "./session-messages.ts";
import { githubRequestHandlers, githubRequestsUpdate, hasGithubRequests } from "./github-requests.ts";
import { hasSecretScans, type PlanWriting, secretScanHandlers, secretScansList, secretScansUpdate, secretTransferPlansCreate } from "./secret-scans.ts";
import { hasSecretChecks, secretCheckHandlers, secretChecksList, secretCheckUpdate } from "./secret-checks.ts";
import { hasSecretTransfers, secretTransferHandlers, secretTransfersDeliver, secretTransfersList, type TransferDelivered } from "./secret-transfers.ts";
import { settingsBackupGet, type SettingsBackupGiven, settingsBackupUpdate, settingsBackupWanted } from "./settings-backups.ts";
import { type PlanAudit, settingPlanHandlers, settingPlansCreate } from "./setting-plans.ts";
import { settingPlanImportHandler } from "./setting-plans-import.ts";
import type { Operate } from "../operate.ts";
import type { SecretEntryCheck, TransferCheck, TransferRegister } from "../secrets/index.ts";
import type { Clock } from "@nd-factory/core/clock";
import type { SecretTransferDeliverRequest, SecretTransferPlanOutcome, SecretTransferPlanRequest, SessionMessageRequest, SettingPlanOutcome, SettingPlanRequest } from "@nd-factory/contracts/machine-endpoint";
import { localEnvHandlers } from "./local-envs.ts";
import { localMessagesListHandler, localSessionsListHandler } from "./reads.ts";
import { type DeliveredSecrets, deliverSecrets } from "./session-secrets.ts";
import { handoffsConsistent, sessionHandoffGet, sessionHandoffsCreate, sessionHandoffsListHandler } from "./session-handoffs.ts";
import { issueConnectorProof } from "./connector-proofs.ts";
import { issueMissionToken } from "./mission-tokens.ts";
import { buildSessionWrites, buildStatusWrites, requestIntervalOf } from "./rows.ts";
import { retentionOf } from "./consultations.ts";
import { claimSession } from "./session-moves.ts";
import { settleTerminals, terminalInstructions } from "./terminal-rows.ts";
import { sessionTerminalsHandlers } from "./terminals.ts";
import { type CarryAccess, completeCarry, createCarry, getCarry, settleCarry } from "./session-carries.ts";
import type { FeatureFlags } from "../saas/flags.ts";
import { consultationDiffsCreate, consultationDiffsListHandler } from "./consultation-diffs.ts";
import type { GithubApp } from "../projects/github-app.ts";
import { type ConnectionApi, wakeMachines } from "./wake.ts";
import { browserConnectionHandlers, type BrowserConnectionRequested, browserConnectionsCreate, browserConnectionStatus, browserInstructions, settleBrowserConnections } from "./browser-connections.ts";
import { type EditorAccess, editorInstructions, type EditorMachine, hasPendingEditors, sessionEditorsHandlers } from "./editors.ts";

// 手元の会話のモジュール（#399・#400・#402・#617・#625・#626）。この入口は、会話の読み出しと、手元の入力とセッションのコンテナの操作のハンドラーの表と、
// エンドポイント machine が照合の後に呼ぶ部品（チャンクの受け取り・ハートビートの行の書き込み・手元の入力の受け渡し）を組む

export type LocalDeps = {
  // フィーチャートグルの評価。無ければ、どのトグルも Off とみなす
  readonly flags?: Pick<FeatureFlags, "isOn">;
  // 読み出しのログ（件数と大きさだけを出す。本文は出さない）。無ければ出さない
  readonly log?: Logger;
  // WebSocket の接続への通知（wake）の送り手。無ければ起こさない
  readonly connections?: ConnectionApi;
  // リポジトリが非公開か。無ければ公開とみなす
  readonly isPrivateRepository?: PrivateRepositoryCheck;
  // シークレットの値を復号する。無ければ渡さない
  readonly decrypt?: SecretDecryptor;
  // PC から転送で確定した値を、確定した本人として登録する（secrets の createTransferRegister）。無ければ、値を受けたときに投げる
  readonly registerTransferred?: TransferRegister;
  // 確定を待たない転送の候補を、値を読む前に登録と同じ判定に通す（secrets の createTransferCheck）。無ければ、その転送を受けるときに投げる
  readonly checkTransfer?: TransferCheck;
  // シークレットの入力のカードの案を、登録と同じ判定に通す（secrets の createSecretEntryCheck）。無ければ、その案を受けるときに投げる
  readonly checkSecretEntry?: SecretEntryCheck;
  // 設定の案から、フロントがふだん呼ぶ操作を呼ぶ（operate.ts）。無ければ、案を受けるか確定するときに投げる
  readonly operate?: Operate;
  // クラウドの 1 時間の証明の発行者と署名。設定のファイルに cloud_federation を書かない設置では無く、証明を出さない
  readonly cloudSigner?: CloudSigner;
  // 設定の控えを渡す前に、仕事のリポジトリが今も private かを確かめる GitHub App（I38）。名前を変えたリポジトリは、導入の一覧で今の名前を引く。無ければ、控えを渡さない
  readonly github?: Pick<GithubApp, "contents" | "installation"> | null;
  // 会話の文に添える画像の一時置き場。無ければ、画像を受けない
  readonly images?: ImageStore;
  // 再開用のコピーの置き場。無ければ、送り先も受け取り先も渡さない
  readonly carries?: CarryAccess;
  // セッションのエディターの中継（チケットの表と接続の管理）。無ければ、エディターを開けない
  readonly editors?: EditorAccess;
  // フロントのオリジン。手元の Chrome の署名を確かめる文に入る。無ければ、手元の Chrome へつなげない
  readonly webOrigin?: string | null;
};

// この入口が渡す依存を除いた、部品の形
type WithoutDeps<F extends (deps: LocalDeps, ...rest: never[]) => unknown> = F extends (deps: LocalDeps, ...rest: infer Rest) => infer Answer ? (...rest: Rest) => Answer : never;

// 手元のマシンのモジュール（エンドポイント machine）が、照合の後に呼ぶ手元の会話の部品。書き込みは返すだけで、自分では書かない
export type LocalMachineRoutes = {
  // チャンクの受け取り。受けるチャンクの書き込みとマシンの行に重ねる列を返す
  readonly messagesCreate: typeof messagesCreate;
  // 会話を残す長さ。下の 2 つに渡す
  readonly retentionOf: typeof retentionOf;
  readonly buildSessionWrites: typeof buildSessionWrites;
  readonly buildStatusWrites: typeof buildStatusWrites;
  readonly buildDevContainersWrite: typeof buildDevContainersWrite;
  readonly hasInputs: typeof hasInputs;
  // images は、呼んだ nd ランタイムが画像を受け取れるか
  readonly inputsList: (db: Db, machineId: Id<"mch">, body: unknown, nowMs: number, images: boolean, cancels: boolean) => ReturnType<typeof inputsList>;
  readonly inputResultsCreate: typeof inputResultsCreate;
  // 終わった入力の画像を一時置き場から消す。結果の書き込みが確定した後に呼ぶ
  readonly removeInputImages: (ended: readonly LocalInputRow[]) => Promise<void>;
  // セッションのコンテナとキュー（containers.ts）。この 5 つは、要求の照合と記録が確定した後に呼び、行ごとに自分で書く
  readonly containersHeartbeat: typeof containersHeartbeat;
  // 満杯で Docker が止まる前に動いていたセッションの再開（#1762）。containersHeartbeat の後に呼び、行ごとに自分で書く
  readonly sessionsResume: (ctx: Parameters<typeof sessionsResume>[1], ident: Parameters<typeof sessionsResume>[2], sessionIds: readonly string[]) => ReturnType<typeof sessionsResume>;
  // 休ませた PC を戻したときの、止めたセッションの再開（pc-stop.md の「戻す」）
  readonly restedResumes: typeof restedResumes;
  readonly queuesHeartbeat: typeof queuesHeartbeat;
  // 始めるときに添えた最初の文を、始めた会話へ送る。containersHeartbeat の後に呼び、行ごとに自分で書く
  readonly firstMessagesHeartbeat: typeof firstMessagesHeartbeat;
  // 順番待ちの並び順の指示（#1580）。渡すのは読むだけ。結果の受け取りは、要求の照合と記録が確定した後に呼び、行ごとに自分で書く
  readonly queueOrdersWanted: typeof queueOrdersWanted;
  readonly queueOrderResults: typeof queueOrderResults;
  // 計画に無い自分の Issue / チケット（own-issues.ts。#2275）。渡すのは読むだけ。結果の受け取りは、要求の照合と記録が確定した後に呼び、行ごとに自分で書く
  readonly ownIssuesAsks: typeof ownIssuesAsks;
  readonly ownIssuesResults: typeof ownIssuesResults;
  readonly queueAddResults: typeof queueAddResults;
  // 受け入れテストの一覧（acceptance-tests.ts。#2520）。送ってほしい一覧を選び、知らせに無くなったリポジトリの一覧は自分で消す。受け取りは書き込みを返す
  readonly acceptanceTestsWanted: WithoutDeps<typeof acceptanceTestsWanted>;
  readonly acceptanceTestsCreate: WithoutDeps<typeof acceptanceTestsCreate>;
  readonly acceptanceDeliveredWrites: typeof acceptanceDeliveredWrites;
  // 会話の量の上限の延長（context-extensions.ts）。待ちと結果の受け取りは、要求の照合と記録が確定した後に呼び、行ごとに自分で書く。答えは読むだけ
  readonly contextExtensionsHeartbeat: typeof contextExtensionsHeartbeat;
  readonly contextExtensionAnswers: typeof contextExtensionAnswers;
  // 読むだけ
  readonly sessionDocumentPlaces: typeof sessionDocumentPlaces;
  readonly sessionNumberLists: typeof sessionNumberLists;
  readonly sessionProjects: typeof sessionProjects;
  readonly sessionSecretsWanted: typeof sessionSecretsWanted;
  readonly devContainerDocumentPlaces: typeof devContainerDocumentPlaces;
  readonly sessionInstructions: typeof sessionInstructions;
  // notice があれば、後から渡したシークレットを置けた知らせで、会話へ知らせる。log には、再起動が再開まで進まずに終わった理由を残す
  readonly sessionReportsCreate: (db: Db, machineId: Id<"mch">, reports: readonly SessionReport[], nowMs: number, notice?: SecretsGivenNotice, log?: Logger) => Promise<("recorded" | "closed")[]>;
  // セッションに渡すシークレット（session-secrets.ts）。渡した記録の書き込みを返すだけで、自分では書かない
  readonly deliverSecrets: (db: Db, machine: MachineRow, request: Parameters<typeof deliverSecrets>[2], nowMs: number) => Promise<DeliveredSecrets>;
  // セッションに渡すクラウドの証明（cloud-tokens.ts）。書き込みは無い
  readonly issueCloudTokens: (db: Db, machine: MachineRow, request: Parameters<typeof issueCloudTokens>[2], nowMs: number) => Promise<IssuedCloudTokens>;
  // ミッションの証明の発行（mission-tokens.ts）。書き込みを返し、要求の照合と 1 回のトランザクションで書く
  readonly issueMissionToken: typeof issueMissionToken;
  // コネクタの証明の発行（connector-proofs.ts）。書き方はミッションの証明と同じ
  readonly issueConnectorProof: typeof issueConnectorProof;
  // 引継ぎ文書の写し（session-handoffs.ts）。受け取りは、要求の照合と記録が確定した後に呼び、行ごとに自分で書く。渡すのは読むだけ
  readonly handoffsConsistent: typeof handoffsConsistent;
  readonly sessionHandoffsCreate: typeof sessionHandoffsCreate;
  readonly sessionHandoffGet: typeof sessionHandoffGet;
  // 起こす直前の確かめ（session-moves.ts）。書き込みを返し、要求の照合と 1 回のトランザクションで書く
  readonly claimSession: typeof claimSession;
  // 再開用のコピーの受け渡し（session-carries.ts）。書き込みを返し、要求の照合と 1 回のトランザクションで書く
  readonly createCarry: WithoutDeps<typeof createCarry>;
  readonly completeCarry: WithoutDeps<typeof completeCarry>;
  readonly getCarry: WithoutDeps<typeof getCarry>;
  readonly settleCarry: WithoutDeps<typeof settleCarry>;
  // 相談の push していない差分（consultation-diffs.ts）。要求の照合と記録が確定した後に呼び、自分で書く
  readonly consultationDiffsCreate: typeof consultationDiffsCreate;
  // NDF の認証のログイン（ndf-auths.ts）。知らせは、要求の照合と記録が確定した後に呼び、行ごとに自分で書く
  readonly hasAuthLogins: typeof hasAuthLogins;
  readonly authLoginsList: typeof authLoginsList;
  readonly authReportsCreate: typeof authReportsCreate;
  // PC の認証情報の候補を探す依頼（secret-scans.ts）。候補の受け取りは、要求の照合と記録が確定した後に呼び、行ごとに自分で書く
  readonly hasSecretScans: typeof hasSecretScans;
  readonly secretScansList: typeof secretScansList;
  readonly secretScansUpdate: typeof secretScansUpdate;
  // 相談しながら送る転送と、その案（secret-scans.ts）。要求の照合と記録が確定した後に呼び、行と会話への文を自分で書く
  readonly secretTransferPlansCreate: (db: Db, machine: Pick<MachineRow, "machine_id" | "user_id">, request: SecretTransferPlanRequest, nowMs: number, writing: PlanWriting) => Promise<SecretTransferPlanOutcome>;
  // 設定の案（setting-plans.ts）。要求の照合と記録が確定した後に呼び、行を自分で書く
  readonly settingPlansCreate: (db: Db, clock: Clock, machine: Pick<MachineRow, "machine_id" | "user_id">, request: SettingPlanRequest, audit: PlanAudit, detailed: boolean) => Promise<SettingPlanOutcome>;
  // GitHub の仲立ちの依頼と答え（github-requests.ts）。要求の照合と記録が確定した後に呼び、行と会話への文を自分で書く
  readonly hasGithubRequests: typeof hasGithubRequests;
  readonly githubRequestsUpdate: typeof githubRequestsUpdate;
  // 設定の控え（settings-backups.ts）。要求の照合と記録が確定した後に呼び、状態の行を自分で書く
  readonly settingsBackupWanted: typeof settingsBackupWanted;
  readonly settingsBackupGet: (db: Db, machine: MachineRow, nowMs: number) => Promise<SettingsBackupGiven>;
  readonly settingsBackupUpdate: typeof settingsBackupUpdate;
  // 別のセッションへの文（session-messages.ts）。書き込みを返し、要求の照合と 1 回のトランザクションで書く
  readonly sessionMessageCreate: (db: Db, machine: MachineRow, request: SessionMessageRequest, clock: Clock) => Promise<SessionMessageOutcome>;
  readonly wakeForInput: (db: Db, ownerId: Id<"usr">, machineId: string) => Promise<unknown>;
  // PC の認証情報の転送の確定（secret-transfers.ts）。値の受け取りは、要求の照合と記録が確定した後に呼び、行を自分で書く
  readonly hasSecretTransfers: typeof hasSecretTransfers;
  readonly secretTransfersList: typeof secretTransfersList;
  readonly secretTransfersDeliver: (db: Db, clock: Clock, machine: Pick<MachineRow, "machine_id" | "user_id">, request: SecretTransferDeliverRequest) => Promise<TransferDelivered>;
  // シークレットの接続の確認（secret-checks.ts）。書き込みを返し、要求の照合と 1 回のトランザクションで書く
  readonly hasSecretChecks: (db: Db, machine: MachineRow, nowMs: number) => Promise<boolean>;
  readonly secretChecksList: (db: Db, machine: MachineRow, clock: Clock) => ReturnType<typeof secretChecksList>;
  readonly secretCheckUpdate: typeof secretCheckUpdate;
  // ndf設定（ndf-settings.ts）。読み取りは、要求の照合と記録が確定した後に呼び、行ごとに自分で書く
  readonly ndfSettingsViewed: typeof ndfSettingsViewed;
  // 進捗のページで詳細を開いている実行（queue-views.ts）。読むだけ
  readonly queueRunViewed: typeof queueRunViewed;
  // 進捗のパネルで開いている実行の会話（run-talks.ts）。開いた会話は読むだけで、会話ログのチャンクは、マシンの行の照合の書き込みと 1 回で書く
  readonly runTalkViewed: typeof runTalkViewed;
  readonly runTalkChunkCreate: typeof runTalkChunkCreate;
  readonly ndfSettingReportsCreate: typeof ndfSettingReportsCreate;
  // ndf設定の変更（ndf-setting-changes.ts）。下の 2 つは、要求の照合と記録が確定した後に呼び、行ごとに自分で書く
  readonly hasNdfSettingChanges: typeof hasNdfSettingChanges;
  readonly ndfSettingsForMachine: typeof ndfSettingsForMachine;
  // SaaS 管理ページで決めた NDF のフラグ。読むだけ
  readonly ndfFlagsForMachine: typeof ndfFlagsForMachine;
  readonly ndfSettingResultsCreate: typeof ndfSettingResultsCreate;
  // セッションのエディター（editors.ts）。nd ランタイム用のチケットを作って 1 回だけ渡す。行ごとに自分で書く
  readonly editorInstructions: (db: Db, machine: EditorMachine, nowMs: number) => Promise<SessionEditorInstruction[]>;
  readonly hasPendingEditors: typeof hasPendingEditors;
  // ターミナルパネルのターミナル（terminal-rows.ts）。指示を渡すことと、終わった行の片付け。行ごとに自分で書く
  readonly terminalInstructions: typeof terminalInstructions;
  readonly settleTerminals: typeof settleTerminals;
  // 手元の Chrome への接続（browser-connections.ts）。頼みは書き込みを返し、要求の照合と 1 回のトランザクションで書く。browserConnectionStatus は読むだけで、後の 2 つは行ごとに自分で書く
  readonly browserConnectionsCreate: (db: Db, machine: Pick<MachineRow, "machine_id" | "user_id">, request: BrowserConnectionsCreateRequest, clock: Clock) => Promise<BrowserConnectionRequested>;
  readonly browserConnectionStatus: (db: Db, machine: Pick<MachineRow, "machine_id" | "user_id">, sessionId: string, nowMs: number, readsFinished: boolean) => Promise<BrowserConnectionStatus | null>;
  readonly settleBrowserConnections: (db: Db, machineId: string, nowMs: number) => Promise<boolean>;
  readonly browserInstructions: (db: Db, machineId: string, nowMs: number) => Promise<BrowserConnectionInstruction[]>;
  // 応答の request_interval_seconds。フロントを見ている間は 2、そうでなければ 60
  readonly intervalFor: (db: Db, ownerId: Id<"usr">, nowMs: number) => Promise<2 | 60>;
};

// 値を受ける関数だけが登録の部品を持つ。持たない関数へ値が届いたら投げ、マシンは送り直す
const registerOf =
  (deps: LocalDeps): TransferRegister =>
  async (...args) => {
    if (deps.registerTransferred === undefined) throw new Error("PC から転送の値を登録する部品が無い");
    return deps.registerTransferred(...args);
  };

export function createLocalMachineRoutes(deps: LocalDeps): LocalMachineRoutes {
  return { messagesCreate, retentionOf, buildSessionWrites, buildStatusWrites, buildDevContainersWrite, hasInputs, inputsList: (db, machineId, body, nowMs, images, cancels) => inputsList(db, machineId, body, nowMs, images ? (deps.images ?? null) : null, cancels), inputResultsCreate, removeInputImages: (ended) => removeImages(deps.images, ended), containersHeartbeat: (db, ident, sessions, nowMs) => containersHeartbeat(db, ident, sessions, nowMs, deps.editors, deps.carries), sessionsResume: (ctx, ident, sessionIds) => sessionsResume(deps, ctx, ident, sessionIds), restedResumes: (db, machine, mark, nowMs) => restedResumes(db, machine, mark, nowMs, deps.carries), queuesHeartbeat, firstMessagesHeartbeat, queueOrdersWanted, queueOrderResults, ownIssuesAsks, ownIssuesResults, queueAddResults, acceptanceDeliveredWrites, acceptanceTestsWanted: (...args) => acceptanceTestsWanted(deps, ...args), acceptanceTestsCreate: (...args) => acceptanceTestsCreate(deps, ...args), contextExtensionsHeartbeat, contextExtensionAnswers, sessionDocumentPlaces, sessionNumberLists, sessionProjects, devContainerDocumentPlaces, sessionInstructions, sessionSecretsWanted, sessionReportsCreate: (db, machineId, reports, nowMs, notice, log) => sessionReportsCreate(db, machineId, reports, nowMs, deps.editors, notice, log), deliverSecrets: (db, machine, request, nowMs) => deliverSecrets(db, machine, request, nowMs, deps.decrypt), issueCloudTokens: (db, machine, request, nowMs) => issueCloudTokens(db, machine, request, nowMs, deps.cloudSigner), issueMissionToken, issueConnectorProof, handoffsConsistent, sessionHandoffsCreate, claimSession, createCarry: (...args) => createCarry(deps, ...args), completeCarry: (...args) => completeCarry(deps, ...args), getCarry: (...args) => getCarry(deps, ...args), settleCarry: (...args) => settleCarry(deps, ...args), sessionHandoffGet, consultationDiffsCreate, hasAuthLogins, authLoginsList, authReportsCreate, hasSecretScans, secretScansList, secretScansUpdate, secretTransferPlansCreate: (...args) => secretTransferPlansCreate(deps, ...args), hasGithubRequests, githubRequestsUpdate, settingsBackupWanted, settingsBackupGet: (db, machine, nowMs) => settingsBackupGet(deps.github, db, machine, nowMs), settingsBackupUpdate, settingPlansCreate: (...args) => settingPlansCreate(deps, ...args), sessionMessageCreate, wakeForInput: (db, ownerId, machineId) => wakeMachines(deps, db, ownerId, { type: "input", machineId }), hasSecretChecks: (...args) => hasSecretChecks(deps, ...args), secretChecksList: (...args) => secretChecksList(deps, ...args), secretCheckUpdate, hasSecretTransfers, secretTransfersList, secretTransfersDeliver: (db, clock, machine, request) => secretTransfersDeliver(db, clock, machine, request, registerOf(deps)), ndfSettingsViewed, queueRunViewed, runTalkViewed, runTalkChunkCreate, ndfSettingReportsCreate, hasNdfSettingChanges, ndfSettingsForMachine, ndfFlagsForMachine, ndfSettingResultsCreate, editorInstructions: (db, machine, nowMs) => editorInstructions(deps.editors, db, machine, nowMs, deps.log), hasPendingEditors, terminalInstructions, settleTerminals, browserConnectionsCreate: (...args) => browserConnectionsCreate(deps, ...args), browserConnectionStatus: (...args) => browserConnectionStatus(deps, ...args), settleBrowserConnections: (...args) => settleBrowserConnections(deps.editors, ...args), browserInstructions: (db, machineId, nowMs) => browserInstructions(deps.editors, db, machineId, nowMs, deps.log), intervalFor: requestIntervalOf };
}

export function createLocalHandlers(deps: LocalDeps): Readonly<Record<string, Handler>> {
  return {
    "local_sessions.list": localSessionsListHandler(deps),
    "local_messages.list": localMessagesListHandler(deps),
    "local_inputs.list": localInputsListHandler(deps),
    "local_inputs.create": localInputsCreateHandler(deps),
    "local_input_images.create": localInputImagesCreateHandler(deps),
    "local_inputs.withdraw": localInputsWithdrawHandler(deps),
    "local_inputs.interrupt": localInputsInterruptHandler(deps),
    ...sessionContainersHandlers(deps),
    ...contextExtensionHandlers(deps),
    ...ownIssuesHandlers(deps),
    ...acceptanceTestHandlers(deps),
    ...localEnvHandlers(deps),
    ...sessionEditorsHandlers(deps),
    ...sessionTerminalsHandlers(deps),
    ...browserConnectionHandlers(deps),
    "session_handoffs.list": sessionHandoffsListHandler,
    "run_talk_messages.list": runTalkMessagesListHandler(deps.log),
    "consultation_diffs.list": consultationDiffsListHandler,
    ...ndfAuthHandlers(deps),
    "machine_teams.update": machineTeamsUpdateHandler(deps),
    "machine_concurrency.update": machineConcurrencyUpdateHandler,
    "machine_session_carry.update": machineSessionCarryUpdateHandler(deps),
    "dev_containers.list": devContainersListHandler(deps),
    "dev_containers.update": devContainersUpdateHandler,
    "ndf_settings.list": ndfSettingsListHandler(deps),
    ...ndfSettingChangeHandlers(deps),
    "sub_patrols.get": subPatrolsGetHandler(deps),
    "sub_patrols.update": subPatrolsUpdateHandler(deps),
    ...githubRequestHandlers(deps),
    "session_messages.list": sessionMessagesListHandler,
    "session_messages.dismiss": sessionMessagesDismissHandler,
    ...secretScanHandlers(deps),
    ...secretTransferHandlers(deps),
    ...secretCheckHandlers(deps),
    ...settingPlanHandlers(deps),
    "setting_plans.import": settingPlanImportHandler(deps),
  };
}

const LOCAL_OPERATIONS: ReadonlySet<string> = new Set(["github_requests.list", "github_requests.answer", "github_requests.dismiss", "session_messages.list", "session_messages.dismiss", "acceptance_tests.list", "acceptance_tests.start", "local_envs.list", "local_envs.open", "local_envs.start", "local_envs.stop", "local_envs.remove", "local_sessions.list", "local_messages.list", "local_inputs.list", "local_inputs.create", "local_input_images.create", "local_inputs.withdraw", "local_inputs.interrupt", "session_containers.list", "session_queues.list", "session_handoffs.list", "session_containers.create", "session_containers.stop", "session_containers.resume", "session_containers.restart", "session_secrets.give", "session_containers.delete", "session_runs.continue", "session_runs.dismiss", "session_queue_items.dismiss", "session_queue_order.update", "session_own_issues.get", "session_queue_issues.add", "session_context_extensions.answer", "run_talk_messages.list", "consultations.create", "consultations.push", "consultations.hand", "consultation_diffs.list", "session_editors.open", "session_editors.close", "session_editors.extend", "session_terminals.open", "session_terminals.close", "browser_connections.list", "browser_connections.get_session", "browser_connections.open", "browser_connections.choose", "browser_connections.extend", "browser_connections.close", "ndf_auths.get", "ndf_auths.delete", "ndf_auths.update", "ndf_auth_logins.create", "ndf_auth_logins.code", "ndf_auth_logins.cancel", "machine_teams.update", "machine_concurrency.update", "machine_session_carry.update", "dev_containers.list", "dev_containers.update", "ndf_settings.list", "ndf_setting_changes.get", "ndf_setting_changes.create", "ndf_setting_changes.withdraw", "secret_scans.list", "secret_scans.create", "secret_transfers.list", "secret_transfers.create", "secret_checks.list", "secret_checks.create", "setting_plans.list", "setting_plans.apply", "setting_plans.import"]);

// どの操作の対象も、今ある対象を指さない（none）。持ち主の照合は、チームの席でなく、ハンドラーが持ち主のパーティションを読んで行う。
// 手元の会話の操作でなければ null（認可の読み手が、対象の無い操作として断つ）
export function localTargetOf(op: OperationDef): Target | null {
  return LOCAL_OPERATIONS.has(op.name) ? { kind: "none" } : null;
}
