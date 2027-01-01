import { type HeartbeatQueue, missionTokenPlain } from "@nd-factory/contracts/machine-endpoint";
import { operationByName, OPERATIONS } from "@nd-factory/contracts/operations";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { localSessionCodec, type NdfSettingDefinition } from "@nd-factory/contracts/rows/local";
import { repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { globalFlagCodec, saasOwnerCodec, saasOwnerMarkCodec } from "@nd-factory/contracts/rows/saas";
import { invitationCodec } from "@nd-factory/contracts/rows/teams";
import { cognitoSubjectCodec, loginCodec, loginSubjectCodec, userCodec } from "@nd-factory/contracts/rows/users";
import { AGENT_CONNECTION_HEADER } from "@nd-factory/contracts/app-mark";
import type { AuthReaders, Principal } from "@nd-factory/core/auth";
import { writeAtomically } from "@nd-factory/core/conditional-write";
import type { Id } from "@nd-factory/core/ids";
import { createOpeningKey } from "@nd-factory/core/sealed-code";
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2, Context } from "aws-lambda";
import { expect } from "vitest";
import { type ApiDeps, createApiHandler } from "../../src/entries/api-fn.ts";
import { createConnectedSessionReader, createDeveloperConnectionReader } from "../../src/modules/local/browser-connections.ts";
import { queuesHeartbeat } from "../../src/modules/local/containers.ts";
import { contextExtensionsHeartbeat } from "../../src/modules/local/context-extensions.ts";
import { buildDevContainersWrite } from "../../src/modules/local/dev-containers.ts";
import type { EditorAccess } from "../../src/modules/local/editors.ts";
import { readInputs } from "../../src/modules/local/inputs.ts";
import { createMissionReader, issueMissionToken } from "../../src/modules/local/mission-tokens.ts";
import { ndfSettingReportsCreate } from "../../src/modules/local/ndf-settings.ts";
import { featureFlagsOf } from "../../src/modules/saas/flags.ts";
import { readMachine } from "../../src/modules/machines/rows.ts";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { fakeEditorStore } from "./editor-store-fake.ts";
import { fakeConnections } from "./machine-harness.ts";
import { human, id, INC, MCH, MEMBER, MEMBER_MCH, mission, OTHER_TEAM, OUTSIDER, OWNER, PRJ, SES, T0, TEAM, uuid, world } from "./world.ts";

// ミッションの証明のテストが共有する道具（docs/nd-factory/mission-freedom.md の「ミッションの証明」）。
// SES が証明を持つミッションのセッション、DEV が同じ持ち主の開発のセッション

export const DEV = `ses_${uuid(0x52)}` as const;
export const THEIRS = `ses_${uuid(0x53)}` as const;
export const WORK = id("prj", 0x20);
export const AI = mission(OWNER);
export const ME = human(OWNER);
export const AT = "2026-12-01T00:00:00.000Z";
export const ORIGIN = "https://app.example.com";
export const WAIT = "a1".repeat(32);
export const DOCKER = "a".repeat(64);
export const QUESTION = `${"b".repeat(32)}-1`;
const MISSION_ROW = { theme_id: `thm_${uuid(1)}`, web: true, mission: true } as const;
export const WORKING = { changes: 0, commits: 1, stashes: 0, unknown: false };
export const FROM = { session_id: SES, short_id: 1, request_id: expect.any(String) };
export const DEFINITION: NdfSettingDefinition = { key: "sample.limit", description: "", description_en: null, unit: null, class: "normal", scopes: ["user", "pc", "repo"], pending: false, settable: true, rule: { type: "integer", minimum: 1 } };
const QUEUE: HeartbeatQueue["queue"] = {
  status_version: "1",
  state: "running",
  concurrency: 2,
  running: 0,
  items: [
    ...["#11", "#12"].map((name, k) => ({ kind: "issue", repo: "web", github: "acme/web", name, result: "queued", reason: null, title: null, position: k + 1, waits: [{ kind: "slot", issues: [] }] })),
    { kind: "release", repo: "web", name: "patch", result: "stuck", reason: "衝突した", title: null, position: null, waits: null },
  ],
  runs: [{ repo: "-", issue: 567, result: "lost", step: "merge", reason: null, pr: 9, usd: 1, started_at: null, updated_at: AT, steps: null }],
  order: true,
} as HeartbeatQueue["queue"];

export const setupSessions = async (options: Parameters<typeof world>[0] = {}) => {
  const github = { contents: async () => ({ query: async () => ({ visibility: "PRIVATE" }) }) } as unknown as GithubApp;
  const access: EditorAccess = { store: fakeEditorStore(), relay: fakeConnections(), relayUrl: "wss://relay.example.com/acme-test-ws" };
  const w = world({ github, editors: access, ...options, encrypt: async (value) => ({ ciphertext: new Uint8Array(Buffer.from(value)) }) });
  w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "context_extension", on: true, updated_at: AT }));
  w.project(WORK, TEAM);
  w.table.seed("projects", writeRow(repositoryCodec, { schema_version: 1, version: 1, incarnation: INC, repo_id: id("repo", 0x20), project_id: WORK, github_repo: "acme/ndf-home", installation_id: 1001, primary: true, added_at: AT }));
  w.table.seed("users", writeRow(userCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, login_count: 1, display_name: "acme-dev", created_at: AT, work_project_id: WORK }));
  for (const [machineId, userId] of [[MCH, OWNER], [MEMBER_MCH, MEMBER]] as const) w.machine(machineId, userId, { containers: "ready", runtime_version: "2026.1216.2230", runtime_features: ["own_issues", "editor", "repository_settings", "sub_patrols", "consultation", "consultation_diff", "mission", "account_secrets", "continue_run", "images", "local_environment"] });
  w.session({ project_id: WORK, repository: "acme/ndf-home", short_id: 1, consultation: MISSION_ROW });
  w.session({ session_id: DEV, short_id: 2, live_secrets: true });
  w.session({ machine_id: MEMBER_MCH, session_id: THEIRS, short_id: 1 });
  const converse = (container_id: string, open_questions: string[] = []) =>
    w.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id, session_id: "organizer-1", name: "", role: "organizer", started_at: AT, files: {}, next_seq: 1, open_questions, expire_at: Math.floor(w.now.ms / 1000) + 86_400 } as never));
  converse(SES);
  converse(DEV, [QUESTION]);
  await queuesHeartbeat(w.db, MCH, [{ session_id: DEV as Id<"ses">, queue: QUEUE }], w.now.ms);
  await contextExtensionsHeartbeat(w.db, MCH, [{ session_id: DEV as Id<"ses">, wait: { wait_id: WAIT, until: new Date(w.now.ms + 180_000).toISOString() } }], [], w.now.ms);
  await writeAtomically(w.db, [buildDevContainersWrite(MCH, { items: [{ docker_container_id: DOCKER, name: "dev-1", source: { kind: "compose", name: "web" }, state: "not_installed" }] }, w.now.ms)]);
  await ndfSettingReportsCreate(w.db, { machine_id: MCH, places: [] }, { reading: { place: "pc", ndf_version: "12.4.2", definitions_digest: DOCKER, problem: null, values: [], unknown: [], read_at: AT }, definitions: [DEFINITION] }, w.now.ms);
  const say = (item: object, who = AI) => w.call(who, "local_inputs.create", { machine_id: MCH, container_id: DEV, session_id: "organizer-1", question_id: null, answers: ["#12 を次に流してください"], ...item });
  const inputs = () => readInputs(w.db, MCH, w.now.ms);
  const secret = async (place: object) => String((await w.call(ME, "secrets.create", { ...place, name: "SAMPLE_TOKEN", kind: "env", value: "example-value", delivery: "always", description: "見本の用途" })).item["secret_id"]);
  return { ...w, access, converse, say, inputs, secret };
};

const base = { schema_version: 1, version: 1, incarnation: INC } as const;
export const INV = `inv_${uuid(0x41)}` as const;

export function setupAccount(options: Parameters<typeof world>[0] = {}) {
  const secrets = new Map<string, string>();
  const w = world({
    ...options,
    cloudIssuer: "https://api.example.com/oidc/cloud",
    encrypt: async () => ({ ciphertext: new Uint8Array([1]) }),
    notices: { send: async () => "sent", secrets: { put: async (name, value) => void secrets.set(name, value), remove: async (name) => void secrets.delete(name) } },
  });
  // 本人はログインを 2 つ持ち、別のチームに招かれている
  w.table.seed("users", writeRow(userCodec, { ...base, user_id: OWNER, login_count: 2, display_name: "acme-dev", created_at: AT }));
  for (const [idp, subject, cognito_sub] of [["google", OWNER, `sub-${OWNER}`], ["github", "acme-github", "sub-github"]] as const) {
    w.table.seed("users", writeRow(loginCodec, { ...base, user_id: OWNER, idp, subject, cognito_sub, bound_auth_time: AT, linked_at: AT, account_label: "ops@example.com", email_verified: true }));
    w.table.seed("users", writeRow(loginSubjectCodec, { ...base, user_id: OWNER, idp, subject, cognito_sub, bound_auth_time: AT }));
    w.table.seed("users", writeRow(cognitoSubjectCodec, { ...base, cognito_sub, cognito_username: `${idp}_${cognito_sub}`, idp, subject, user_id: OWNER, bound_auth_time: AT }));
  }
  for (const [team_id, invitation_id] of [[OTHER_TEAM, INV], [TEAM, INV]] as const) {
    w.table.seed("teams", writeRow(invitationCodec, { ...base, invitation_id, team_id, email: "ops@example.com", role: "member", created_by: OUTSIDER, created_at: AT, expires_at: new Date(T0 + 86_400_000).toISOString() }));
  }
  w.table.seed("saas", writeRow(saasOwnerCodec, { ...base, user_id: OWNER, added_at: AT }));
  w.table.seed("saas", writeRow(saasOwnerMarkCodec, { ...base, owners: 1, assigned_at: AT }));
  for (const name of ["local_browser", "session_move"]) w.table.seed("saas", writeRow(globalFlagCodec, { ...base, name, on: true, updated_at: AT }));
  w.machine(MCH, OWNER, { runtime_version: "2026.1201.1200", runtime_features: ["runtime_update", "secret_transfer", "secret_check", "machine_stop"] });
  const row = (table: Parameters<typeof w.table.row>[0], pk: string, sk: string) => w.table.row(table, { pk, sk });
  const machine = () => row("local", `USER#${OWNER}`, `MACHINE#${MCH}`);
  const project = () => row("projects", `PROJECT#${PRJ}`, "PROJECT");
  return { ...w, secrets, row, machine, project };
}

/** 証明を発行できるように、SES を動いているミッションのセッションにする */
export const missionSession = (w: Pick<ReturnType<typeof world>, "session">) => w.session({ short_id: 1, consultation: MISSION_ROW });

/** 証明で API を呼んだ答え。要素ごとの答えも、要求全体を断った答えも、同じ形にそろえる */
type Reply = { readonly status: number; readonly reason?: string; readonly url?: string; readonly item?: Record<string, unknown>; readonly items?: readonly Record<string, unknown>[] };

/** `headers` を付けて HTTP の入口から呼ぶ。冪等の鍵は、要る操作にだけ足す */
function callerOf(handler: ReturnType<typeof createApiHandler>, headers: Readonly<Record<string, string>>) {
  let keys = 0x9000;
  return async (operation: string, item: object): Promise<Reply> => {
    const op = operationByName(operation)!;
    const body = JSON.stringify([op.idempotencyKey ? { ...item, idempotency_key: uuid((keys += 1)) } : item]);
    const event = { rawPath: op.route, headers, body, isBase64Encoded: false, requestContext: { requestId: "req-1", http: { method: "POST" } } };
    const response = (await handler(event as unknown as APIGatewayProxyEventV2, { getRemainingTimeInMillis: () => 10_000 } as Context)) as APIGatewayProxyStructuredResultV2;
    const answer = JSON.parse(response.body!) as Record<string, unknown> | [Record<string, unknown>];
    const { type: _type, ok: _ok, ...rest } = Array.isArray(answer) ? answer[0] : answer;
    return { status: response.statusCode!, ...rest };
  };
}

/** `principal` の本人のログインで、HTTP の入口から呼ぶ。`mark` は、手元の Chrome のつないだタブの印の値で、省くと付けない */
export function signedIn(w: Pick<ReturnType<typeof world>, "db" | "deps" | "log" | "clock"> & { readonly access?: EditorAccess }, principal: Principal, mark?: string) {
  if (principal.kind !== "human") throw new Error("本人のログインだけを受ける");
  const claims = { sub: principal.cognitoSub, username: "google_acme", originJti: principal.sessionId, authTime: w.clock.epochMs() / 1000 };
  const developerConnection = createDeveloperConnectionReader({ flags: featureFlagsOf(w.db, w.clock, w.log), ...(w.access === undefined ? {} : { editors: w.access }), log: w.log }, w.db, w.clock);
  const readers = { developerConnection, loginState: async () => ({ binding: { userId: principal.userId, boundAuthTime: principal.boundAuthTime }, revocation: null }), connectedSession: createConnectedSessionReader(w.db) } as Partial<AuthReaders> as AuthReaders;
  const auth = { cognito: async () => ({ ok: true, value: claims }), webhookSecret: null, clock: w.clock, readers } as unknown as ApiDeps["auth"];
  return callerOf(createApiHandler({ ...w.deps, auth, log: () => w.log }), { authorization: "Bearer a.b.c", ...(mark === undefined ? {} : { [AGENT_CONNECTION_HEADER]: mark }) });
}

/**
 * SES に本物の証明を発行し、その token を付けて HTTP の入口から呼ぶ。冪等の鍵は、要る操作にだけ足す。
 * unmarked は、missionClosed の印を外して動かす操作
 */
export async function issued(w: Pick<ReturnType<typeof world>, "db" | "deps" | "now" | "log" | "clock">, { unmarked }: { readonly unmarked?: string } = {}) {
  const key = await createOpeningKey("mission-token");
  const machine = await readMachine(w.db, OWNER, MCH);
  const made = await issueMissionToken(w.db, machine!, { session_id: SES, generation: 1, public_key: key.publicKey }, w.now.ms);
  if (!made.ok) throw new Error(made.refusal);
  await writeAtomically(w.db, made.writes);
  const { token } = missionTokenPlain.parse(JSON.parse(await key.open(made.sealed)));
  const handler = createApiHandler({
    ...w.deps,
    operations: OPERATIONS.map((op) => (op.name === unmarked ? { ...op, missionClosed: null } : op)),
    auth: { cognito: null, webhookSecret: null, clock: w.clock, readers: { mission: createMissionReader(w.db) } as AuthReaders },
    log: () => w.log,
  });
  return callerOf(handler, { authorization: `Bearer ${token}` });
}
