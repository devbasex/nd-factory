import { readFileSync } from "node:fs";
import { candidateOf } from "@nd-factory/contracts/secret-sources";
import { connectionSignatureText } from "@nd-factory/contracts/browser-extension";
import { operationByName, OPERATIONS } from "@nd-factory/contracts/operations";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { type MachineRow, registrationCodec } from "@nd-factory/contracts/rows/local";
import type { LocalEnvRow } from "@nd-factory/contracts/rows/local/local-envs";
import { settingsBackupCodec } from "@nd-factory/contracts/rows/local/settings-backups";
import { developerModeCodec, developerModeKey, globalFlagCodec, saasOwnerCodec, saasOwnerKey, saasOwnerMarkCodec } from "@nd-factory/contracts/rows/saas";
import { authorize } from "@nd-factory/core/authorize";
import { EDITOR_LINK_TTL_MS } from "@nd-factory/core/editor-tickets";
import { sealCode, createOpeningKey } from "@nd-factory/core/sealed-code";
import { SUB_PATROLS_KEY } from "@nd-factory/core/sub-patrols";
import { describe, expect, it } from "vitest";
import { browserConnectionsCreate } from "../../src/modules/local/browser-connections.ts";
import { authReportsCreate } from "../../src/modules/local/ndf-auths.ts";
import { ndfSettingReportsCreate } from "../../src/modules/local/ndf-settings.ts";
import { secretScansUpdate } from "../../src/modules/local/secret-scans.ts";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { FLAG_CACHE_MS } from "../../src/modules/saas/flags.ts";
import { AI, AT, DEFINITION, DEV, DOCKER, INV, issued, ME, missionSession, ORIGIN, QUESTION, setupAccount, setupSessions, signedIn, WAIT, WORK, WORKING } from "./mission-world.ts";
import { COMMIT, fakeBackupGithub } from "./settings-backup-github.ts";
import { human, linkGithub, id, INC, MCH, MCH2, MEMBER, OTHER_PRJ, OTHER_TEAM, OUTSIDER, OWNER, PRJ, SES, T0, TEAM, uuid } from "./world.ts";

// 発行した証明で API を HTTP の入口から通し、人に限る操作の全部が、設計の表のとおりに通るか断られるかを確かめる
// （docs/nd-factory/mission-freedom.md の「人に限る操作を 1 つずつ見た結果」）。案にする操作の案は setting-plans-human.test.ts が見る

type Account = ReturnType<typeof setupAccount>;
type Sessions = Awaited<ReturnType<typeof setupSessions>>;
type Row<W> = readonly [operation: string, item: object | ((w: W) => object | Promise<object>)];
const itemOf = async <W>(item: Row<W>[1], w: W): Promise<object> => (typeof item === "function" ? await item(w) : item);
const base = { schema_version: 1, version: 1, incarnation: INC } as const;

// 期待は、人が読む操作の表から引く
const TABLE = readFileSync(new URL("../../../../packages/contracts/test/fixtures/operations-table.md", import.meta.url), "utf8");
const CLOSED_PATHS = new Map([...TABLE.matchAll(/^\| `([a-z_.]+)` \| (?:閉じる|要素ごと) \| `([^`]+)` \|$/gm)].map((m) => [m[1]!, m[2]!]));

// 利用者・チーム・プロジェクト・マシン・シークレット・運用
const github = {
  clientId: "acme-client",
  slug: "acme-app",
  exchangeCode: async () => "example-user-token",
  installationsOfUser: async () => [{ installation_id: 1001, account: "acme", selection: "all", repositories: [{ repository_id: 2001, name: "acme/Web" }] }],
} as unknown as GithubApp;
const made = async (w: Account | Sessions, operation: string, item: object, field: string) => (await w.call(AI, operation, item)).item[field];
const chromeOf = async (w: Account) => ({ local_browser_id: await made(w, "local_browsers.create", { name: "macOS の Chrome", os: "macos", public_key: `B${"1".repeat(86)}` }, "local_browser_id") });
const slackUrl = ["https://hooks.slack.com", "services", "TACME", "BACME", "acme".repeat(5)].join("/");
const targetOf = async (w: Account) => ({ destination_id: await made(w, "notification_targets.create", { kind: "slack", webhook_url: slackUrl }, "destination_id") });
const flowOf = async (w: Account) => ({ team_id: TEAM, state: await made(w, "github_installations.start", { team_id: TEAM }, "state") });
const secret = { holder: "user", name: "NPM_TOKEN", kind: "env", delivery: "always", description: "社内のレジストリ", project_ids: [PRJ] };
const secretOf = async (w: Account) => ({ holder: "user", secret_id: await made(w, "secrets.create", { ...secret, value: "example-value" }, "secret_id") });
const REG = id("mch", 0x40);

const ACCOUNT_ROWS: readonly Row<Account>[] = [
  ["logins.delete", { idp: "github", subject: "acme-github", bound_auth_time: AT }],
  ["allowed_domains.create", { domain: "docs.example.com" }],
  ["local_browsers.create", { name: "macOS の Chrome", os: "macos", public_key: `B${"1".repeat(86)}` }],
  ["local_browsers.update", async (w) => ({ ...(await chromeOf(w)), version: 1, name: "acme の Chrome" })],
  ["local_browsers.report", async (w) => ({ ...(await chromeOf(w)), state: "ready" })],
  ["local_browsers.delete", chromeOf],
  ["teams.create", { name: "acme-new" }],
  ["seats.update", { team_id: TEAM, user_id: MEMBER, version: 1, role: "owner" }],
  ["seats.delete", { team_id: TEAM, user_id: MEMBER, version: 1 }],
  ["seats.leave", (w) => (w.seat(TEAM, MEMBER, "owner"), { team_id: TEAM })],
  ["invitations.accept", { team_id: OTHER_TEAM, invitation_id: INV }],
  ["invitations.delete", { team_id: TEAM, invitation_id: INV }],
  ["projects.update", { project_id: PRJ, name: "acme-renamed", version: 1 }],
  ["cloud_federations.update", { project_id: PRJ, version: 1, cloud: "aws", role_arn: "arn:aws:iam::123456789012:role/acme-deploy", delivery: "always" }],
  ["github_installations.start", { team_id: TEAM }],
  ["github_installations.verify", async (w) => ({ ...(await flowOf(w)), code: "example-code" })],
  [
    "github_installations.link",
    async (w) => {
      const flow = await flowOf(w);
      await w.call(AI, "github_installations.verify", { ...flow, code: "example-code" });
      return { ...flow, installation_id: 1001, repository_ids: [2001] };
    },
  ],
  ["notification_targets.create", { kind: "slack", webhook_url: slackUrl }],
  ["notification_targets.update", async (w) => ({ ...(await targetOf(w)), show_details: true })],
  ["notification_targets.delete", targetOf],
  ["machines.create", { name: "acme-new", fingerprint: "SHA256:acme-fingerprint-0123456789abcdef" }],
  ["machine_teams.update", { machine_id: MCH, team_id: TEAM, use: "on" }],
  ["machine_concurrency.update", { machine_id: MCH, container: 2, machine: 4 }],
  ["machine_runtime.update", { machine_id: MCH }],
  ["machine_auto_update.update", { machine_id: MCH, enabled: false }],
  ["machine_session_carry.update", { machine_id: MCH, enabled: true }],
  ["machine_stops.create", { machine_id: MCH, force: false }],
  [
    "machine_starts.create",
    (w) => {
      const mark = { kind: "rest", generation: 7, stopped_at: AT, from: "front", sessions: [SES], phase: "stopped", left: [] } as const;
      w.table.seed("local", { ...w.machine()!, stop: { mark, progress: null, received_at: AT } });
      return { machine_id: MCH, generation: 7 };
    },
  ],
  ["machine_registrations.create", {}],
  [
    "machine_registrations.confirm_code",
    (w) => {
      w.table.seed("local", writeRow(registrationCodec, { ...base, user_id: OWNER, machine_id: REG, code_sha256: "a".repeat(64), confirm_sha256: "b".repeat(64), state: "found", failed_attempts: 0, expires_at: new Date(T0 + 60_000).toISOString(), created_at: AT, expire_at: T0 / 1000 + 3600 }));
      return { machine_id: REG };
    },
  ],
  ["secrets.create", { ...secret, value: "example-value" }],
  ["secrets.update", async (w) => ({ ...(await secretOf(w)), description: "社内のレジストリ", project_ids: [PRJ], delivery: "ask", version: 1 })],
  ["secrets.delete", async (w) => ({ ...(await secretOf(w)), version: 1 })],
  ["secret_checks.create", async (w) => ({ project_id: PRJ, secret_id: await made(w, "secrets.create", { ...secret, tool: "npm", value: "example-value" }, "secret_id") })],
  ["secret_scans.create", { machine_id: MCH }],
  [
    "secret_transfers.create",
    async (w) => {
      const scan_id = (await made(w, "secret_scans.create", { machine_id: MCH }, "scan_id")) as `scn_${string}`;
      await secretScansUpdate(w.db, MCH, { scans: [{ scan_id, candidates: [candidateOf({ name: "ACME_API_TOKEN", kind: "env", location: "~/.zshrc", bytes: null, reason: "secret_suffix" })] }] }, w.now.ms);
      return { machine_id: MCH, scan_id, entries: [{ candidate: 0, holder: "user", team_id: null, name: "ACME_API_TOKEN", project_ids: [PRJ], delivery: "ask", replace: false, description: "acme の API の読み取り" }] };
    },
  ],
  ["saas_flags.update", { name: "session_move", level: "global", value: "off", version: 1 }],
  [
    "connector_limits.update",
    (w) => {
      for (const name of ["connectors", "connectors.notion"]) w.table.seed("saas", writeRow(globalFlagCodec, { ...base, name, on: true, updated_at: AT }));
      return { team_id: TEAM, connector: "notion", limit: "stopped", version: null };
    },
  ],
  ["saas_owners.add", { user_id: MEMBER }],
  ["saas_owners.remove", async (w) => (await w.call(AI, "saas_owners.add", { user_id: MEMBER }), { user_id: MEMBER })],
];

// セッション・手元の Chrome・開発コンテナ・NDF の設定・設定の控え
const on = (session_id: string, over: object = {}) => ({ machine_id: MCH, session_id, ...over });
const change = { machine_id: MCH, scope: "pc", key: DEFINITION.key, value: "3", expected: null };
const login = (w: Sessions) => made(w, "ndf_auth_logins.create", { machine_id: MCH, kind: "claude", name: "main" }, "login_id") as Promise<`lgn_${string}`>;
const editorOf = async (w: Sessions, session_id: string) => String((await w.read(ME, "session_editors.open", on(session_id))).item["editor_id"]);
const talk = { machine_id: MCH, container_id: DEV, session_id: "organizer-1", question_id: null, answers: ["#12 を次に流してください"] };

/** 拡張機能の代わりに署名し、AI が頼んだ接続をつなぐ要素を作る */
async function connectionOf(w: Sessions, session: string = SES): Promise<{ readonly target: object; readonly open: object }> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const public_key = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url");
  const local_browser_id = await made(w, "local_browsers.create", { name: "macOS の Chrome", os: "macos", public_key }, "local_browser_id");
  const machine = w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` }) as unknown as MachineRow;
  const asked = await browserConnectionsCreate({ flags: { isOn: async () => true }, editors: w.access }, w.db, machine, { session_id: session as typeof SES, generation: 1, purpose: "目的の文の見本", origins: ["https://staging.example.com"] }, w.clock);
  if (!asked.ok) throw new Error(asked.reason);
  await w.db.transactWrite(asked.writes);
  const target = on(session, { connection_id: asked.connectionId });
  const challenge = String((await w.read(ME, "browser_connections.list", on(session))).items[0]?.["challenge"]);
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(connectionSignatureText(ORIGIN, asked.connectionId, challenge)));
  return { target, open: { ...target, local_browser_id, challenge, signature: Buffer.from(signature).toString("base64url") } };
}
async function connected(w: Sessions, session: string = SES): Promise<object> {
  const { target, open } = await connectionOf(w, session);
  expect(await w.read(ME, "browser_connections.open", open)).toMatchObject({ ok: true });
  return target;
}
/** AI が頼んだ接続に、フロントを開いている Chrome を選ぶ要素 */
async function choiceOf(w: Sessions): Promise<{ readonly connection_id: string; readonly local_browser_id: string }> {
  const { target, open } = await connectionOf(w);
  const { local_browser_id } = open as { readonly local_browser_id: string };
  await w.read(ME, "local_browsers.report", { local_browser_id, state: "ready" });
  return { ...target, local_browser_id } as { readonly connection_id: string; readonly local_browser_id: string };
}
/** 止めた控え。選べるのは、本人に見せたコミットだけ */
const stoppedBackup = (w: Sessions) => {
  w.table.seed("local", writeRow(settingsBackupCodec, { ...base, user_id: OWNER, project_id: WORK, server_id: uuid(0x55), state: "stopped", digest: "e".repeat(64), commit: "d".repeat(40), pull_number: 8, checked_at: AT, handed: null, updated_at: AT }));
  return { project_id: WORK, commit: COMMIT };
};

/** トグルを On にして検証環境を 1 つ置き、それを指す要素を返す */
const localEnvIn = (state: LocalEnvRow["state"]) => (w: Sessions) => {
  w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "local_environment", on: true, updated_at: AT }));
  return w.localEnv({ state });
};

const SESSION_ROWS: readonly Row<Sessions>[] = [
  // 移しを始めると、そのプロジェクトのセッションには証明を発行しない。ミッションのセッションが ndf-home で動く、こちらの支度で見る
  [
    "project_transfers.delete",
    async (w) => {
      w.seat(OTHER_TEAM, OWNER, "owner");
      const { item } = await w.call(human(OWNER), "project_transfers.create", { project_id: PRJ, to_team_id: OTHER_TEAM, version: 1 });
      const [transfer] = (await w.read(AI, "project_transfers.list", { team_id: OTHER_TEAM })).items;
      return { project_id: PRJ, transfer_id: item["transfer_id"], version: transfer?.["version"] };
    },
  ],
  ["settings_backups.complete_import", stoppedBackup],
  ["settings_backups.overwrite", stoppedBackup],
  ["session_containers.create", { project_id: PRJ, machine_id: MCH, repository: "acme/web" }],
  ["session_containers.stop", on(DEV)],
  ["session_containers.resume", (w) => (w.session({ session_id: DEV, short_id: 2, state: "stopped" }), on(DEV))],
  ["session_containers.restart", on(DEV)],
  ["session_containers.rename", on(DEV, { name: "直し" })],
  ["session_containers.delete", on(DEV)],
  ["session_runs.continue", on(DEV, { issue: 567, updated_at: AT })],
  ["session_runs.dismiss", on(DEV, { issue: 567, updated_at: AT })],
  ["session_queue_items.dismiss", on(DEV, { repo: "web", name: "patch", reason: "衝突した" })],
  ["session_queue_order.update", on(DEV, { repo: "web", names: ["#12", "#11"] })],
  ["session_queue_issues.add", (w) => (linkGithub(w.table), on(DEV, { github: "acme/web", tracker: "github", number: 21, how: { kind: "plan", before: null } }))],
  ["session_context_extensions.answer", on(DEV, { wait_id: WAIT, answer: "extend" })],
  ["consultations.create", { project_id: WORK, machine_id: MCH, web: false }],
  ["local_inputs.create", talk],
  ["local_input_images.create", { machine_id: MCH, container_id: DEV, session_id: "organizer-1", images: [{ type: "image/png", bytes: 1_234, sha256: "a".repeat(64) }] }],
  ["local_inputs.interrupt", { machine_id: MCH, container_id: DEV, session_id: "organizer-1" }],
  ["local_inputs.withdraw", async (w) => ({ machine_id: MCH, input_id: await made(w, "local_inputs.create", talk, "input_id") })],
  ["session_editors.open", on(SES)],
  ["session_editors.extend", async (w) => on(SES, { editor_id: await editorOf(w, SES) })],
  ["session_editors.close", async (w) => on(SES, { editor_id: await editorOf(w, SES) })],
  ["browser_connections.open", async (w) => (await connectionOf(w)).open],
  ["browser_connections.extend", connected],
  ["browser_connections.close", async (w) => ({ ...(await connected(w)), reason: "page" })],
  ["dev_containers.update", { machine_id: MCH, docker_container_id: DOCKER, show: true }],
  ["local_envs.start", localEnvIn("stopped")],
  ["local_envs.stop", localEnvIn("running")],
  ["ndf_auths.update", { machine_id: MCH, kind: "claude", name: "sub", unused: true }],
  ["ndf_auths.delete", { machine_id: MCH, kind: "claude", name: "main" }],
  ["ndf_auth_logins.create", { machine_id: MCH, kind: "claude", name: "main" }],
  ["ndf_auth_logins.cancel", async (w) => ({ machine_id: MCH, login_id: await login(w) })],
  [
    "ndf_auth_logins.code",
    async (w) => {
      const login_id = await login(w);
      const { publicKey } = await createOpeningKey();
      await authReportsCreate(w.db, MCH, { reports: [{ login_id, kind: "waiting", url: "https://claude.example.com/oauth", user_code: null, public_key: publicKey }] }, w.now.ms);
      return { machine_id: MCH, login_id, sealed: await sealCode(publicKey, "example-code") };
    },
  ],
  ["ndf_setting_changes.create", change],
  ["ndf_setting_changes.withdraw", async (w) => ({ machine_id: MCH, change_id: await made(w, "ndf_setting_changes.create", change, "change_id") })],
  ["ndf_setting_pulls.create", { project_id: PRJ, machine_id: MCH, place: DEV, changes: [{ key: DEFINITION.key, value: "3", expected: null }] }],
  [
    "sub_patrols.update",
    async (w) => {
      const definitions = [DEFINITION, { ...DEFINITION, key: SUB_PATROLS_KEY, scopes: ["repo"] }];
      const values = [{ key: SUB_PATROLS_KEY, scope: "default", value: "null", path: null, merged: [], unused: [] }];
      for (const place of ["pc", DEV]) await ndfSettingReportsCreate(w.db, { machine_id: MCH, places: [] }, { reading: { place, ndf_version: "12.20.2", definitions_digest: "c".repeat(64), problem: null, values, unknown: [], read_at: AT }, definitions }, w.now.ms);
      return { project_id: PRJ, repository: "acme/api", value: { mode: "none" }, expected: { mode: "unset" } };
    },
  ],
  ["session_secrets.give", async (w) => on(DEV, { secret_ids: [await w.secret({ holder: "project", project_id: PRJ })] })],
];

// 開くが、本人にもまだ処理の無い操作
const UNBUILT = ["connections.complete", "connector_apps.create", "connector_apps.update", "connector_apps.delete", "delegations.create", "delegations.revoke", "spend_caps.update", "organizers.create", "organizers.close", "organizers.resume"];
// 開くが、証明が取り消すサインインを持たないので 409 になる操作
const SIGN_OUT = "sessions.delete";

const PLAN = `spl_${uuid(0x70)}`;
const REQUEST = uuid(0x71);
const HAND = { project_id: PRJ, repository: "acme/web", private: true, texts: { issues: [{ title: "題", body: "本文" }], mvv: null } };
const CLOUD_SETUP = { project_id: PRJ, cloud: "gcp", setup_id: `cst_${uuid(0x4208)}` };
const CLOSED_ROWS: readonly Row<Sessions>[] = [
  ["approvals.answer", { approval_id: `apr_${uuid(0x72)}`, version: 1, material_digest: "a".repeat(64), answer: "approved" }],
  ["sessions.create", {}],
  ["login_links.create", { idp: "github" }],
  ["logins.create", { link_id: uuid(1) }],
  ["projects.create", { team_id: TEAM, name: "acme-new", primary_repository: "acme/new" }],
  ["project_transfers.create", { project_id: PRJ, to_team_id: OTHER_TEAM, version: 1 }],
  ["project_transfers.accept", { transfer_id: `trf_${uuid(0x73)}`, team_id: TEAM, version: 1 }],
  ["projects.archive", { project_id: PRJ, version: 1 }],
  ["invitations.create", { team_id: TEAM, email: "dev@example.com", role: "member" }],
  ["shared_document_places.update", { project_id: PRJ, github_repo: "acme/docs", version: 1 }],
  ["work_repositories.create", { team_id: TEAM, github_repo: "acme/ndf-home" }],
  ["work_repositories.update", { project_id: WORK, repo_id: id("repo", 0x20), github_repo: "acme/home-next" }],
  ["work_repositories.delete", { project_id: WORK, repo_id: id("repo", 0x20) }],
  ["users.delete", { version: 1 }],
  ["teams.delete", { team_id: TEAM, version: 1 }],
  ["machines.delete", { machine_id: MCH2, removal_kind: "no_longer_used" }],
  ["cloud_setups.create", { project_id: PRJ, cloud: "gcp", machine_id: MCH }],
  ["cloud_setups.code", { ...CLOUD_SETUP, sealed: { epk: "A".repeat(87), iv: "A".repeat(16), data: "A".repeat(40) } }],
  ["cloud_setups.target", { ...CLOUD_SETUP, target_id: "acme-project", role: null }],
  ["cloud_setups.confirm", { ...CLOUD_SETUP, revision: 1, candidate: null }],
  ["cloud_setups.cancel", CLOUD_SETUP],
  ["secret_values.get", { holder: "user", secret_id: `sec_${uuid(0x3854)}` }],
  ["secret_shares.create", { project_id: PRJ, name: "ACME_API_KEY", to_project_id: OTHER_PRJ }],
  ["secret_shares.delete", { side: "to", project_id: PRJ, secret_id: `sec_${uuid(0x3854)}` }],
  ["account_groups.create", { name: "取引先 B" }],
  ["account_groups.update", { account_group: "default", name: "取引先 A" }],
  ["account_groups.delete", { account_group: `acg_${uuid(0x76)}` }],
  ["machine_detaches.create", { machine_id: MCH2, removal_kind: "compromised" }],
  ["session_containers.pause", on(DEV)],
  ["session_containers.unpause", on(DEV)],
  ["session_containers.delete", on(DEV, { confirmed: WORKING })],
  ["session_editors.open", on(DEV)],
  ["session_editors.close", async (w) => on(DEV, { editor_id: await editorOf(w, DEV) })],
  ["session_editors.extend", async (w) => on(DEV, { editor_id: await editorOf(w, DEV) })],
  ["local_inputs.create", { ...talk, question_id: QUESTION, answers: ["承認する"] }],
  ["saas_developer_modes.update", { project_id: PRJ, on: true }],
  ["browser_connections.choose", choiceOf],
  ["acceptance_tests.start", on(DEV, { github: "acme/web", test_id: "t-1", kind: "test", actual: { device: "pc", os: "macos", browser: "Chrome" }, substituted: false, local_browser_id: null })],
  ["consultations.push", on(DEV, { commit: "a".repeat(40) })],
  ["consultations.hand", on(DEV, HAND)],
  ["github_requests.answer", on(DEV, { request_id: REQUEST, decision: "deny", read: null })],
  ["github_requests.dismiss", on(DEV, { request_id: REQUEST })],
  ["local_envs.open", localEnvIn("running")],
  ["local_envs.serve", localEnvIn("running")],
  ["local_envs.remove", localEnvIn("running")],
  ["machine_status.open", { machine_id: MCH }],
  ["machine_status.close", { machine_id: MCH, editor_id: `edt_${uuid(0x7b)}` }],
  ["mfa_methods.list", {}],
  ["mfa_challenges.create", { purpose: "confirm_passkey" }],
  ["mfa_methods.create", { kind: "totp", challenge_id: `mfc_${uuid(0x78)}`, name: "認証アプリ", code: "123456" }],
  ["mfa_methods.update", { method_id: `mfa_${uuid(0x79)}`, name: "Mac の Chrome" }],
  ["mfa_methods.delete", { method_id: `mfa_${uuid(0x79)}` }],
  ["mfa_recovery_codes.create", {}],
  ["mfa_confirmations.create", { kind: "totp", code: "123456" }],
  ["mfa_recoveries.create", { code: "EXAMPLECODE00000" }],
  ["mfa_phone_requests.create", { operation: "mfa_methods.delete", os: "macos", browser: "Chrome" }],
  ["mfa_phone_requests.list", {}],
  ["mfa_phone_requests.delete", { request_id: `mfp_${uuid(0x7c)}` }],
  ["mfa_phone_answers.create", { kind: "refuse", request_id: `mfp_${uuid(0x7c)}` }],
  ["connections.login", { connector: "notion", cookies: [] }],
  ["connection_tools.list", { connection_id: `cnn_${uuid(0x7a)}` }],
  ["connection_tools.accept", { connection_id: `cnn_${uuid(0x7a)}`, tools: [{ name: "search", digest: "a".repeat(64) }] }],
  ["connector_apps.create", { team_id: TEAM, connector: "figma", client_id: "acme-client", client_secret: "acme-secret", company_domains: ["example.com"] }],
  ["connector_companies.update", { team_id: TEAM, company_domains: ["example.com"], google_cloud_projects: [], aws_accounts: [], version: null }],
  ["connector_confirmations.answer", { confirmation_id: `cnf_${uuid(0x77)}`, answer: "approve" }],
  ["connector_auth_requests.decline", { request_id: `car_${uuid(0x77)}` }],
  ["session_terminals.open", on(DEV)],
  ["session_terminals.close", on(DEV, { terminal_id: `trm_${uuid(0x75)}` })],
  ["session_messages.dismiss", { machine_id: MCH, input_id: `inp_${uuid(0x74)}` }],
  ["setting_plans.apply", { plan_id: PLAN, index: 0, change: { kind: "team_delete", team_id: TEAM } }],
  ["setting_plans.import", { commit: "a".repeat(40), items: [{ file: "account", index: 0 }] }],
  ["setting_changes.revert", { change_id: `scg_${uuid(0x73)}` }],
  ["development_confirmations.create", { digest: "a".repeat(64), repository_id: null, project_id: null }],
];

// 断るかを要素ごとに決める操作と、要求の全体で決める操作の代表。つないだタブの印は AI の主体に替わるだけで、操作ごとの判定は発行した証明と同じ所を通る
const REPRESENTATIVE_ROWS = CLOSED_ROWS.filter(([operation]) => operationByName(operation)!.missionClosed!.when === "per_item" || operation === "machine_detaches.create");

const namesOf = (rows: readonly Row<never>[]) => rows.map(([name]) => name);
const uploads = { uploadTarget: async (key: string) => ({ url: "https://example.com/images", fields: { key } }) } as never;
const sessions = () => setupSessions({ github: fakeBackupGithub(() => ({ ndf_user: [] })), images: uploads });
/** コネクタの相手と鍵を持たない世界には、つなぐ処理とアプリを登録する処理が無い。シークレットの値の表示は、別の関数が受ける。断りは処理の前に決まるので、呼ばれたら落ちるものを置く */
const withRefusedHandler = (w: Sessions, operation: string) => {
  if (["connections.login", "connector_apps.create", "secret_values.get"].includes(operation)) Object.assign(w.deps, { handlers: { ...w.deps.handlers, [operation]: () => Promise.reject(new Error("呼ばれた")) } });
};
/** 操作の記録と冪等の鍵のほかの、全部の行 */
const state = (w: Sessions) => JSON.stringify((["users", "teams", "projects", "local", "saas", "decisions"] as const).map((table) => w.table.rows(table as "local")));

describe("発行した証明で、操作の表のとおりに通るか断られる", () => {
  it("この表は、人に限る操作の全部を持つ", () => {
    const humanOnly = OPERATIONS.filter((op) => op.humanOnly !== "never").map((op) => op.name);
    const open = [...namesOf(ACCOUNT_ROWS), ...namesOf(SESSION_ROWS), ...UNBUILT, SIGN_OUT];
    expect([...new Set([...open, ...namesOf(CLOSED_ROWS)])].toSorted()).toEqual(humanOnly.toSorted());
    expect(namesOf(CLOSED_ROWS).toSorted()).toEqual([...CLOSED_PATHS.keys()].toSorted());
  });

  it.each(ACCOUNT_ROWS)("開く %s は通る", async (operation, item) => {
    const w = setupAccount({ github });
    missionSession(w);
    const body = await itemOf(item, w);
    expect(await (await issued(w))(operation, body)).toMatchObject({ status: 200, item: expect.any(Object) });
  });

  it.each(SESSION_ROWS)("開く %s は通る", async (operation, item) => {
    const w = await sessions();
    const body = await itemOf(item, w);
    expect(await (await issued(w))(operation, body)).toMatchObject({ status: 200, item: expect.any(Object) });
  });

  it("サインアウトは断らないが、取り消すサインインが無いので 409 になる", async () => {
    expect(await (await issued(await sessions()))(SIGN_OUT, {})).toEqual({ status: 409, reason: "state_mismatch" });
  });

  it.each(UNBUILT)("処理のまだ無い %s は、認可では本人と同じに断らない", async (operation) => {
    const { deps } = await sessions();
    const op = operationByName(operation)!;
    expect(deps.handlers).not.toHaveProperty([operation]);
    expect(await authorize(AI, op, [{}], deps.scope)).toEqual(await authorize(ME, op, [{}], deps.scope));
  });

  it.each(CLOSED_ROWS)("閉じる %s は 403 で、本人が押すページの URL が付き、何も変わらない", async (operation, item) => {
    const w = await sessions();
    withRefusedHandler(w, operation);
    const body = (await itemOf(item, w)) as Record<string, unknown>;
    const ai = await issued(w);
    const before = state(w);
    const path = CLOSED_PATHS.get(operation)!.replace(/\{([a-z_]+)\}/g, (_, field: string) => String(body[field]));
    expect(await ai(operation, body)).toEqual({ status: 403, reason: "human_only", url: `${ORIGIN}${path}` });
    expect(state(w)).toBe(before);
  });
});

const DIGEST = "a".repeat(64);
const waiting = async (step: string, gate: string) => {
  const w = await sessions();
  const material = { summary: "", design_review: null, diff: null, merge: null, unknown_fields: [], truncated: [] };
  expect(await w.requestApproval({ container_id: DEV, repository: "acme/web", issue: 12, pr: 80, step, what: "確かめ", digest: DIGEST, material })).toBe("recorded");
  const list = async () => (await w.read(ME, "approvals.list", { state: "waiting" })).items;
  const [row] = await list();
  expect(row).toMatchObject({ gate });
  return { w, list, answer: { approval_id: String(row?.["approval_id"]), version: row?.["version"], material_digest: DIGEST, answer: "approved" } };
};
const KINDS = [
  ["リリース", "release", "release"],
  ["要求", "approve_requirement", "requirement"],
  ["取り返しのつかない操作", "approve_rollout", "other"],
] as const;

describe("発行した証明で、承認に答える", () => {
  it.each(KINDS)("%s の承認は 403 で、その承認を開く URL が付き、待ちのまま残る", async (_what, step, gate) => {
    const { w, list, answer } = await waiting(step, gate);
    expect(await (await issued(w))("approvals.answer", answer)).toEqual({ status: 403, reason: "human_only", url: `${ORIGIN}/approvals?item=approval:${answer.approval_id}` });
    expect(await list()).toHaveLength(1);
  });

  it.each(KINDS)("%s の承認を断っているのは missionClosed の印だけで、外すと答えが通ってしまう", async (_what, step, gate) => {
    const { w, list, answer } = await waiting(step, gate);
    expect(await (await issued(w, { unmarked: "approvals.answer" }))("approvals.answer", answer)).toMatchObject({ status: 200, item: { state: "answered" } });
    expect(await list()).toEqual([]);
  });
});

describe("手元の Chrome のつないだタブの印を付けて、本人のログインで呼ぶ", () => {
  const connectionId = async (w: Sessions, session: string = SES) => String(((await connected(w, session)) as Record<string, unknown>)["connection_id"]);

  it.each(KINDS)("%s の承認は、印があると 403 で待ちのまま残り、印の無い要求では、つないでいる間も通る", async (_what, step, gate) => {
    const { w, list, answer } = await waiting(step, gate);
    const mark = await connectionId(w);
    expect(await signedIn(w, ME, mark)("approvals.answer", answer)).toEqual({ status: 403, reason: "human_only", url: `${ORIGIN}/approvals?item=approval:${answer.approval_id}` });
    expect(await list()).toHaveLength(1);
    expect(await signedIn(w, ME)("approvals.answer", answer)).toMatchObject({ status: 200, item: { state: "answered" } });
  });

  it("開発のセッションの接続でも、承認は 403 で待ちのまま残る", async () => {
    const { w, list, answer } = await waiting("release", "release");
    expect(await signedIn(w, ME, await connectionId(w, DEV))("approvals.answer", answer)).toMatchObject({ status: 403, reason: "human_only" });
    expect(await list()).toHaveLength(1);
  });

  it.each(REPRESENTATIVE_ROWS)("閉じる %s は、ミッションの証明と同じ 403 で、何も変わらない", async (operation, item) => {
    const w = await sessions();
    withRefusedHandler(w, operation);
    const mark = await connectionId(w);
    const body = await itemOf(item, w);
    const before = state(w);
    expect(await signedIn(w, ME, mark)(operation, body)).toMatchObject({ status: 403, reason: "human_only" });
    expect(state(w)).toBe(before);
  });

  it("閉じない操作は通り、記録の主体は、つないだセッションの AI になる", async () => {
    const w = await sessions();
    expect(await signedIn(w, ME, await connectionId(w))("teams.create", { name: "acme-new" })).toMatchObject({ status: 200 });
    expect(w.table.rows("audit").at(-1)?.["actor"]).toEqual({ kind: "mission", user_id: OWNER, session_id: SES });
  });

  it("別のセッションへ送る文には、つないだセッションの AI からの文の印が付く", async () => {
    const w = await sessions();
    expect(await signedIn(w, ME, await connectionId(w))("local_inputs.create", talk)).toMatchObject({ status: 200 });
    expect((await w.inputs()).at(-1)).toMatchObject({ origin: "session_message", from_session: { session_id: SES } });
  });

  it.each(["", "acme", `bcn_${uuid(0x77)}`])("接続を引けない印（%s）でも本人として扱わず、セッションの分からない AI として記録する", async (mark) => {
    const w = await sessions();
    const call = signedIn(w, ME, mark);
    expect(await call("setting_plans.apply", { plan_id: PLAN, index: 0, change: { kind: "team_delete", team_id: TEAM } })).toMatchObject({ status: 403, reason: "human_only" });
    expect(w.table.rows("audit").at(-1)?.["actor"]).toEqual({ kind: "mission", user_id: OWNER });
    // 送り元の分からない文は、印の無い文として残さずに断る
    const before = state(w);
    expect(await call("local_inputs.create", talk)).toMatchObject({ reason: expect.any(String) });
    expect(state(w)).toBe(before);
  });
});

describe("開発者モードの接続の印を付けて、本人のログインで呼ぶ", () => {
  type Developed = { readonly session?: string; readonly on?: boolean };
  /** OWNER が PRJ に開発者モードを入れてから、セッションをつなぐ */
  const developed = async (w: Sessions, { session = DEV, on = true }: Developed = {}) => {
    for (const user_id of [OWNER, MEMBER]) w.table.seed("saas", writeRow(saasOwnerCodec, { ...base, user_id, added_at: AT }));
    w.table.seed("saas", writeRow(saasOwnerMarkCodec, { ...base, owners: 2, assigned_at: AT }));
    for (const project_id of [PRJ, WORK]) w.table.seed("saas", writeRow(developerModeCodec, { ...base, user_id: OWNER, project_id, added_at: AT }));
    const target = (await connected(w, session)) as { readonly connection_id: string };
    const row = w.table.rows("local").find((found) => found["connection_id"] === target.connection_id)!;
    expect(row["developer_mode"]).toBe(true);
    w.table.seed("saas", writeRow(globalFlagCodec, { ...base, name: "local_browser", on, updated_at: AT }));
    w.now.ms += FLAG_CACHE_MS;
    return { target, mark: target.connection_id, row };
  };
  const lastAudit = (w: Sessions, operation?: string) => w.table.rows("audit").findLast((row) => operation === undefined || row["operation"] === operation)!;
  // 読むだけの要求は記録に残らないので、印の無い要求は書く操作で送る
  const unmarked = (w: Sessions, who = ME) => signedIn(w, who)("teams.create", { name: "acme-new" });
  const OTHER_SIGN_IN = { ...ME, sessionId: "session-2" } as typeof ME;

  it.each(KINDS)("%s の承認に答えられ、記録と承認の履歴に、接続の AI の操作の印が残る", async (_what, step, gate) => {
    const { w, list, answer } = await waiting(step, gate);
    const { mark } = await developed(w);
    expect(await signedIn(w, ME, mark)("approvals.answer", answer)).toMatchObject({ status: 200, item: { state: "answered" } });
    expect(await list()).toEqual([]);
    expect(lastAudit(w, "approvals.answer")).toMatchObject({ actor: { kind: "mission", user_id: OWNER, session_id: DEV }, developer_mode: { kind: "agent", connection_id: mark } });
    const records = async (who: typeof ME) => (await w.read(who, "audit_records.list", { team_id: TEAM })).items.filter((row) => row["operation"] === "approvals.answer");
    const history = async (who: typeof ME) => (await w.read(who, "approvals.get", { approval_id: answer.approval_id })).item["answer"];
    expect(await records(ME)).toMatchObject([{ actor: { kind: "mission" }, developer_mode: "agent" }]);
    expect(await history(ME)).toMatchObject({ word: "approved", developer_mode: "agent" });
    // 開発者モードがあることを、同じチームのほかの人へ伝えない
    w.seat(TEAM, MEMBER, "owner");
    expect(await records(human(MEMBER) as typeof ME)).toMatchObject([{ actor: { kind: "mission" }, developer_mode: null }]);
    expect(await history(human(MEMBER) as typeof ME)).toMatchObject({ word: "approved", developer_mode: null });
  });

  it.each(REPRESENTATIVE_ROWS)("人に限る %s の答えは、本人の印の無い要求と同じになる", async (operation, item) => {
    const answerTo = async (isMarked: boolean) => {
      const w = await sessions();
      const { mark } = await developed(w);
      const { status, reason } = await signedIn(w, ME, isMarked ? mark : undefined)(operation, await itemOf(item, w));
      return { status, reason };
    };
    const answered = await answerTo(true);
    expect(answered.reason).not.toBe("human_only");
    expect(answered).toEqual(await answerTo(false));
  });

  it.each<[string, object]>([
    ["saas_developer_modes.update", { project_id: PRJ, on: false }],
    ["saas_owners.add", { user_id: OUTSIDER }],
    ["saas_owners.remove", { user_id: MEMBER }],
  ])("%s は、開発者モードの接続でも、ふつうの接続でも 403 で、値が変わらない", async (operation, item) => {
    const w = await sessions();
    const { mark, row } = await developed(w);
    for (const developer_mode of [true, false]) {
      w.table.seed("local", { ...row, developer_mode } as never);
      const before = state(w);
      expect(await signedIn(w, ME, mark)(operation, item)).toMatchObject({ status: 403, reason: "human_only" });
      expect(state(w)).toBe(before);
    }
  });

  type Made = { readonly w: Sessions; readonly row: Record<string, unknown> };
  it.each<[string, Developed, (made: Made) => unknown]>([
    ["ミッションのセッションの接続", { session: SES }, () => {}],
    ["フィーチャートグルが Off", { on: false }, () => {}],
    ["つないだときに開発者モードでなかった", {}, ({ w, row }) => w.table.seed("local", { ...row, developer_mode: false } as never)],
    ["開発者モードの行が無くなった", {}, ({ w }) => Promise.all([PRJ, WORK].map((project_id) => w.db.transactWrite([{ op: "delete", table: "saas", key: developerModeKey({ user_id: OWNER, project_id }), condition: { kind: "exists", path: "pk" } } as never])))],
    ["SaaS オーナーでなくなった", {}, ({ w }) => w.db.transactWrite([{ op: "delete", table: "saas", key: saasOwnerKey({ user_id: OWNER }), condition: { kind: "exists", path: "pk" } } as never])],
    ["接続を閉じた", {}, ({ w, row }) => w.table.seed("local", { ...row, state: "closed", end_reason: "page" } as never)],
    ["接続の期限が過ぎた", {}, ({ w }) => (w.now.ms += EDITOR_LINK_TTL_MS)],
    ["接続の今の状態を読めない", {}, ({ w }) => Object.assign(w.access.store, { editor: async () => Promise.reject(new Error("読めない")) })],
  ])("%s ときは、承認を 403 で断り、どちらの印も残さない", async (_why, options, spoil) => {
    const { w, list, answer } = await waiting("release", "release");
    const { mark, row } = await developed(w, options);
    await spoil({ w, row });
    expect(await signedIn(w, ME, mark)("approvals.answer", answer)).toMatchObject({ status: 403, reason: "human_only" });
    expect(await list()).toHaveLength(1);
    expect(lastAudit(w, "approvals.answer")).not.toHaveProperty("developer_mode");
    await unmarked(w);
    expect(lastAudit(w, "teams.create")).not.toHaveProperty("developer_mode");
  });

  it("印の無い要求は、同じサインインからで、接続が開いている間だけ「接続中」の印が残り、読み出しがそれを返す", async () => {
    const { w, answer } = await waiting("release", "release");
    await unmarked(w);
    expect(lastAudit(w, "teams.create")).not.toHaveProperty("developer_mode");
    const { target } = await developed(w);
    await unmarked(w, OTHER_SIGN_IN);
    expect(lastAudit(w, "teams.create")).not.toHaveProperty("developer_mode");

    expect(await signedIn(w, ME)("approvals.answer", answer)).toMatchObject({ status: 200 });
    expect(lastAudit(w)).toMatchObject({ actor: { kind: "human", user_id: OWNER }, developer_mode: { kind: "connected" } });
    expect((await w.read(ME, "approvals.get", { approval_id: answer.approval_id })).item["answer"]).toMatchObject({ developer_mode: "connected" });
    expect((await w.read(ME, "audit_records.list", { team_id: TEAM })).items.find((row) => row["operation"] === "approvals.answer")).toMatchObject({ actor: { kind: "human" }, developer_mode: "connected" });
    expect(await signedIn(w, ME)("saas_owners.add", { user_id: OUTSIDER })).toMatchObject({ status: 200 });
    // SaaS 管理の監査ログでも、操作した本人にだけ印を返す
    for (const [who, developer_mode] of [[ME, "connected"], [human(MEMBER), null]] as const) {
      expect((await w.read(who, "saas_audit_records.list", {})).items[0]).toMatchObject({ operation: "saas_owners.add", developer_mode });
    }

    await w.read(ME, "browser_connections.close", { ...target, reason: "page" });
    await unmarked(w);
    expect(lastAudit(w, "teams.create")).not.toHaveProperty("developer_mode");
  });

  // 初めの 1 件と、件数の行。item_index の無い行は要約の行で、要求ごとの記録を表す
  const summariesAfter = (w: Awaited<ReturnType<typeof sessions>>, before: number) =>
    w.table.rows("audit").slice(before).filter((row) => row["item_index"] === undefined).map((row) => [row["operation"], (row["actor"] as Record<string, unknown>)["kind"], row["count"] ?? 1]);

  it("つないだタブと接続中の本人の要求は、読み取りも手元の Chrome の状態の報告も、初めの 1 件がすぐ残り、続く分は件数で残る。接続の無い本人の要求は残らない", async () => {
    const w = await sessions();
    const report = { local_browser_id: (await choiceOf(w)).local_browser_id, state: "ready" };
    const send = async (who: typeof ME, mark: string | undefined, times: number) => {
      for (let i = 0; i < times; i += 1) {
        for (const [operation, item] of [["approvals.list", {}], ["local_browsers.report", report]] as const) expect(await signedIn(w, who, mark)(operation, item)).toMatchObject({ status: 200 });
      }
    };
    const both = (kind: string, count: number) => ["approvals.list", "local_browsers.report"].map((operation) => [operation, kind, count]);
    const start = w.table.rows("audit").length;
    await send(ME, undefined, 2);
    expect(summariesAfter(w, start)).toEqual([]);
    const { mark } = await developed(w);
    const before = w.table.rows("audit").length;
    await send(ME, mark, 3);
    await send(ME, undefined, 4);
    await send(OTHER_SIGN_IN, undefined, 2);
    expect(summariesAfter(w, before)).toEqual([...both("mission", 1), ...both("human", 1)]);
    const folded = w.table.rows("audit").length;
    w.now.ms += 60_000;
    // 1 分を過ぎた件数は、だれの要求の終わりにも書く
    await signedIn(w, OTHER_SIGN_IN)("approvals.list", {});
    expect(summariesAfter(w, folded)).toEqual(expect.arrayContaining([...both("mission", 2), ...both("human", 3)]));
    expect(summariesAfter(w, folded)).toHaveLength(4);
  });

  it("開発者モードでないつないだタブの読み取りと状態の報告も件数にまとめ、変えた操作は 1 件ずつ残す", async () => {
    const w = await sessions();
    const mark = String(((await connected(w)) as Record<string, unknown>)["connection_id"]);
    const { local_browser_id } = await choiceOf(w);
    const call = signedIn(w, ME, mark);
    const before = w.table.rows("audit").length;
    for (let i = 0; i < 2; i += 1) {
      await call("approvals.list", {});
      expect(await call("local_browsers.report", { local_browser_id, state: "ready" })).toMatchObject({ status: 200 });
      expect(await call("local_inputs.create", talk)).toMatchObject({ status: 200 });
    }
    expect(summariesAfter(w, before)).toEqual([["approvals.list", "mission", 1], ["local_browsers.report", "mission", 1], ["local_inputs.create", "mission", 1], ["local_inputs.create", "mission", 1]]);
  });

  it("会話へ送る文にはセッションの AI からの文の印が付き、問いへの答えは本人の答えとして渡る", async () => {
    const w = await sessions();
    const call = signedIn(w, ME, (await developed(w)).mark);
    expect(await call("local_inputs.create", talk)).toMatchObject({ status: 200 });
    expect((await w.inputs()).at(-1)).toMatchObject({ origin: "session_message", from_session: { session_id: DEV } });
    expect(await call("local_inputs.create", { ...talk, question_id: QUESTION })).toMatchObject({ status: 200 });
    const given = (await w.inputs()).find((row) => row.question_id === QUESTION);
    expect(given).toBeDefined();
    expect(given).not.toHaveProperty("from_session");
  });
});

describe("本人が「切断」を押したセッションで、AI が頼み直す", () => {
  const disconnected = async () => {
    const w = await sessions();
    await w.read(ME, "browser_connections.close", { ...(await connected(w)), reason: "page" });
    const item = await choiceOf(w);
    const chosen = async () => (await w.read(ME, "local_browsers.report", { local_browser_id: item.local_browser_id, state: "ready" })).item["chosen"];
    return { w, item, chosen };
  };

  it("証明では Chrome を選べず、本人が選ぶまで、どの Chrome にも渡らない", async () => {
    const { w, item, chosen } = await disconnected();
    expect(await (await issued(w))("browser_connections.choose", item)).toEqual({ status: 403, reason: "human_only", url: `${ORIGIN}/m/${MCH}/c/${SES}/sessions/${SES}` });
    expect(await chosen()).toBeNull();
    expect(await w.read(ME, "browser_connections.choose", item)).toMatchObject({ ok: true });
    expect(await chosen()).toMatchObject({ connection_id: item.connection_id });
  });

  it("断っているのは missionClosed の印だけで、外すと AI が選べてしまう", async () => {
    const { w, item, chosen } = await disconnected();
    expect(await (await issued(w, { unmarked: "browser_connections.choose" }))("browser_connections.choose", item)).toMatchObject({ status: 200 });
    expect(await chosen()).toMatchObject({ connection_id: item.connection_id });
  });
});
