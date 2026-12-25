import { writeRow } from "@nd-factory/contracts/row-codec";
import { registrationCodec } from "@nd-factory/contracts/rows/local";
import { globalFlagCodec, saasOwnerCodec, saasOwnerMarkCodec } from "@nd-factory/contracts/rows/saas";
import { invitationCodec } from "@nd-factory/contracts/rows/teams";
import { cognitoSubjectCodec, loginCodec, loginSubjectCodec, userCodec } from "@nd-factory/contracts/rows/users";
import type { Principal } from "@nd-factory/core/auth";
import { describe, expect, it } from "vitest";
import { candidateOf } from "@nd-factory/contracts/secret-sources";
import { secretScansUpdate } from "../../src/modules/local/secret-scans.ts";
import { human, id, INC, MCH, MEMBER, MEMBER_MCH, mission, OTHER_TEAM, OUTSIDER, OWNER, PRJ, refusal, RELEASE, T0, TEAM, uuid, world } from "./world.ts";

// ミッションの証明の主体が、アカウント・チーム・プロジェクト・通知・マシン・シークレット・運用の開く操作を、本人と同じに通せること
// （docs/nd-factory/mission-freedom.md の「人に限る操作を 1 つずつ見た結果」）。
// GitHub App の導入を結ぶ流れは projects.test.ts、設定の控えは settings-backup-choose.test.ts が確かめる

const AT = "2026-12-01T00:00:00.000Z";
const base = { schema_version: 1, version: 1, incarnation: INC } as const;
const ME = mission(OWNER);
const REG = id("mch", 0x40);
const INV = `inv_${uuid(0x41)}` as const;
const SLACK_URL = ["https://hooks.slack.com", "services", "TACME", "BACME", "acme".repeat(5)].join("/");

function setup() {
  const secrets = new Map<string, string>();
  const w = world({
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
  w.machine(MCH, OWNER, { runtime_version: "2026.1201.1200", runtime_features: ["runtime_update", "secret_transfer"] });
  const row = (table: Parameters<typeof w.table.row>[0], pk: string, sk: string) => w.table.row(table, { pk, sk });
  const machine = () => row("local", `USER#${OWNER}`, `MACHINE#${MCH}`);
  const project = () => row("projects", `PROJECT#${PRJ}`, "PROJECT");
  return { ...w, secrets, row, machine, project };
}
type World = ReturnType<typeof setup>;
const ok = (item: object) => ({ ok: true, item: expect.objectContaining(item) });

// 冪等キーを受ける操作は call、受けない操作は read で呼ぶ
describe("ミッションの証明で開く操作", () => {
  it("アカウント: 自分の設定を本人と同じに読み書きする。サインイン中のログインは無い", async () => {
    const w = setup();
    w.table.seed("users", writeRow(userCodec, { ...base, user_id: OWNER, login_count: 2, display_name: "acme-dev", created_at: AT, work_project_id: PRJ }));
    const me = (await w.read(ME, "users.get", {})).item;
    const logins = me["logins"] as Record<string, unknown>[];
    expect(me["work_project_id"]).toBe(PRJ);
    expect(logins.map((l) => l["is_current"])).toEqual([false, false]);
    const mine = (await w.read(human(OWNER), "users.get", {})).item;
    expect(me).toEqual({ ...mine, logins: (mine["logins"] as object[]).map((l) => ({ ...l, is_current: false })) });
  });

  it("アカウント: ログインの連携を外す", async () => {
    const w = setup();
    expect(await w.call(ME, "logins.delete", { idp: "github", subject: "acme-github", bound_auth_time: AT })).toEqual(ok({ subject: "acme-github" }));
    expect(w.row("users", `USER#${OWNER}`, "LOGIN#github#acme-github")).toBeUndefined();
    expect(w.row("users", `USER#${OWNER}`, "USER")).toMatchObject({ login_count: 1 });
  });

  it("アカウント: サインアウトは、取り消すサインインのセッションが無いので 409 で断り、何も取り消さない", async () => {
    const w = setup();
    expect(await w.read(ME, "sessions.delete", {})).toEqual(refusal(409, "state_mismatch"));
    expect(w.table.rows("users").filter((r) => String(r["sk"]).startsWith("REVOKED#"))).toEqual([]);
  });

  it("アカウント: 許したドメインと手元の Chrome の登録を足し、変え、消す", async () => {
    const w = setup();
    expect(await w.call(ME, "allowed_domains.create", { domain: "docs.example.com" })).toMatchObject({ ok: true });
    expect((await w.read(ME, "allowed_domains.list", {})).items).toHaveLength(1);
    const { item } = await w.call(ME, "local_browsers.create", { name: "macOS の Chrome", os: "macos", public_key: `B${"1".repeat(86)}` });
    const local_browser_id = item["local_browser_id"];
    expect(await w.read(ME, "local_browsers.update", { local_browser_id, version: 1, name: "acme の Chrome" })).toEqual(ok({ name: "acme の Chrome", version: 2 }));
    expect(await w.read(ME, "local_browsers.delete", { local_browser_id })).toEqual(ok({ local_browser_id }));
    expect((await w.read(ME, "local_browsers.list", {})).items).toEqual([]);
  });

  it("チーム: 作ると本人が持ち主になり、一覧に出る", async () => {
    const w = setup();
    const { item } = await w.call(ME, "teams.create", { name: "acme-new" });
    expect(w.row("teams", `TEAM#${String(item["team_id"])}`, `SEAT#${OWNER}`)).toMatchObject({ role: "owner" });
    expect((await w.read(ME, "teams.list", {})).items).toContainEqual(expect.objectContaining({ team_id: item["team_id"], my_role: "owner" }));
  });

  it("チーム: 席の役割を変え、席を外し、チームから抜ける", async () => {
    const w = setup();
    const seat = () => w.row("teams", `TEAM#${TEAM}`, `SEAT#${MEMBER}`);
    expect(await w.read(ME, "seats.update", { team_id: TEAM, user_id: MEMBER, version: 1, role: "owner" })).toMatchObject({ ok: true });
    expect(seat()).toMatchObject({ role: "owner" });
    const left = setup();
    left.seat(TEAM, MEMBER, "owner");
    expect(await left.read(ME, "seats.leave", { team_id: TEAM })).toMatchObject({ ok: true });
    expect(left.row("teams", `TEAM#${TEAM}`, `SEAT#${OWNER}`)).toBeUndefined();
    expect(await w.read(ME, "seats.delete", { team_id: TEAM, user_id: MEMBER, version: 2 })).toMatchObject({ ok: true });
    expect(seat()).toBeUndefined();
  });

  it("チーム: 本人に届いた招待を受け、自分のチームの招待を取り下げる", async () => {
    const w = setup();
    expect(await w.call(ME, "invitations.accept", { team_id: OTHER_TEAM, invitation_id: INV })).toMatchObject({ ok: true });
    expect(w.row("teams", `TEAM#${OTHER_TEAM}`, `SEAT#${OWNER}`)).toMatchObject({ role: "member" });
    expect(await w.read(ME, "invitations.delete", { team_id: TEAM, invitation_id: INV })).toMatchObject({ ok: true });
    expect(w.row("teams", `TEAM#${TEAM}`, `INVITE#${INV}`)).toHaveProperty("withdrawn_at");
  });

  it("プロジェクト: 名前とクラウドの連携を変える", async () => {
    const w = setup();
    expect(await w.read(ME, "projects.update", { project_id: PRJ, name: "acme-renamed", version: 1 })).toMatchObject({ ok: true });
    expect(w.project()).toMatchObject({ name: "acme-renamed" });
    const role_arn = "arn:aws:iam::123456789012:role/acme-deploy";
    expect(await w.read(ME, "cloud_federations.update", { project_id: PRJ, version: 2, cloud: "aws", role_arn, delivery: "always" })).toMatchObject({ ok: true });
    expect(JSON.stringify(w.project())).toContain(role_arn);
  });

  it("プロジェクト: 本人が始めた割り当ての移しを読み、取り下げる", async () => {
    const w = setup();
    w.seat(OTHER_TEAM, OWNER, "owner");
    const { item } = await w.call(human(OWNER), "project_transfers.create", { project_id: PRJ, to_team_id: OTHER_TEAM, version: 1 });
    const [transfer] = (await w.read(ME, "project_transfers.list", { team_id: OTHER_TEAM })).items;
    expect(transfer).toMatchObject({ transfer_id: item["transfer_id"], project_id: PRJ });
    expect(await w.read(ME, "project_transfers.delete", { project_id: PRJ, transfer_id: item["transfer_id"], version: transfer?.["version"] })).toMatchObject({ ok: true });
  });

  it("通知: 通知先を足し、変え、外す", async () => {
    const w = setup();
    const { item } = await w.call(ME, "notification_targets.create", { kind: "slack", webhook_url: SLACK_URL });
    const destination_id = item["destination_id"];
    expect(w.secrets.size).toBe(1);
    expect(await w.read(ME, "notification_targets.update", { destination_id, show_details: true })).toEqual(ok({ destination_id, show_details: true }));
    expect(await w.read(ME, "notification_targets.delete", { destination_id })).toEqual(ok({ destination_id }));
    expect(w.secrets.size).toBe(0);
  });

  it("マシン: 直に登録し、一覧で読む", async () => {
    const w = setup();
    const { item } = await w.call(ME, "machines.create", { name: "acme-new", fingerprint: "SHA256:acme-fingerprint-0123456789abcdef" });
    const ids = async (who: Principal) => (await w.read(who, "machines.list", {})).items.map((m) => m["machine_id"]);
    expect(await ids(ME)).toContain(item["machine_id"]);
    expect(await ids(ME)).toEqual(await ids(human(OWNER)));
  });

  it("マシン: 登録コードを作って進みを読み、見つかったマシンの確認コードを作り直す", async () => {
    const w = setup();
    const { item } = await w.call(ME, "machine_registrations.create", {});
    expect(await w.read(ME, "machine_registrations.get", { machine_id: item["machine_id"] })).toEqual(ok({ step: "waiting" }));
    const found = { ...base, user_id: OWNER, machine_id: REG, code_sha256: "a".repeat(64), confirm_sha256: "b".repeat(64), state: "found", failed_attempts: 0, expires_at: new Date(T0 + 60_000).toISOString(), created_at: AT, expire_at: T0 / 1000 + 3600 } as const;
    w.table.seed("local", writeRow(registrationCodec, found));
    expect(await w.call(ME, "machine_registrations.confirm_code", { machine_id: REG })).toMatchObject({ ok: true });
    expect(w.row("local", `USER#${OWNER}`, `REGISTRATION#${REG}`)?.["confirm_sha256"]).not.toBe(found.confirm_sha256);
  });

  it.each<[string, object, object]>([
    ["machine_teams.update", { team_id: TEAM, use: "on" }, { enabled_team_ids: [TEAM] }],
    ["machine_concurrency.update", { container: 2, machine: 4 }, { container_concurrency: 2, machine_concurrency: 4 }],
    ["machine_runtime.update", {}, { runtime_update: { phase: "requested", version: RELEASE.version } }],
    ["machine_auto_update.update", { enabled: false }, { runtime_auto_update: false }],
    ["machine_session_carry.update", { enabled: true }, { session_carry: true }],
  ])("マシン: 本人のマシンの設定を変える %s は通り、ほかの人のマシンは 404", async (operation, item, changed) => {
    const w = setup();
    expect(await w.read(ME, operation, { ...item, machine_id: MCH })).toMatchObject({ ok: true });
    expect(w.machine()).toMatchObject(changed);
    expect(await w.read(ME, operation, { ...item, machine_id: MEMBER_MCH })).toEqual(refusal(404, "not_found"));
  });

  it.each([
    ["アカウント", { holder: "user" }, { project_ids: [PRJ] }],
    ["チーム", { holder: "team", team_id: TEAM }, { project_ids: [PRJ] }],
    ["プロジェクト", { holder: "project", project_id: PRJ }, {}],
  ])("シークレット: %s のものを登録し、一覧で読み、変え、消す", async (_who, holder, projects) => {
    const w = setup();
    const settings = { ...holder, ...projects, name: "NPM_TOKEN", kind: "env", delivery: "always", description: "社内のレジストリ" };
    const { item } = await w.call(ME, "secrets.create", { ...settings, value: "acme-registry-value-1" });
    const secret_id = item["secret_id"];
    const listed = async () => (await w.read(ME, "secrets.list", holder)).items;
    expect(await listed()).toEqual([expect.objectContaining({ secret_id, name: "NPM_TOKEN" })]);
    const { name: _name, kind: _kind, ...rest } = settings;
    expect(await w.read(ME, "secrets.update", { ...rest, secret_id, delivery: "ask", version: 1 })).toMatchObject({ ok: true });
    expect(await listed()).toEqual([expect.objectContaining({ secret_id, delivery: "ask" })]);
    expect(await w.read(ME, "secrets.delete", { ...holder, secret_id, version: 2 })).toMatchObject({ ok: true });
    expect(await listed()).toEqual([]);
  });

  it("シークレット: PC の候補を探し、選んだものを転送する", async () => {
    const w = setup();
    const { item } = await w.call(ME, "secret_scans.create", { machine_id: MCH });
    const scan_id = item["scan_id"] as `scn_${string}`;
    const candidate = candidateOf({ name: "ACME_API_TOKEN", kind: "env", location: "~/.zshrc", bytes: null, reason: "secret_suffix" });
    await secretScansUpdate(w.db, MCH, { scans: [{ scan_id, candidates: [candidate] }] }, w.now.ms);
    const entry = { candidate: 0, holder: "user", team_id: null, name: "ACME_API_TOKEN", project_ids: [PRJ], delivery: "ask", replace: false, description: "acme の API の読み取り" };
    expect(await w.call(ME, "secret_transfers.create", { machine_id: MCH, scan_id, entries: [entry] })).toEqual(ok({ scan_id, state: "confirmed" }));
    expect((await w.read(ME, "secret_transfers.list", { machine_id: MCH })).items).toHaveLength(1);
  });

  it("運用: SaaS オーナーの本人の証明は、フラグの値を変え、SaaS オーナーを足して外す。SaaS オーナーでない人の証明は 404", async () => {
    const w = setup();
    const flag = { name: "session_move", level: "global", value: "off", version: 1 };
    expect(await w.read(mission(MEMBER), "saas_flags.update", flag)).toEqual(refusal(404, "not_found"));
    expect(await w.read(ME, "saas_flags.update", flag)).toEqual(ok({ on: false }));
    const owners = () => w.table.rows("saas").filter((r) => String(r["sk"]).startsWith("OWNER#")).map((r) => r["user_id"]);
    expect(await w.call(ME, "saas_owners.add", { user_id: MEMBER })).toMatchObject({ ok: true });
    expect(owners()).toEqual([OWNER, MEMBER]);
    expect(await w.read(ME, "saas_owners.remove", { user_id: MEMBER })).toMatchObject({ ok: true });
    expect(owners()).toEqual([OWNER]);
  });
});

it.each([
  ["projects.create", (w: World) => w.call(ME, "projects.create", { team_id: TEAM, name: "acme-new", primary_repository: "acme/new" })],
  ["project_transfers.create", (w: World) => w.call(ME, "project_transfers.create", { project_id: PRJ, to_team_id: OTHER_TEAM, version: 1 })],
  ["invitations.create", (w: World) => w.call(ME, "invitations.create", { team_id: TEAM, email: "dev@example.com", role: "member" })],
  ["teams.delete", (w: World) => w.read(ME, "teams.delete", { team_id: TEAM, version: 1 })],
  ["machines.delete", (w: World) => w.read(ME, "machines.delete", { machine_id: MCH, removal_kind: "retired" })],
])("本人だけに残した %s は 403 で、何も変わらない", async (_operation, call) => {
  const w = setup();
  const before = () => JSON.stringify(["teams", "projects", "local"].map((t) => w.table.rows(t as "teams")));
  const was = before();
  expect(await call(w)).toMatchObject({ status: 403, reason: "human_only" });
  expect(before()).toBe(was);
});
