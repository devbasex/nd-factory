import { type AcceptanceTestsCreateRequest, acceptanceTestsCreateRequest, type DetachChangesUpdateRequest, detachChangesUpdateRequest, type ReceivingKeysListResponse, receivingKeysCreateRequest, sessionCarryPartRequest, type SessionCarryPartRequest, sessionCarryClaimRequest, sessionCarryGetRequest, sessionCarrySettleRequest, type ApprovalAnswer, type ApprovalAnswerResult, approvalAnswerResultsRequest, approvalRequest, type ApprovalRequest, chunkRequest, heartbeatRequest, inputResultsRequest, inputsRequest, type ChunkItem, type ChunkResponse, type HeartbeatRequest, type HeartbeatResponse, type InputResult, type MachineInput, type NdfSettingReportRequest, ndfSettingReportRequest, ndfSettingsRequest, type NdfSettingsResponse, ndfSettingResultsRequest, type NdfSettingResultsRequest, type SessionInstruction, type SessionReport, type WantedApproval, type RuntimeUpdateRequest, runtimeUpdateRequest, type RuntimeUpdateResponse, sessionReportsRequest, type SessionSecrets, sessionSecretsRequest, type CloudTokens, cloudTokensRequest, type MissionToken, missionTokensRequest, type ConnectorProof, connectorProofsRequest, secretScanResultsRequest, type SecretCheckOrder, type SecretScanResultsRequest, secretTransferDeliverRequest, type SecretTransferDeliverRequest, type SecretTransferDeliverResponse, type HeldTransferOrder, type SecretTransferOrder, type SettingPlanOutcome, type SettingsBackupHanded, settingsBackupUpdateRequest, type SettingsBackupUpdateRequest, type SettingPlanRequest, settingPlanRequest } from "@nd-factory/contracts/machine-endpoint";
import { isAcceptanceOrigin } from "@nd-factory/contracts/rows/local";
import { sealCode } from "@nd-factory/core/sealed-code";
import type { CarryPart } from "@nd-factory/contracts/session-carry";
import type { ResponseSigner } from "@nd-factory/core/response-signature";
import { reply as send, startServer, type FakeServer, type Recorded } from "../support.ts";

// 偽のエンドポイント machine。ハートビートとチャンクの要求を形の検査にかけて記録し、チャンクはオフセットで照合して応答する。
// DPoP の proof の照合は client.test.ts が受け持つので、ここでは見ない

/** 再開用のコピーの送り先。テストは、この URL への送信を `fetch` で受ける */
export const CARRY_URL = "https://carry-store.example/upload";
const CARRY_KEY = "carry-object-key";

type ChunkOutcomeWire = ChunkResponse["results"][number];

export type MachineServerOptions = {
  /** 応答の `request_interval_seconds`（既定 2） */
  interval?: 2 | 60;
  socketUrl?: string;
  /** ある要求を、この状態コードで拒む（要求の通し番号は 0 から） */
  respondWith?: (kind: "heartbeat" | "chunks", index: number) => { status: number; headers?: Record<string, string>; body?: unknown } | undefined;
  /** チャンクの結果を差し替える */
  outcome?: (chunk: ChunkItem, index: number, requestIndex: number) => ChunkOutcomeWire | undefined;
};

export type MachineServer = {
  http: FakeServer;
  origin: string;
  heartbeats: HeartbeatRequest[];
  /** チャンクの要求（受けた順） */
  chunkRequests: ReturnType<typeof chunkRequest.parse>[];
  /** 受けたすべての要求の経路（受けた順） */
  paths: string[];
  /** 会話ごとに、受けて保存したバイト列を、受けた順につないだもの（キーは `container/session/agent`） */
  streams: Map<string, Buffer>;
  /** 手元の会話（`container/session/agent`）と会話ログの ID の組ごとの次のオフセット（本物のサーバーと同じく、ラッパーの ID ごとに分ける） */
  offsets: Map<string, number>;
  /** フロントからの入力（本物のサーバーと同じく、確定したものは消える）と、受けた結果 */
  inputs: MachineInput[];
  inputResults: InputResult[];
  /** 承認への答え（渡せなかった結果を受けるまで返す）と、受けた結果 */
  answers: ApprovalAnswer[];
  answerResults: ApprovalAnswerResult[];
  /** セッションのコンテナの指示（終わりの知らせを受けるまで返す）と、受けた知らせ */
  sessionInstructions: SessionInstruction[];
  /** 始めるセッションに渡すシークレット（渡さないなら null）と、受け取りの要求の数 */
  sessionSecrets: SessionSecrets | null;
  secretRequests: number;
  /** 動いているセッションへ後から渡す組の版（ハートビートの応答） */
  secretsWanted: { session_id: string; generation: number; revision: number }[];
  /** セッションに渡すクラウドの証明（渡さないなら null）と、受けた受け取りの要求 */
  cloudTokens: CloudTokens | null;
  cloudTokenRequests: { session_id: string; generation: number }[];
  /** ミッションの証明の答え。null なら発行しない */
  missionToken: MissionToken | null;
  missionTokenRequests: { session_id: string; generation: number }[];
  /** コネクタの証明の発行で返す分。null なら発行しない */
  connectorProof: ConnectorProof | null;
  connectorProofRequests: { session_id: string; generation: number }[];
  /** 受けた、セッションのコンテナの指示を求める要求 */
  instructionRequests: unknown[];
  sessionReports: SessionReport[];
  /** セッションのコンテナの指示に添える、使用するチーム */
  enabledTeams: string[];
  /** 受けた承認資料 */
  approvals: ApprovalRequest[];
  /** 応答の `approvals_wanted`（資料を求める承認）。資料を受けると外れる */
  wantedApprovals: WantedApproval[];
  /** フロントで選んだ、開発コンテナの会話の表示（応答の `dev_containers_wanted`） */
  devContainersWanted: NonNullable<HeartbeatResponse["dev_containers_wanted"]>;
  /** フロントで見ている ndf設定の場所（応答の `ndf_settings_viewed`）と、受けた読み取り。定義の本体は、まだ受けていない要約値のときに求める */
  settingsViewed: string | null;
  /** フロントで詳細を開いている実行（応答の `queue_run_viewed`）。null なら載せない */
  queueRunViewed: HeartbeatResponse["queue_run_viewed"] | null;
  /** 頼まれた再開（要求の `resume_sessions`）を済んだと返すか（応答の `resumes_settled`） */
  settlesResumes: boolean;
  /** 共有文書の置き場（応答の `shared_document_places`） */
  documentPlaces: NonNullable<HeartbeatResponse["shared_document_places"]>;
  /** ハートビートの応答に載せる、持ち主に効くフィーチャートグル。空なら載せない */
  featureFlags: NonNullable<HeartbeatResponse["feature_flags"]>;
  /** 会話の量の上限の延長への答え（応答の `context_extension_answers`）。その答えの結果を受けると消す。空なら載せない */
  extensionAnswers: NonNullable<HeartbeatResponse["context_extension_answers"]>;
  /** 短いセッション ID の一覧（応答の `session_numbers`）。null なら載せない */
  sessionNumbers: NonNullable<HeartbeatResponse["session_numbers"]> | null;
  /** 読んでよいセッションの一覧（応答の `readable_sessions`）。null なら載せない */
  readableSessions: NonNullable<HeartbeatResponse["readable_sessions"]> | null;
  sessionProjects: NonNullable<HeartbeatResponse["session_projects"]> | null;
  /** チームのメンバーの一覧の版と中身。版の違うセッションか、確かめ直しを求められたときの全部に答える。null なら載せない（読めない） */
  sessionMembers: Pick<NonNullable<HeartbeatResponse["session_members"]>[number], "version" | "members"> | null;
  /** 使うプラグインの一覧（応答の `session_plugins`）。null なら載せない */
  sessionPlugins: NonNullable<HeartbeatResponse["session_plugins"]> | null;
  /** 開発コンテナに渡す置き場（応答の `dev_container_document_places`）。null なら載せない */
  devDocumentPlaces: NonNullable<HeartbeatResponse["dev_container_document_places"]> | null;
  /** ユーザーのスコープに書く NDF のフラグ（応答の `ndf_features`）。null なら載せない */
  ndfFeatures: NonNullable<HeartbeatResponse["ndf_features"]> | null;
  /** 持ち主に今効く進め方（応答の `guide_mode`）。null なら載せない */
  guideMode: NonNullable<HeartbeatResponse["guide_mode"]> | null;
  settingReports: NdfSettingReportRequest[];
  /** フロントで変えた ndf設定（結果を受けるまで渡す）と、受けた結果 */
  settingChanges: Pick<NdfSettingsResponse, "user" | "changes" | "repositories">;
  settingResults: NdfSettingResultsRequest[];
  /** nd ランタイムの更新。release が null でない間は入れる版を返し、wanted があればハートビートで知らせる。終わりの知らせを受けると wanted を消す */
  runtimeUpdate: Pick<RuntimeUpdateResponse, "release" | "wanted" | "auto_update" | "release_manifest">;
  /** 受けた受け入れテストの一覧の要求。本物のサーバーと同じく、見出しを受けていない要約値の一覧を応答の `acceptance_tests_wanted` で求める */
  acceptanceRequests: AcceptanceTestsCreateRequest[];
  /** 応答の `own_issues_wanted`。続きの無い結果を受けると外れる */
  ownIssuesWanted: NonNullable<HeartbeatResponse["own_issues_wanted"]>;
  /** 応答の `default_branches_wanted` */
  defaultBranchesWanted: NonNullable<HeartbeatResponse["default_branches_wanted"]>;
  /** 応答の `machine_status_wanted`。結果を受けると外れる */
  machineStatusWanted: string[];
  /** フロントで押した休ませる・戻す操作（応答の `stop_wanted`）。受けたと返す（`stop_taken`）と消える */
  stopWanted: NonNullable<HeartbeatResponse["stop_wanted"]> | null;
  /** つながっている PC の切り離しの指示（応答の `detach_wanted`）と、受けた進み */
  detachWanted: NonNullable<HeartbeatResponse["detach_wanted"]> | null;
  detachReports: DetachChangesUpdateRequest[];
  /** 受けた更新の段階と、要求に付いた版 */
  updateReports: (NonNullable<RuntimeUpdateRequest["report"]> & { from: string })[];
  /** まだ候補を返していない、PC の認証情報を探す依頼の ID */
  secretScans: string[];
  /** 渡していない接続の確認の依頼と、受けた要求の本文。依頼は 1 回だけ渡す */
  secretChecks: SecretCheckOrder[];
  secretCheckResults: unknown[];
  /** 受けた候補の要求 */
  secretScanResults: SecretScanResultsRequest[];
  /** 受けた設定の案と、返す結果 */
  settingPlans: SettingPlanRequest[];
  settingPlanResult: (request: SettingPlanRequest) => SettingPlanOutcome;
  /** 照らしの直しの頼み（1 回だけ返す）と、記録（受け取ったと返るまで返す） */
  frontFixes: NonNullable<HeartbeatResponse["front_fixes_wanted"]>;
  frontRecords: NonNullable<HeartbeatResponse["front_records"]>;
  /** 書かせる設定の控え（結果を受けるまで指示と中身を返す）と、受けた結果 */
  settingsBackup: SettingsBackupHanded | null;
  settingsBackupResults: SettingsBackupUpdateRequest[];
  /** 受けた、署名した受け取りキーの公開鍵 */
  receivingKeys: string[];
  /** ほかの所有PC の、署名した受け取りキーの公開鍵 */
  receivingPeers: ReceivingKeysListResponse["keys"];
  /** 受けた、再開用のコピーの分（送り先を求めたものと、置き終えたもの） */
  carries: { readonly step: "create" | "complete"; readonly part: SessionCarryPartRequest }[];
  /** 起こしてよいかの確かめ（受けた順）と、その答え */
  claims: { readonly session_id: string; readonly generation: number }[];
  claimResult: "granted" | "closed";
  /** 受け取り先を尋ねられた分（受けた順）と、その答え */
  carryAsked: CarryPart[];
  carryAnswer: (part: CarryPart) => object;
  /** 受け取り終えた知らせ（受けた順） */
  settles: { readonly session_id: string; readonly generation: number }[];
  /** まだ値を受けていない、転送の確定 */
  secretTransfers: SecretTransferOrder[];
  /** まだ値を受けていない、預けた値の確定と、値を受けたときの応答 */
  heldTransfers: HeldTransferOrder[];
  heldDelivered: Pick<SecretTransferDeliverResponse, "result" | "entries">;
  /** 受けた値の要求 */
  secretDeliveries: SecretTransferDeliverRequest[];
  /** 503 を返し続ける経路（`/v1/machine/` の後。途中で替えられる） */
  unavailable: Set<string>;
  /** 決めた応答を返し続ける経路（`/v1/machine/` の後。途中で替えられる） */
  fixed: Map<string, { status: number; body: unknown }>;
  /** 要求の本文の検査で落ちたものの数 */
  invalid: number;
  /** 応答に署名する関数。null なら署名しない（途中で替えられる） */
  signer: ResponseSigner | null;
  close(): Promise<void>;
};

export async function startMachineServer(opts: MachineServerOptions = {}): Promise<MachineServer> {
  const server: MachineServer = {
    http: undefined as unknown as FakeServer,
    origin: "",
    heartbeats: [],
    devContainersWanted: [],
    extensionAnswers: [],
    chunkRequests: [],
    paths: [],
    streams: new Map(),
    offsets: new Map(),
    inputs: [],
    inputResults: [],
    answers: [],
    answerResults: [],
    sessionInstructions: [],
    sessionSecrets: null,
    secretRequests: 0,
    secretsWanted: [],
    cloudTokens: null,
    cloudTokenRequests: [],
    missionToken: null,
    missionTokenRequests: [],
    connectorProof: null,
    connectorProofRequests: [],
    instructionRequests: [],
    sessionReports: [],
    enabledTeams: [],
    approvals: [],
    wantedApprovals: [],
    settingsViewed: null,
    queueRunViewed: null,
    settlesResumes: false,
    documentPlaces: [],
    featureFlags: [],
    sessionNumbers: null,
    readableSessions: null,
    sessionProjects: null,
    sessionMembers: null,
    sessionPlugins: null,
    devDocumentPlaces: null,
    ndfFeatures: null,
    guideMode: null,
    settingReports: [],
    secretScans: [],
    frontFixes: [],
    frontRecords: [],
    secretChecks: [],
    secretCheckResults: [],
    secretScanResults: [],
    settingPlans: [],
    settingPlanResult: () => ({ result: "refused", reason: "not_mission", index: null }),
    settingsBackup: null,
    settingsBackupResults: [],
    receivingKeys: [],
    receivingPeers: [],
    carries: [],
    claims: [],
    claimResult: "granted",
    carryAsked: [],
    carryAnswer: () => ({ result: "closed" }),
    settles: [],
    secretTransfers: [],
    heldTransfers: [],
    heldDelivered: { result: "recorded", entries: [{ status: "registered", reason: null, secret_id: null }] },
    secretDeliveries: [],
    settingChanges: { user: null, changes: [] },
    settingResults: [],
    runtimeUpdate: { release: null, wanted: null },
    acceptanceRequests: [],
    ownIssuesWanted: [],
    defaultBranchesWanted: [],
    machineStatusWanted: [],
    stopWanted: null,
    detachWanted: null,
    detachReports: [],
    updateReports: [],
    unavailable: new Set(),
    fixed: new Map(),
    invalid: 0,
    signer: null,
    close: async () => undefined,
  };
  let heartbeatCount = 0;
  let chunkCount = 0;
  const handle = (req: Recorded, res: Parameters<typeof send>[0]): void => {
    const reply: typeof send = (to, status, body, headers = {}) => {
      if (server.signer === null) return send(to, status, body, headers);
      const header = (name: string): string | null => Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1] ?? null;
      const response = { url: `${server.origin}${req.path}`, requestNonce: String(req.headers["nd-request-nonce"]), status, body: new TextEncoder().encode(body === undefined ? "" : JSON.stringify(body)), header };
      void server.signer(response).then((signed) => send(to, status, body, { ...headers, ...signed }));
    };
    server.paths.push(req.path);
    const route = req.path.replace("/v1/machine/", "");
    if (server.unavailable.has(route)) return reply(res, 503, { type: "about:blank", status: 503, reason: "unavailable" });
    const fixed = server.fixed.get(route);
    if (fixed !== undefined) return reply(res, fixed.status, fixed.body);
    const json = JSON.parse(req.body.toString("utf8")) as unknown;
    if (req.path.endsWith("/heartbeats/create")) {
      const index = heartbeatCount++;
      const forced = opts.respondWith?.("heartbeat", index);
      if (forced !== undefined) return reply(res, forced.status, forced.body, forced.headers);
      const parsed = heartbeatRequest.safeParse(json);
      if (!parsed.success) {
        server.invalid += 1;
        return reply(res, 400, { reason: "invalid" });
      }
      server.heartbeats.push(parsed.data);
      const membersAsk = parsed.data.session_members;
      const { sessionMembers } = server;
      const wantsMembers = (sessionId: string): boolean => membersAsk !== undefined && (membersAsk.confirm === true || membersAsk.held.find((one) => one.session_id === sessionId)?.version !== sessionMembers?.version);
      const members = sessionMembers === null ? [] : (parsed.data.containers?.sessions ?? []).filter(({ session_id, state }) => state !== "stopped" && wantsMembers(session_id)).map(({ session_id }) => ({ session_id, ...sessionMembers }));
      const answered = (parsed.data.own_issues_results ?? []).flatMap(({ read_id, more }) => (more === true ? [] : [read_id]));
      server.ownIssuesWanted = server.ownIssuesWanted.filter(({ read_id }) => !answered.includes(read_id));
      server.machineStatusWanted = server.machineStatusWanted.filter((readId) => parsed.data.machine_status_result?.read_ids.includes(readId) !== true);
      server.extensionAnswers = server.extensionAnswers.filter(({ answer_id }) => parsed.data.context_extension_results?.some((r) => r.answer_id === answer_id) !== true);
      // 本物のサーバーと同じく、戻している途中の印を受けたら、その世代を返す
      const stop = parsed.data.stop;
      if (server.stopWanted !== null && server.stopWanted.order_id === parsed.data.stop_taken) server.stopWanted = null;
      const held = new Set(server.acceptanceRequests.flatMap(({ session_id, github, heading }) => (heading === undefined ? [] : [`${session_id} ${github} ${heading.digest}`])));
      const testsWanted = (parsed.data.acceptance_tests ?? []).flatMap(({ session_id, lists }) => lists.filter(({ github, digest }) => !held.has(`${session_id} ${github} ${digest}`)).map(({ github }) => ({ session_id, github })));
      const fixes = server.frontFixes.splice(0);
      const taken = parsed.data.front_records_taken ?? [];
      server.frontRecords = server.frontRecords.filter(({ record_id }) => !taken.includes(record_id));
      return reply(res, 200, { ...(fixes.length === 0 ? {} : { front_fixes_wanted: fixes }), ...(server.frontRecords.length === 0 ? {} : { front_records: server.frontRecords }), ...(server.detachWanted === null ? {} : { detach_wanted: server.detachWanted }), ...(testsWanted.length === 0 ? {} : { acceptance_tests_wanted: testsWanted }), ...(stop?.phase === "starting" ? { stop_seen: stop.generation } : {}), ...(server.ownIssuesWanted.length === 0 ? {} : { own_issues_wanted: server.ownIssuesWanted }), ...(server.defaultBranchesWanted.length === 0 ? {} : { default_branches_wanted: server.defaultBranchesWanted }), ...(server.machineStatusWanted.length === 0 ? {} : { machine_status_wanted: server.machineStatusWanted }), ...(server.stopWanted === null ? {} : { stop_wanted: server.stopWanted }), ...(server.secretChecks.length === 0 ? {} : { has_secret_checks: true }), ...(server.secretsWanted.length === 0 ? {} : { session_secrets_wanted: server.secretsWanted }), request_interval_seconds: opts.interval ?? 2, ...(opts.socketUrl === undefined ? {} : { socket_url: opts.socketUrl }), ...(server.inputs.length === 0 ? {} : { has_inputs: true }), ...(server.wantedApprovals.length === 0 ? {} : { approvals_wanted: server.wantedApprovals }), ...(server.answers.length === 0 ? {} : { has_approval_answers: true }), ...(server.sessionInstructions.length === 0 ? {} : { has_session_instructions: true }), ...(server.devContainersWanted.length === 0 ? {} : { dev_containers_wanted: server.devContainersWanted }), ...(server.runtimeUpdate.wanted === null ? {} : { has_runtime_update: true }), ...(server.settingsViewed === null ? {} : { ndf_settings_viewed: server.settingsViewed }), ...(server.queueRunViewed === null ? {} : { queue_run_viewed: server.queueRunViewed }), ...(server.settlesResumes && parsed.data.resume_sessions !== undefined ? { resumes_settled: parsed.data.resume_sessions } : {}), shared_document_places: server.documentPlaces, ...(server.sessionNumbers === null ? {} : { session_numbers: server.sessionNumbers }), ...(server.readableSessions === null ? {} : { readable_sessions: server.readableSessions }), ...(server.sessionProjects === null ? {} : { session_projects: server.sessionProjects }), ...(members.length === 0 ? {} : { session_members: members }), ...(server.sessionPlugins === null ? {} : { session_plugins: server.sessionPlugins }), ...(server.devDocumentPlaces === null ? {} : { dev_container_document_places: server.devDocumentPlaces }), ...(server.settingChanges.user === null && server.settingChanges.changes.length === 0 && server.settingChanges.repositories === undefined ? {} : { has_ndf_setting_changes: true }), ...(server.ndfFeatures === null ? {} : { ndf_features: server.ndfFeatures }), ...(server.guideMode === null ? {} : { guide_mode: server.guideMode }), ...(server.secretScans.length === 0 ? {} : { has_secret_scans: true }), ...((server.secretTransfers.length + server.heldTransfers.length) === 0 ? {} : { has_secret_transfers: true }), ...(server.settingsBackup === null ? {} : { has_settings_backup: true }), ...(server.extensionAnswers.length === 0 ? {} : { context_extension_answers: server.extensionAnswers }), ...(server.featureFlags.length === 0 ? {} : { feature_flags: server.featureFlags }) }, { "DPoP-Nonce": `nonce-${index}` });
    }
    if (req.path.endsWith("/acceptance_tests/create")) {
      server.acceptanceRequests.push(acceptanceTestsCreateRequest.parse(json));
      return reply(res, 200, { result: "recorded", request_interval_seconds: opts.interval ?? 2 });
    }
    if (req.path.endsWith("/setting_plans/create")) {
      const request = settingPlanRequest.parse(json);
      server.settingPlans.push(request);
      return reply(res, 200, { result: server.settingPlanResult(request), request_interval_seconds: opts.interval ?? 2 });
    }
    if (req.path.endsWith("/secret_checks/list")) return reply(res, 200, { checks: server.secretChecks.splice(0), request_interval_seconds: opts.interval ?? 2 });
    if (req.path.endsWith("/secret_checks/update")) {
      server.secretCheckResults.push(json);
      return reply(res, 200, { result: "recorded", request_interval_seconds: opts.interval ?? 2 });
    }
    if (req.path.endsWith("/secret_scans/list")) return reply(res, 200, { scans: server.secretScans.map((scan_id) => ({ scan_id })), request_interval_seconds: opts.interval ?? 2 });
    if (req.path.endsWith("/secret_scans/update")) {
      const request = secretScanResultsRequest.parse(json);
      server.secretScanResults.push(request);
      server.secretScans = server.secretScans.filter((id) => !request.scans.some((scan) => scan.scan_id === id));
      return reply(res, 200, { results: request.scans.map(() => "recorded"), request_interval_seconds: opts.interval ?? 2 });
    }
    if (req.path.endsWith("/detach_changes/update")) {
      server.detachReports.push(detachChangesUpdateRequest.parse(json));
      return reply(res, 200, { result: "recorded", request_interval_seconds: opts.interval ?? 2 });
    }
    if (req.path.endsWith("/settings_backups/get")) return reply(res, 200, { backup: server.settingsBackup, request_interval_seconds: opts.interval ?? 2 });
    if (req.path.endsWith("/settings_backups/update")) {
      server.settingsBackupResults.push(settingsBackupUpdateRequest.parse(json));
      server.settingsBackup = null;
      return reply(res, 200, { result: "recorded", request_interval_seconds: opts.interval ?? 2 });
    }
    if (req.path.endsWith("/receiving_keys/create")) {
      server.receivingKeys.push(receivingKeysCreateRequest.parse(json).signed_key);
      return reply(res, 200, { result: "recorded", request_interval_seconds: opts.interval ?? 2 });
    }
    if (req.path.endsWith("/receiving_keys/list")) return reply(res, 200, { keys: server.receivingPeers, request_interval_seconds: opts.interval ?? 2 });
    if (req.path.endsWith("/session_carries/create")) {
      const part = sessionCarryPartRequest.parse(json);
      server.carries.push({ step: "create", part });
      const fields = [{ name: "key", value: CARRY_KEY }, { name: "Policy", value: String(part.bytes) }];
      return reply(res, 200, { result: "ready", url: CARRY_URL, fields, expires_at: "2026-12-24T00:10:00.000Z", request_interval_seconds: opts.interval ?? 2 });
    }
    if (req.path.endsWith("/session_carries/complete")) {
      server.carries.push({ step: "complete", part: sessionCarryPartRequest.parse(json) });
      return reply(res, 200, { result: "recorded", request_interval_seconds: opts.interval ?? 2 });
    }
    if (req.path.endsWith("/session_carries/claim")) {
      server.claims.push(sessionCarryClaimRequest.parse(json));
      return reply(res, 200, { result: server.claimResult, request_interval_seconds: opts.interval ?? 2 });
    }
    if (req.path.endsWith("/session_carries/get")) {
      const { part } = sessionCarryGetRequest.parse(json);
      server.carryAsked.push(part);
      return reply(res, 200, { ...server.carryAnswer(part), request_interval_seconds: opts.interval ?? 2 });
    }
    if (req.path.endsWith("/session_carries/settle")) {
      server.settles.push(sessionCarrySettleRequest.parse(json));
      return reply(res, 200, { result: "settled", request_interval_seconds: opts.interval ?? 2 });
    }
    if (req.path.endsWith("/secret_transfers/list")) return reply(res, 200, { transfers: server.secretTransfers, held_transfers: server.heldTransfers, request_interval_seconds: opts.interval ?? 2 });
    if (req.path.endsWith("/secret_transfers/deliver")) {
      const request = secretTransferDeliverRequest.parse(json);
      server.secretDeliveries.push(request);
      server.secretTransfers = server.secretTransfers.filter((order) => order.transfer_id !== request.transfer_id);
      if (server.heldTransfers.some((order) => order.transfer_id === request.transfer_id)) {
        server.heldTransfers = server.heldTransfers.filter((order) => order.transfer_id !== request.transfer_id);
        return reply(res, 200, { ...server.heldDelivered, request_interval_seconds: opts.interval ?? 2 });
      }
      return reply(res, 200, { result: "recorded", entries: request.values.map(() => ({ status: "registered", reason: null, secret_id: null })), request_interval_seconds: opts.interval ?? 2 });
    }
    if (req.path.endsWith("/runtime_updates/create")) {
      const { report } = runtimeUpdateRequest.parse(json);
      if (report !== undefined) server.updateReports.push({ ...report, from: String(req.headers["nd-runtime-version"]) });
      if (report?.phase === "failed") server.runtimeUpdate = { ...server.runtimeUpdate, wanted: null };
      return reply(res, 200, { ...server.runtimeUpdate, request_interval_seconds: opts.interval ?? 2 });
    }
    if (req.path.endsWith("/ndf_setting_reports/create")) {
      const report = ndfSettingReportRequest.parse(json);
      server.settingReports.push(report);
      const digest = report.reading.definitions_digest;
      const wanted = digest !== null && !server.settingReports.some((r) => r.definitions !== undefined && r.reading.definitions_digest === digest);
      return reply(res, 200, { result: "recorded", definitions_wanted: wanted, request_interval_seconds: opts.interval ?? 2 });
    }
    if (req.path.endsWith("/ndf_settings/list")) {
      ndfSettingsRequest.parse(json);
      return reply(res, 200, { ...server.settingChanges, request_interval_seconds: opts.interval ?? 2 });
    }
    if (req.path.endsWith("/ndf_setting_results/create")) {
      const request = ndfSettingResultsRequest.parse(json);
      server.settingResults.push(request);
      const { user, changes, repositories } = server.settingChanges;
      server.settingChanges = { user: request.user === undefined ? user : null, changes: changes.filter((c) => !request.results.some((r) => r.change_id === c.change_id)), ...(request.pulls === undefined && repositories !== undefined ? { repositories } : {}) };
      return reply(res, 200, { results: request.results.map(() => "recorded"), request_interval_seconds: opts.interval ?? 2 });
    }
    if (req.path.endsWith("/approvals/create")) {
      const parsed = approvalRequest.safeParse(json);
      if (!parsed.success) {
        server.invalid += 1;
        return reply(res, 400, { reason: "invalid" });
      }
      const { data } = parsed;
      server.approvals.push(data);
      server.wantedApprovals = server.wantedApprovals.filter((w) => w.digest !== data.digest);
      return reply(res, 200, { result: "recorded", request_interval_seconds: opts.interval ?? 2 });
    }
    if (req.path.endsWith("/approval_answers/list")) return reply(res, 200, { answers: server.answers, request_interval_seconds: opts.interval ?? 2 });
    if (req.path.endsWith("/approval_answer_results/create")) {
      const { results } = approvalAnswerResultsRequest.parse(json);
      server.answerResults.push(...results);
      server.answers = server.answers.filter((i) => !results.some((r) => r.answer_id === i.answer_id));
      return reply(res, 200, { results: results.map(() => "recorded"), request_interval_seconds: opts.interval ?? 2 });
    }
    if (req.path.endsWith("/cloud_tokens/list")) {
      const { public_key, session_id, generation } = cloudTokensRequest.parse(json);
      server.cloudTokenRequests.push({ session_id, generation });
      const sealing = server.cloudTokens === null ? Promise.resolve(null) : sealCode(public_key, JSON.stringify(server.cloudTokens), "cloud-tokens");
      return void sealing.then((sealed) => reply(res, 200, { sealed, request_interval_seconds: opts.interval ?? 2 }));
    }
    if (req.path.endsWith("/mission_tokens/create")) {
      const { public_key, session_id, generation } = missionTokensRequest.parse(json);
      server.missionTokenRequests.push({ session_id, generation });
      const sealing = server.missionToken === null ? Promise.resolve(null) : sealCode(public_key, JSON.stringify(server.missionToken), "mission-token");
      return void sealing.then((sealed) => reply(res, 200, { sealed, request_interval_seconds: opts.interval ?? 2 }));
    }
    if (req.path.endsWith("/connector_proofs/create")) {
      const { public_key, session_id, generation } = connectorProofsRequest.parse(json);
      server.connectorProofRequests.push({ session_id, generation });
      const sealing = server.connectorProof === null ? Promise.resolve(null) : sealCode(public_key, JSON.stringify(server.connectorProof), "connector-proof");
      return void sealing.then((sealed) => reply(res, 200, { sealed, request_interval_seconds: opts.interval ?? 2 }));
    }
    if (req.path.endsWith("/session_instructions/list")) {
      server.instructionRequests.push(json);
      return reply(res, 200, { instructions: server.sessionInstructions, enabled_team_ids: server.enabledTeams, request_interval_seconds: opts.interval ?? 2 });
    }
    if (req.path.endsWith("/session_secrets/list")) {
      const { public_key } = sessionSecretsRequest.parse(json);
      server.secretRequests += 1;
      const sealing = server.sessionSecrets === null ? Promise.resolve(null) : sealCode(public_key, JSON.stringify(server.sessionSecrets), "session-secrets");
      return void sealing.then((sealed) => reply(res, 200, { sealed, request_interval_seconds: opts.interval ?? 2 }));
    }
    if (req.path.endsWith("/session_reports/create")) {
      const { reports } = sessionReportsRequest.parse(json);
      server.sessionReports.push(...reports);
      server.sessionInstructions = server.sessionInstructions.filter((i) => !reports.some((r) => r.session_id === i.session_id && r.kind !== "step"));
      return reply(res, 200, { results: reports.map(() => "recorded"), request_interval_seconds: opts.interval ?? 2 });
    }
    if (req.path.endsWith("/local_inputs/list")) {
      const request = inputsRequest.safeParse(json);
      if (!request.success) server.invalid += 1;
      // API と同じく、出所を読めると知らせない版には、出所の付いた文を返さない
      const inputs = server.inputs.filter((i) => i.origin === undefined || (request.data?.origins === true && (i.origin !== "session_message_failed" || request.data.message_failures === true) && (i.origin !== "connector_auth" || request.data.connector_auth === true) && (i.origin !== "session_message" || request.data.session_messages === true) && (!isAcceptanceOrigin(i.origin) || request.data.acceptance_tests === true)));
      const owner = inputs.some((i) => i.question_id === null) ? { owner_name: "ops" } : {};
      return reply(res, 200, { inputs, ...owner, request_interval_seconds: opts.interval ?? 2 });
    }
    if (req.path.endsWith("/local_input_results/create")) {
      const results = inputResultsRequest.parse(json).results.map((result) => {
        const input = server.inputs.find((i) => i.input_id === result.input_id);
        server.inputResults.push(result);
        if (input === undefined) return "closed";
        server.inputs = result.state === "claimed" || result.state === "pending" ? server.inputs.map((i): MachineInput => (i === input ? { ...i, state: result.state as MachineInput["state"] } : i)) : server.inputs.filter((i) => i !== input);
        return "recorded";
      });
      return reply(res, 200, { results, request_interval_seconds: opts.interval ?? 2 });
    }
    const index = chunkCount++;
    const forced = opts.respondWith?.("chunks", index);
    if (forced !== undefined) return reply(res, forced.status, forced.body, forced.headers);
    const parsed = chunkRequest.safeParse(json);
    if (!parsed.success) {
      server.invalid += 1;
      return reply(res, 400, { reason: "invalid" });
    }
    server.chunkRequests.push(parsed.data);
    const results = parsed.data.chunks.map((chunk, i): ChunkOutcomeWire => {
      const forcedOutcome = opts.outcome?.(chunk, i, index);
      if (forcedOutcome !== undefined) return forcedOutcome;
      const key = `${chunk.container_id}/${chunk.session_id}/${chunk.agent_id ?? ""}`;
      const offsetKey = `${key}${chunk.file_id}`;
      const expected = server.offsets.get(offsetKey) ?? 0;
      if (chunk.offset < expected) return { result: "duplicate", next_offset: expected };
      if (chunk.offset > expected) return { result: "offset_gap", expected_offset: expected };
      const next = chunk.offset + chunk.length;
      server.offsets.set(offsetKey, next);
      if ("body" in chunk) {
        server.streams.set(key, Buffer.concat([server.streams.get(key) ?? Buffer.alloc(0), Buffer.from(chunk.body, "base64")]));
      }
      return { result: "stored", next_offset: next };
    });
    reply(res, 200, { results, inputs: [], request_interval_seconds: opts.interval ?? 2 }, { "DPoP-Nonce": `nonce-c${index}` });
  };
  server.http = await startServer((req, res) => handle(req, res));
  server.origin = server.http.origin;
  server.close = () => server.http.close();
  return server;
}
