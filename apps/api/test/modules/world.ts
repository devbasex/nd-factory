import type { Capacity } from "@nd-factory/contracts/capacity";
import type { ApprovalAnswerResult, ApprovalRequest, ApprovalTriage, UnreadRepositories, WaitingPlace } from "@nd-factory/contracts/machine-endpoint";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { machineCodec, type MachineRow, type SessionContainerRow, sessionContainerWriterOf } from "@nd-factory/contracts/rows/local";
import { localEnvCodec, type LocalEnvRow } from "@nd-factory/contracts/rows/local/local-envs";
import { projectCodec, type ProjectRow, repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { seatCodec, teamCodec } from "@nd-factory/contracts/rows/teams";
import { cognitoSubjectCodec, loginCodec, userCodec } from "@nd-factory/contracts/rows/users";
import type { AuthSetup, Principal } from "@nd-factory/core/auth";
import { visibleProjectIds } from "@nd-factory/core/authorize";
import { createClock } from "@nd-factory/core/clock";
import type { Db } from "@nd-factory/core/db";
import { dispatch, type DispatchDeps } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { createLogger } from "@nd-factory/core/log";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { fakeTable } from "../../../../packages/core/test/fakes/table.ts";
import { fakeKms } from "./fake-kms.ts";
import { createApiScope } from "../../src/entries/api-fn.ts";
import { createAllowedDomainHandlers } from "../../src/modules/allowed-domains/index.ts";
import { createLocalBrowserHandlers } from "../../src/modules/local-browsers/index.ts";
import type { CatalogCopies } from "../../src/modules/plugins/catalog.ts";
import { type ConnectorAppModuleDeps, createConnectorAppHandlers } from "../../src/modules/connectors/apps.ts";
import { createConnectorCompanyHandlers } from "../../src/modules/connectors/companies.ts";
import { createConnectorLimitHandlers } from "../../src/modules/connectors/limits.ts";
import { createAuthRequestHandlers } from "../../src/modules/connectors/auth-requests.ts";
import { type ConfirmationModuleDeps, createConfirmationHandlers } from "../../src/modules/connectors/confirmations.ts";
import { type ConnectionToolModuleDeps, createConnectionToolHandlers } from "../../src/modules/connectors/connection-tools.ts";
import { type ConnectionModuleDeps, createConnectionHandlers } from "../../src/modules/connectors/connections.ts";
import { createMfaHandlers, createStepUpPorts } from "../../src/modules/mfa/index.ts";
import { isSignInConnected } from "../../src/modules/local/browser-connections.ts";
import { createPluginHandlers } from "../../src/modules/plugins/index.ts";
import { createSaasHandlers } from "../../src/modules/saas/index.ts";
import { firstGuideHandlers } from "../../src/modules/first-guides/index.ts";
import { createUnderstandingHandlers } from "../../src/modules/understandings/index.ts";
import { createAuditHandlers } from "../../src/modules/audit/index.ts";
import { featureFlagsOf } from "../../src/modules/saas/flags.ts";
import { createApprovalMachineRoutes, createDecisionHandlers } from "../../src/modules/decisions/index.ts";
import { createNoticeHandlers, type NoticeModuleDeps } from "../../src/modules/notices/index.ts";
import { createLocalHandlers } from "../../src/modules/local/index.ts";
import { createAnswerResume } from "../../src/modules/local/session-containers/message-resumes.ts";
import type { EditorAccess } from "../../src/modules/local/editors.ts";
import type { ImageStore } from "../../src/modules/local/input-images.ts";
import { withMembersVersioned } from "../../src/modules/local/session-members.ts";
import { closeChromeLinks, closeLoginLinks, withDeveloperLinksClosed } from "../../src/modules/local/relay-links.ts";
import type { CarryAccess } from "../../src/modules/local/session-carries.ts";
import type { ConnectionApi } from "../../src/modules/local/wake.ts";
import type { CloudSigner } from "../../src/modules/cloud-oidc/tokens.ts";
import type { GithubApp, GithubIssue } from "../../src/modules/projects/github-app.ts";
import { createProjectHandlers } from "../../src/modules/projects/index.ts";
import { createProjectsOfTeams } from "../../src/modules/projects/rows.ts";
import { createDirectCipher, type DirectCipher, type SecretEncryptor } from "../../src/modules/secrets/encrypt.ts";
import { createSecretHandlers } from "../../src/modules/secrets/index.ts";
import { createOperate } from "../../src/modules/operate.ts";
import { releaseSeatsOf } from "../../src/modules/teams/delete.ts";
import { createTeamHandlers } from "../../src/modules/teams/index.ts";
import { createUserHandlers, type UserModuleDeps } from "../../src/modules/users/index.ts";
import { usersUpdateHandler } from "../../src/modules/users/profile.ts";
import { machineAuditItem } from "../../src/modules/machines/machine-auth.ts";
import { createMachineHandlers } from "../../src/modules/machines/index.ts";
import { localLimitsOf } from "../../src/modules/machines/limits.ts";

// 振り分け（認可・確定）と本物のハンドラーとマシン側の部品を、偽の表の上で動かす。索引は本体の行から生で引く

export const T0 = Date.parse("2026-12-10T03:04:05.000Z");
const AT = "2026-12-01T00:00:00.000Z";
export const INC = "3f6c1a2b-4d5e-4f70-8a9b-0c1d2e3f4a5b";
export const uuid = (n: number) => `01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}`;
export const id = <K extends "usr" | "team" | "prj" | "mch" | "repo">(kind: K, n: number) => `${kind}_${uuid(n)}` as Id<K>;
export const [OWNER, MEMBER, OUTSIDER] = [id("usr", 1), id("usr", 2), id("usr", 3)];
export const [TEAM, OTHER_TEAM] = [id("team", 1), id("team", 2)];
export const [PRJ, OTHER_PRJ] = [id("prj", 1), id("prj", 2)];
export const [MCH, MCH2, MEMBER_MCH] = [id("mch", 1), id("mch", 2), id("mch", 3)];
export const SES = `ses_${uuid(0x51)}` as const;
/** 配っている nd ランタイム */
// 検証環境の合言葉（作り物）
export const GATE_KEY = "EXAMPLE-".repeat(5);
export const RELEASE = { version: "2026.1210.1200", manifest: null, url: null };
const REPOS = ["acme/Web", "acme/api", "acme/docs"];

export const human = (userId: Id<"usr">): Principal => ({ kind: "human", userId, cognitoSub: `sub-${userId}`, sessionId: "session-1", boundAuthTime: AT, authTime: 1 });
export const delegation = (userId: Id<"usr">): Principal => ({ kind: "delegation", userId, delegationId: `dlg_${uuid(9)}` as Id<"dlg">, scope: { projectIds: [PRJ], operations: "manage" }, clientName: "acme-agent" });

export const mission = (userId: Id<"usr">): Principal => ({ kind: "mission", userId, sessionId: SES });

export type Result = { ok: boolean; status?: number; reason?: string; item: Record<string, unknown>; items: Record<string, unknown>[]; next_cursor: string | null };

export const issue = (number: number, over: Partial<GithubIssue> = {}): GithubIssue => ({ number, title: `作業 ${number}`, url: `https://github.com/acme/web/issues/${number}`, author: "acme-dev", milestone: null, updated_at: AT, ...over });

export type FakeIssues = Record<string, readonly GithubIssue[] | "unreadable">;
// 担当者は、GitHub が Issue の行に返さないので、番号ごとに別に渡す。無い番号は担当者なし
const fakeIssuesApp = (issues: FakeIssues, assignees: Readonly<Record<number, string>>): Pick<GithubApp, "openIssues" | "openIssue"> => ({
  async openIssues(_installation, repository, after, assignee) {
    const open = issues[repository] ?? [];
    if (open === "unreadable") return open;
    const all = assignee === undefined ? open : open.filter((i) => (assignees[i.number] ?? null) === assignee);
    const start = Number(after ?? 0);
    return { issues: all.slice(start, start + 100), next: start + 100 < all.length ? String(start + 100) : null };
  },
  async openIssue(_installation, repository, number) {
    const all = issues[repository] ?? [];
    return all === "unreadable" ? all : (all.find((i) => i.number === number) ?? null);
  },
});

export function world(options: { images?: ImageStore; copies?: CatalogCopies; startRegistryFetch?: () => Promise<void>; plan?: string; issues?: FakeIssues; assignees?: Readonly<Record<number, string>>; pullRequest?: GithubApp["pullRequest"]; pullTitles?: GithubApp["pullTitles"]; github?: GithubApp; notices?: Pick<NoticeModuleDeps, "send" | "secrets">; connections?: ConnectionApi; editors?: EditorAccess; carries?: CarryAccess; encrypt?: SecretEncryptor; cipher?: DirectCipher; isPrivate?: () => boolean; cloudIssuer?: string; cognito?: Partial<UserModuleDeps["cognito"]>; connectors?: Omit<ConnectionModuleDeps, "flags" | "webOrigin" | "log" | "clock"> & Pick<ConfirmationModuleDeps, "openArguments"> & Pick<ConnectionToolModuleDeps, "readTools">; sealAppSecret?: ConnectorAppModuleDeps["sealAppSecret"]; logSink?: (line: string) => void; stableReads?: number; webOrigin?: string } = {}) {
  const table = fakeTable();
  const now = { ms: T0 };
  const clock = createClock(() => now.ms);
  const log = createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, options.logSink ?? (() => {}));
  const KEYS: Record<string, string> = { "user-seats": "user_id", "team-projects": "current_team_id", transfers: "transfer_pending", waiting: "project_id", "digest-pending": "digest_pending" };
  const db: Db = {
    ...table.db,
    async queryIndex(name, index, key) {
      if (index === "local-sessions") return table.db.queryIndex(name, index, key, {});
      const column = KEYS[index];
      const { partition, sort } = key;
      return { items: table.rows(name).filter((r) => column === partition.column && r[column] === partition.value && (sort === undefined || (sort.op === "=" && r[sort.column] === sort.value)) && (index !== "waiting" || r["waiting_since"] !== undefined)) as never, lastKey: null };
    },
  };

  for (const u of [OWNER, MEMBER, OUTSIDER]) {
    table.seed("users", writeRow(userCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: u, login_count: 1, display_name: "acme-dev", created_at: AT }));
    table.seed("users", writeRow(cognitoSubjectCodec, { schema_version: 1, version: 1, incarnation: INC, cognito_sub: `sub-${u}`, cognito_username: `google_${u}`, idp: "google", subject: u, user_id: u, bound_auth_time: AT }));
  }
  for (const t of [TEAM, OTHER_TEAM]) table.seed("teams", writeRow(teamCodec, { schema_version: 1, version: 1, incarnation: INC, team_id: t, name: "acme", plan: options.plan ?? "unlimited", currency: "JPY", default_place: "machine", default_inference: "managed", created_at: AT }));
  const seat = (team_id: string, user_id: string, role: "owner" | "member") => table.seed("teams", writeRow(seatCodec, { schema_version: 1, version: 1, incarnation: INC, team_id, user_id, role, added_at: AT } as never));
  seat(TEAM, OWNER, "owner");
  seat(TEAM, MEMBER, "member");
  seat(OTHER_TEAM, OUTSIDER, "owner");
  const project = (project_id: Id<"prj">, team: Id<"team">, over: Partial<ProjectRow> = {}) =>
    table.seed("projects", writeRow(projectCodec, { schema_version: 1, version: 1, incarnation: INC, project_id, name: "acme-web", current_team_id: team, running_sprints: 0, gh_token_generation: 0, created_at: AT, ...over } as ProjectRow));
  project(PRJ, TEAM);
  project(OTHER_PRJ, OTHER_TEAM);
  REPOS.forEach((github_repo, k) => table.seed("projects", writeRow(repositoryCodec, { schema_version: 1, version: 1, incarnation: INC, repo_id: id("repo", k + 1), project_id: PRJ, github_repo, installation_id: 1001, primary: k === 0, added_at: AT })));

  const machine = (machine_id: Id<"mch">, user_id: Id<"usr"> = OWNER, over: Partial<MachineRow> = {}) =>
    table.seed("local", writeRow(machineCodec, { schema_version: 1, version: 1, incarnation: INC, user_id, machine_id, name: "acme-pc", fingerprint: "fp", token_sha256: { current: "a".repeat(64), retired: [] }, recent_jtis: [], state: "online", created_at: AT, last_heartbeat_at: new Date(now.ms).toISOString(), ...over } as MachineRow));
  machine(MCH);
  machine(MCH2);
  machine(MEMBER_MCH, MEMBER);

  const scope = createApiScope(db);
  const flags = featureFlagsOf(db, clock, log);
  const stepUp = createStepUpPorts({ flags, db, clock, log, isBrowserConnected: (principal) => isSignInConnected(options.editors, db, principal, now.ms) });
  const github =
    options.github ??
    (options.issues === undefined && options.pullRequest === undefined && options.pullTitles === undefined
      ? null
      : ({ ...fakeIssuesApp(options.issues ?? {}, options.assignees ?? {}), ...(options.pullRequest === undefined ? {} : { pullRequest: options.pullRequest }), ...(options.pullTitles === undefined ? {} : { pullTitles: options.pullTitles }) } as GithubApp));
  const isPrivateRepository = async () => options.isPrivate?.() ?? true;
  const modules = { github, visibleProjects: (p: Principal) => visibleProjectIds(p, scope) };
  const projectsOf = async (on: Db, teamId: Id<"team">) => (await createProjectsOfTeams(on)([teamId])).length;
  const operate = createOperate({ scope, handlers: () => handlers });
  // Cognito の利用者は、もう消えているものとする
  const closeEditors: UserModuleDeps["closeEditors"] = (db, userId, opener) => closeLoginLinks({ access: options.editors, db, nowMs: now.ms }, userId, opener);
  const users = createUserHandlers({ cognito: { getUser: async () => null, ...options.cognito }, clock, log, closeEditors, releaseSeats: releaseSeatsOf } as never);
  const localDeps = { ...(options.images === undefined ? {} : { images: options.images }), flags, webOrigin: "https://app.example.com", operate, github, ...(options.connections === undefined ? {} : { connections: options.connections }), ...(options.editors === undefined ? {} : { editors: options.editors }), ...(options.carries === undefined ? {} : { carries: options.carries }), ...(options.stableReads === undefined ? {} : { stableReads: options.stableReads }), isPrivateRepository, ...(options.cloudIssuer === undefined ? {} : { cloudSigner: { config: { issuer: options.cloudIssuer, signingKeys: [], activeSlot: "k1" }, signer: {} } as unknown as CloudSigner }) };
  const handlers: DispatchDeps["handlers"] = withMembersVersioned(withDeveloperLinksClosed({
    ...createProjectHandlers({ ...modules, ...(options.cloudIssuer === undefined ? {} : { cloudIssuer: options.cloudIssuer }), isPrivateRepository, clock, webOrigin: "https://app.example.com", log }),
    ...createDecisionHandlers({ ...modules, flags, answerResume: createAnswerResume(localDeps), ...(options.connections === undefined ? {} : { connections: options.connections }) }),
    ...createTeamHandlers({ clock, log, projectsOf }),
    "users.update": usersUpdateHandler({ log, beginnerModeOn: (userId: Id<"usr">) => flags.isOn("guide.beginner_mode", userId) } as never),
    "users.delete": users["users.delete"],
    "sessions.create": users["sessions.create"],
    "login_links.create": users["login_links.create"],
    "logins.create": users["logins.create"],
    "sessions.delete": users["sessions.delete"],
    "logins.delete": users["logins.delete"],
    "users.get": users["users.get"],
    ...createMachineHandlers({ limits: localLimitsOf({}), downloads: null, release: RELEASE, pointedRelease: null, apiUrl: null, responseChain: null, flags, ...(options.connections === undefined ? {} : { connections: options.connections }), ...(options.editors === undefined ? {} : { editors: options.editors }) }),
    ...createAllowedDomainHandlers(),
    ...createLocalBrowserHandlers(flags, (db, userId, localBrowserId) => closeChromeLinks({ access: options.editors, db, nowMs: now.ms }, userId, localBrowserId)),
    ...createPluginHandlers({ flags, github, log, ...(options.copies === undefined ? {} : { copies: options.copies }), ...(options.startRegistryFetch === undefined ? {} : { startRegistryFetch: options.startRegistryFetch }) }),
    ...(options.connectors === undefined ? {} : createConnectionHandlers({ ...options.connectors, flags, webOrigin: "https://app.example.com", log, clock, ...(options.connections === undefined ? {} : { connections: options.connections }) })),
    ...createConnectionToolHandlers({ readTools: options.connectors?.readTools ?? (async () => ({ kind: "unreachable" })), flags, log, clock }),
    ...createAuthRequestHandlers({ flags, log, ...(options.connections === undefined ? {} : { connections: options.connections }) }),
    ...createConfirmationHandlers({ flags, openArguments: options.connectors?.openArguments ?? (async () => null) }),
    ...createConnectorCompanyHandlers({ flags }),
    ...createConnectorLimitHandlers({ flags }),
    ...(options.sealAppSecret === undefined ? {} : createConnectorAppHandlers({ flags, sealAppSecret: options.sealAppSecret })),
    ...createUnderstandingHandlers(flags),
    ...firstGuideHandlers(localDeps),
    ...createMfaHandlers({ flags, stepUp, webOrigin: options.webOrigin ?? "https://app.example.com", cipher: options.cipher ?? createDirectCipher("acme-key", fakeKms().client), log }),
    ...createAuditHandlers(),
    ...createSaasHandlers(flags, modules.visibleProjects),
    ...createLocalHandlers(localDeps),
    ...(options.encrypt === undefined ? {} : createSecretHandlers({ visibleProjects: modules.visibleProjects, encrypt: options.encrypt, isPrivateRepository, flags })),
    ...(options.notices === undefined ? {} : createNoticeHandlers({ ...options.notices, flags, visibleProjects: modules.visibleProjects, webOrigin: "https://app.example.com", secretPrefix: "acme/notify" })),
  }, (on) => ({ access: options.editors, db: on, nowMs: now.ms })), log);
  const deps: DispatchDeps = {
    operations: OPERATIONS,
    handlers,
    scope,
    stepUp,
    webOrigin: "https://app.example.com",
    auth: {} as AuthSetup,
    db,
    clock,
    log,
  };
  let keys = 0x1000;
  const call = async (principal: Principal, operation: string, item: object, keyed = true): Promise<Result> => {
    const body = keyed ? { ...item, idempotency_key: uuid((keys += 1)) } : item;
    const result = await dispatch({ endpoint: "user", channel: "screen", operation, token: null, principal, items: [body], requestId: "req-1", remainingMs: () => 10_000 }, deps);
    return (result.kind === "items" ? result.items[0] : result) as Result;
  };
  const read = (principal: Principal, operation: string, item: object) => call(principal, operation, item, false);

  // 動いているセッションのコンテナ
  const session = (over: Partial<SessionContainerRow> = {}) =>
    table.seed("local", writeRow(sessionContainerWriterOf(over), { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, session_id: SES, project_id: PRJ, team_id: TEAM, repository: "acme/Web", branch: null, state: "running", step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, created_at: AT, updated_at: AT, ...over }));

  // マシン側の部品は、マシンの API の関数に許した表だけに触れる
  const machineDb = grantedDb(db);
  const approvalMachineRoutes = createApprovalMachineRoutes({ github, flags });
  // 待っている承認を載せたハートビート（要求の照合が済んだ後の部分）。sessions は、Docker にあるコンテナ
  // オーガナイザーの会話へ頼んだことを残す操作の記録の行（#1385）
  const askAudit = (targetIds: Readonly<Record<string, unknown>>) => machineAuditItem({ clock }, { userId: OWNER, machineId: MCH, requestId: "req-1", operation: "local_inputs.create", status: 200, reasons: [], outcome: "ok", targetIds });
  const waits = (waiting: readonly WaitingPlace[], sessions: readonly string[] = waiting.map((p) => p.container_id), machineId: Id<"mch"> = MCH, tellsHeld = false, unreadRepositories?: readonly UnreadRepositories[]) =>
    approvalMachineRoutes.heartbeat(machineDb, { machineId, waiting, unreadRepositories, containers: sessions.map((s) => ({ session_id: s as Id<"ses">, state: "running" as const })), now: new Date(now.ms).toISOString(), log, ask: { clock, audit: askAudit }, tellsHeld });
  // バトラーかオーガナイザーの返し（コンテナの中の `nd-approvals answer|escalate|withdraw`）。返しごとに、返した者を主体に添えて記録に残す
  const triageAudit = ({ by, targetIds, index, reasons = [] }: Parameters<Parameters<typeof approvalMachineRoutes.triages>[3]["audit"]>[0]) =>
    machineAuditItem({ clock }, { userId: OWNER, machineId: MCH, requestId: "req-1", operation: "machine.approval_triages.create", status: 200, reasons, outcome: "ok", targetIds, ...(by === undefined ? {} : { conversationRole: by }), itemIndex: index });
  const triages = (items: readonly ApprovalTriage[], machineId: Id<"mch"> = MCH, user_id: Id<"usr"> = OWNER) =>
    approvalMachineRoutes.triages(machineDb, { machine_id: machineId, user_id }, items, { clock, log, audit: triageAudit, ask: { clock, audit: askAudit } });
  const answersOnStop = (sessionIds: readonly string[]) => approvalMachineRoutes.answersOnStop(machineDb, MCH, sessionIds, now.ms, log);
  const answers = (answeredAt = false, revision = false) => approvalMachineRoutes.answers(machineDb, MCH, { answeredAt, revision }, now.ms, log);
  const answerFailed = (result: ApprovalAnswerResult) => approvalMachineRoutes.answerFailed(machineDb, MCH, result, new Date(now.ms).toISOString(), log);
  // 承認資料を送る 1 回
  // 同じ問いへ前の答えを送り直したことを、主体 system で残す操作の記録の行
  const resentAudit = ({ approvalId, projectId, ownerId, reasons }: { readonly approvalId: string; readonly projectId: Id<"prj">; readonly ownerId: Id<"usr"> | undefined; readonly reasons: readonly string[] }) =>
    machineAuditItem({ clock }, { userId: OWNER, machineId: MCH, requestId: "req-1", operation: "machine.approvals.create", status: 200, reasons, outcome: "ok", targetIds: { approval_id: approvalId }, system: { projectId, ownerId } });
  const requestApproval = async (request: ApprovalRequest, machineId: Id<"mch"> = MCH, user_id: Id<"usr"> = OWNER) => {
    const machine = { machine_id: machineId, user_id };
    return approvalMachineRoutes.create(machineDb, machine, request, await approvalMachineRoutes.check(machineDb, machine, request), { clock, log, resent: resentAudit });
  };
  const unseat = (team_id: string, user_id: string) => db.transactWrite([{ op: "delete", table: "teams", key: { pk: `TEAM#${team_id}`, sk: `SEAT#${user_id}` }, condition: { kind: "exists", path: "pk" } } as never]);
  /** 検証環境を 1 つ置き、それを指す要素を返す */
  const localEnv = (over: Partial<LocalEnvRow> = {}) => {
    const row: LocalEnvRow = {
      schema_version: 1,
      version: 1,
      incarnation: INC,
      machine_id: MCH,
      project_id: PRJ,
      name: "shop",
      state: "running",
      reason: null,
      memory_mb: { total: 540, db: 60 },
      storage_mb: { data: 1229, rebuildable: 4505 },
      urls: { local: "http://shop.localhost:18081", tailnet: null },
      code_at: AT,
      gate_key: GATE_KEY,
      request: null,
      reported_at: AT,
      ...over,
    };
    table.seed("local", writeRow(localEnvCodec, row));
    return { machine_id: row.machine_id, project_id: row.project_id };
  };
  return { deps, waits, requestApproval, answers, answersOnStop, answerFailed, triages, table, db, log, now, clock, call, read, machine, project, seat, unseat, session, localEnv };
}

/** 本人に GitHub のアカウントをつなぐ */
export const linkGithub = (table: ReturnType<typeof fakeTable>, subject = "1001", user_id = OWNER) =>
  table.seed("users", writeRow(loginCodec, { schema_version: 1, version: 1, incarnation: INC, user_id, idp: "github", subject, cognito_sub: `sub-github-${subject}`, bound_auth_time: AT, linked_at: AT, email_verified: true }));

export const refusal = (status: number, reason: string) => ({ ok: false, status, reason });

/** 待っても通らない上限で断った結果（409）。今の値・上限・減らし方を持つ */
export const refusalAtLimit = (reason: string, capacity: Capacity) => ({ ...refusal(409, reason), capacity });
