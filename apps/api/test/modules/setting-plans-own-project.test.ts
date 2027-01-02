import type { ProposedSettingChange } from "@nd-factory/contracts/rows/local/setting-proposals";
import { githubInstallationCodec } from "@nd-factory/contracts/rows/projects";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { SECRET_SHARES_MAX, secretShareTargetCodec } from "@nd-factory/contracts/rows/secrets";
import type { SettingPlanRequest } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { createApiScope } from "../../src/entries/api-fn.ts";
import { createLocalHandlers } from "../../src/modules/local/index.ts";
import { settingPlansCreate } from "../../src/modules/local/setting-plans.ts";
import { machineAuditItem } from "../../src/modules/machines/machine-auth.ts";
import { createOperate } from "../../src/modules/operate.ts";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { createProjectHandlers } from "../../src/modules/projects/index.ts";
import { FLAG_CACHE_MS, featureFlagsOf } from "../../src/modules/saas/flags.ts";
import { createSecretEntryCheck, createSecretHandlers } from "../../src/modules/secrets/index.ts";
import { createTeamHandlers } from "../../src/modules/teams/index.ts";
import { human, id, INC, MCH, MEMBER, OTHER_PRJ, OTHER_TEAM, OUTSIDER, OWNER, PRJ, refusal, SES, T0, TEAM, uuid, world } from "./world.ts";

// 開発のセッションから、自分のプロジェクトの設定を変える案（#3975。docs/nd-factory/mission-setting-plans.md の「自分のプロジェクトの設定を変える案」）。
// PRJ が自分のプロジェクト。OTHER_PRJ は本人に見えないプロジェクト、SEEN_PRJ は本人に見えるほかのプロジェクト

const ME = human(OWNER);
const SEEN_PRJ = id("prj", 7);
const NO_PRJ = id("prj", 0x99);
const NAME = "ACME_API_KEY";
const ROLE = { role_arn: "arn:aws:iam::123456789012:role/acme-deploy", delivery: "ask" } as const;
const OWN = { holder: "project", project_id: PRJ } as const;
const REPOSITORIES = [{ repository_id: 1, name: "acme/guide", private: true }];
const app = { clientId: "acme-client", slug: "acme-nd-factory", installation: async () => ({ account: "acme", state: "active", repositories: REPOSITORIES }) } as unknown as GithubApp;

type Role = SettingPlanRequest["role"];

async function setup({ on = true, mission = false } = {}) {
  const encrypt = async (value: string) => ({ ciphertext: new Uint8Array(Buffer.from(value)) });
  const cloudIssuer = "https://oidc.example.com";
  const w = world({ github: app, encrypt, cloudIssuer } as Parameters<typeof world>[0]);
  const toggle = (name: string, next: boolean) => w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name, on: next, updated_at: new Date(T0).toISOString() } as never));
  toggle("session_settings", on);
  toggle("secret_shares", true);
  w.machine(MCH, OWNER, { containers: "ready", enabled_team_ids: [TEAM] });
  w.project(OTHER_PRJ, OTHER_TEAM, { name: "acme-hidden" });
  w.project(SEEN_PRJ, TEAM, { name: "acme-batch" });
  w.session(mission ? { consultation: { theme_id: `thm_${uuid(0x71)}`, web: false, mission: true } } : {});
  w.table.seed("projects", writeRow(githubInstallationCodec, { schema_version: 1, version: 1, incarnation: INC, team_id: TEAM, user_id: OWNER, installation_id: 1001, repository_ids: [1], linked_at: new Date(T0).toISOString() }));
  const register = async (holder: object, name = NAME) => (await w.call(ME, "secrets.create", { ...holder, name, kind: "env", delivery: "ask", description: "前の用途", value: "example-value-3975" })).item["secret_id"] as string;
  const secretId = await register(OWN);

  const db = grantedDb(w.db);
  const log = createLogger({ request_id: "req-1", fn: "test", endpoint: "machine" }, () => {});
  const flags = featureFlagsOf(db, w.clock, log);
  const isPrivateRepository = async () => true;
  const secretDeps = { flags, encrypt, isPrivateRepository, visibleProjects: async () => [PRJ, SEEN_PRJ] } as unknown as Parameters<typeof createSecretHandlers>[0];
  const handlers = {
    ...createProjectHandlers({ github: app, visibleProjects: async () => [PRJ, SEEN_PRJ], isPrivateRepository, clock: w.clock, webOrigin: "https://app.example.com", cloudIssuer }),
    ...createTeamHandlers({ clock: w.clock, log, projectsOf: async () => 0 }),
    ...createSecretHandlers(secretDeps),
    ...createLocalHandlers({ isPrivateRepository }),
  };
  const operate = createOperate({ scope: createApiScope(db), handlers: () => handlers });
  const audit = (more: object) => machineAuditItem({ clock: w.clock }, { userId: OWNER, machineId: MCH, requestId: "req-1", operation: "machine.setting_plans.create", status: 200, reasons: [], outcome: "ok", targetIds: {}, ...more });
  const plan = (role: Role, ...changes: object[]) =>
    settingPlansCreate({ operate, flags, checkSecretEntry: createSecretEntryCheck(secretDeps) }, db, w.clock, { machine_id: MCH, user_id: OWNER }, { session_id: SES, changes: changes as ProposedSettingChange[], ...(role === undefined ? {} : { role }) }, audit, { detailed: false, project: true });
  const planned = async (role: Role, ...changes: object[]): Promise<string> => {
    const result = await plan(role, ...changes);
    if (result.result !== "planned") throw new Error(JSON.stringify(result));
    return result.plan_id;
  };
  const listed = async () => (await w.read(ME, "setting_plans.list", { machine_id: MCH, session_id: SES })).items as unknown as { plan_id: string; changes: { change: object; before: Record<string, unknown>; names: object; state: string }[] }[];
  const apply = (plan_id: string, change: object, index = 0) => w.call(ME, "setting_plans.apply", { plan_id, index, change });
  /** 案の行と、カードを読み直させる番号の行のほかの、すべての設定 */
  const settled = () => JSON.stringify([...(["teams", "projects", "secrets", "users"] as const).map((table) => w.table.rows(table)), (w.table.rows("local") as { sk: string }[]).filter(({ sk }) => !/^(SETTING_PLAN|MARK)#/.test(sk))]);
  const turn = (name: string, next: boolean) => {
    toggle(name, next);
    w.now.ms += FLAG_CACHE_MS + 1;
  };
  return { ...w, register, secretId, plan, planned, listed, apply, settled, turn };
}
type World = Awaited<ReturnType<typeof setup>>;
const refused = (reason: string, index: number | null = 0) => ({ result: "refused", reason, index });
const rowsWith = (w: World, table: Parameters<World["table"]["rows"]>[0], over: object) => w.table.rows(table).filter((row) => Object.entries(over).every(([key, value]) => JSON.stringify(row[key]) === JSON.stringify(value)));

const SECRET = { target: OWN, name: NAME };
const SEAT = { team_id: TEAM, user_id: MEMBER };
const SHARE = { kind: "secret_share", project_id: PRJ, name: NAME, to_project_id: SEEN_PRJ };
const ENTRY = { kind: "secret_entry", place: OWN, name: "ACME_NEW_KEY", secret_kind: "env", delivery: "ask", description: "作業に使う" };
/** 種類ごとの、頼んだ変更と、確定の後に頼んだとおりになったか */
const CHANGES: readonly (readonly [change: { readonly kind: string; readonly [key: string]: unknown }, isDone: (w: World) => boolean])[] = [
  [{ kind: "secret_update", ...SECRET, delivery: "always", description: "新しい用途" }, (w) => rowsWith(w, "secrets", { secret_id: w.secretId, delivery: "always", description: "新しい用途", has_value: true }).length === 1],
  [{ kind: "secret_delete", ...SECRET }, (w) => rowsWith(w, "secrets", { sk: `SECRET#${w.secretId}` }).length === 0],
  [SHARE, (w) => rowsWith(w, "secrets", { secret_id: w.secretId, to_project_id: SEEN_PRJ }).length === 1],
  [{ kind: "repository_add", project_id: PRJ, github_repo: "acme/guide" }, (w) => rowsWith(w, "projects", { project_id: PRJ, github_repo: "acme/guide" }).length === 1],
  [{ kind: "repository_remove", project_id: PRJ, github_repo: "acme/docs" }, (w) => rowsWith(w, "projects", { project_id: PRJ, github_repo: "acme/docs" }).length === 0],
  [{ kind: "repository_documents", project_id: PRJ, github_repo: "acme/docs", doc_branch: "main", doc_paths: ["guide", "design"] }, (w) => rowsWith(w, "projects", { github_repo: "acme/docs", doc_branch: "main", doc_paths: ["guide", "design"] }).length === 1],
  [{ kind: "invitation_create", team_id: TEAM, email: "ops@example.com", role: "member" }, (w) => JSON.stringify(w.table.rows("teams")).includes("INVITE")],
  [{ kind: "seat_update", ...SEAT, role: "owner" }, (w) => rowsWith(w, "teams", { ...SEAT, role: "owner" }).length === 1],
  [{ kind: "seat_delete", ...SEAT }, (w) => rowsWith(w, "teams", SEAT).length === 0],
  [{ kind: "cloud_federation", project_id: PRJ, aws: ROLE }, (w) => rowsWith(w, "projects", { project_id: PRJ, cloud_federation: { aws: ROLE } }).length === 1],
];

describe("自分のプロジェクトの設定を変える案", () => {
  it.each(CHANGES)("%j は、案を受けただけでは何も変わらず、本人が確定すると頼んだとおりに変わる", async (change, isDone) => {
    const w = await setup();
    const before = w.settled();
    const plan = await w.planned("organizer", change);
    expect(w.settled()).toBe(before);
    expect(isDone(w)).toBe(false);
    expect((await w.listed())[0]!.changes).toMatchObject([{ change, state: "open" }]);
    expect(await w.apply(plan, change)).toMatchObject({ ok: true });
    expect(isDone(w)).toBe(true);
    expect((await w.listed())[0]!.changes).toMatchObject([{ state: "applied" }]);
  });

  it("シークレットの登録の案は、本人が値を入れて確定するまで、何も変わらない", async () => {
    const w = await setup();
    const before = w.settled();
    const plan = await w.planned("organizer", ENTRY);
    expect(w.settled()).toBe(before);
    // 値は、カードがふだんの登録の操作へ直に送る
    const secret_id = await w.register(OWN, "ACME_NEW_KEY");
    expect(await w.apply(plan, { ...ENTRY, secret_id })).toMatchObject({ ok: true });
    expect((await w.listed())[0]!.changes).toMatchObject([{ state: "applied" }]);
  });

  it("本人が読んだ案と違う変更と、案の後に値が変わったものは、確定できない", async () => {
    const w = await setup();
    const change = { kind: "secret_update", ...SECRET, delivery: "always" };
    const plan = await w.planned("organizer", change);
    for (const over of [{ description: "足した用途" }, { delivery: "ask" }, { target: { holder: "user" } }]) expect(await w.apply(plan, { ...change, ...over }), JSON.stringify(over)).toEqual(refusal(409, "state_mismatch"));
    expect(await w.read(ME, "secrets.update", { ...OWN, secret_id: w.secretId, delivery: "always", version: 1 })).toMatchObject({ ok: true });
    expect(await w.apply(plan, change)).toEqual(refusal(409, "state_mismatch"));
  });

  it("同じ名前で登録し直した別のシークレットは、前の案の確定で消さない", async () => {
    const w = await setup();
    const change = { kind: "secret_delete", ...SECRET };
    const plan = await w.planned("organizer", change);
    expect(await w.read(ME, "secrets.delete", { ...OWN, secret_id: w.secretId, version: 1 })).toMatchObject({ ok: true });
    const again = await w.register(OWN);
    expect(await w.apply(plan, change)).toEqual(refusal(404, "not_found"));
    expect(rowsWith(w, "secrets", { sk: `SECRET#${again}` })).toHaveLength(1);
  });

  it("シークレットの値と用途は、案を受けた応答に出ない", async () => {
    const w = await setup();
    const result = JSON.stringify(await w.plan("organizer", { kind: "secret_update", ...SECRET, delivery: "always", description: null }));
    expect(result).not.toMatch(/example-value|前の用途/);
  });

  it("チームの人は、利用者が言った表示名でも指せる。同じ表示名が 2 人以上なら、1 人に決めずに断る", async () => {
    const w = await setup();
    w.seat(TEAM, OUTSIDER, "member");
    expect(await w.read(human(MEMBER), "users.update", { display_name: "acme-member", locale: "ja", time_zone: "Asia/Tokyo", version: 1 })).toMatchObject({ ok: true });
    const change = { kind: "seat_update", team_id: TEAM, role: "owner" };
    await w.planned("organizer", { ...change, display_name: "acme-member" });
    expect((await w.listed())[0]!.changes).toMatchObject([{ change: { ...change, user_id: MEMBER }, before: { display_name: "acme-member", role: "member" } }]);
    for (const display_name of ["acme-dev", "居ない人"]) expect(await w.plan("organizer", { ...change, display_name }), display_name).toEqual(refused("member_not_identified"));
  });
});

describe("自分のプロジェクトへの限定", () => {
  it("ほかのプロジェクトの設定の変更は、見えるもの・見えないもの・無い ID のどれでも、同じ not_found で断り、案を残さない", async () => {
    const w = await setup();
    await w.register({ holder: "project", project_id: SEEN_PRJ });
    const ofProject = (project_id: string): object[] => [
      { kind: "secret_update", target: { holder: "project", project_id }, name: NAME, delivery: "always" },
      { kind: "secret_delete", target: { holder: "project", project_id }, name: NAME },
      { ...ENTRY, place: { holder: "project", project_id } },
      { ...ENTRY, place: { holder: "user", project_ids: [PRJ, project_id] } },
      { ...SHARE, project_id, to_project_id: PRJ },
      { kind: "repository_add", project_id, github_repo: "acme/guide" },
      { kind: "repository_remove", project_id, github_repo: "acme/docs" },
      { kind: "repository_documents", project_id, github_repo: "acme/docs", doc_branch: null, doc_paths: ["docs"] },
      { kind: "shared_document_place", project_id, github_repo: null },
      { kind: "project_archive", project_id },
      { kind: "project_transfer", project_id, to_team_id: TEAM },
      { kind: "cloud_federation", project_id, aws: null },
    ];
    for (const project_id of [SEEN_PRJ, OTHER_PRJ, NO_PRJ]) for (const change of ofProject(project_id)) expect(await w.plan("organizer", change), JSON.stringify(change)).toEqual(refused("not_found"));
    const ofTeam = [{ kind: "invitation_create", email: "ops@example.com", role: "member" }, { kind: "seat_update", user_id: OUTSIDER, role: "member" }, { kind: "seat_delete", user_id: OUTSIDER }];
    for (const team_id of [OTHER_TEAM, id("team", 0x99)]) for (const change of ofTeam) expect(await w.plan("organizer", { ...change, team_id }), change.kind).toEqual(refused("not_found"));
    expect(await w.listed()).toEqual([]);
  });

  it("自分のシークレットは、このプロジェクトで使うものだけを変えられる。ほかは、無いものと同じに断る", async () => {
    const w = await setup();
    const personal = (name: string) => ({ kind: "secret_update", target: { holder: "user" }, name, delivery: "always" });
    await w.register({ holder: "user", project_ids: [PRJ] }, "ACME_USED");
    await w.register({ holder: "user", project_ids: [SEEN_PRJ] }, "ACME_ELSEWHERE");
    expect(await w.plan("organizer", personal("ACME_USED"))).toMatchObject({ result: "planned" });
    for (const name of ["ACME_ELSEWHERE", "ACME_NOTHING"]) expect(await w.plan("organizer", personal(name)), name).toEqual(refused("not_found"));
  });

  it("アカウント・PC・ndf-home など、プロジェクトの外の設定は outside_project で断る", async () => {
    const w = await setup();
    for (const change of [{ kind: "account_delete" }, { kind: "team_delete", team_id: TEAM }, { kind: "machine_delete", machine_id: MCH, removal_kind: "no_longer_used" }, { kind: "session_delete", machine_id: MCH, session_id: SES }, { kind: "work_repository_create", team_id: TEAM, github_repo: "acme/home" }]) {
      expect(await w.plan("organizer", change), change.kind).toEqual(refused("outside_project"));
    }
  });
});

describe("シークレットの渡し先", () => {
  const { to_project_id: _, ...byName } = SHARE;

  it("利用者が言った名前で指せる。本人に見えるその名前のプロジェクトが渡し先になる", async () => {
    const w = await setup();
    const plan = await w.planned("organizer", { ...byName, to_project: "acme-batch" });
    expect((await w.listed())[0]!.changes).toMatchObject([{ change: SHARE, names: { project: "acme-web", to_project: "acme-batch" } }]);
    expect(await w.apply(plan, SHARE)).toMatchObject({ ok: true });
  });

  it.each([["見えないプロジェクトの ID", { to_project_id: OTHER_PRJ }, null], ["無い ID", { to_project_id: NO_PRJ }, null], ["見えないプロジェクトの名前", { to_project: "acme-hidden" }, "acme-hidden"], ["無い名前", { to_project: "acme-nowhere" }, "acme-nowhere"]])("%s でも、AI には同じに答えて案にし、確定では渡さない", async (_label, to, shown) => {
    const w = await setup();
    const before = w.settled();
    const plan = await w.planned("organizer", { ...byName, ...to });
    const [entry] = (await w.listed())[0]!.changes;
    // カードは、渡し先のチームが無いことで、確定できないと知らせる。見えないプロジェクトの名前は、本人にも教えない
    expect(entry!.before).toEqual({ name: "acme-web", team_id: TEAM, secret_id: w.secretId });
    expect(entry!.names).toMatchObject({ to_project: shown });
    expect(await w.apply(plan, entry!.change)).toEqual(refusal(404, "not_found"));
    expect(w.settled()).toBe(before);
  });

  it("渡し先に同じ名前があることは、案を受けるときは伝えず、確定で断る", async () => {
    const w = await setup();
    await w.register({ holder: "project", project_id: SEEN_PRJ });
    expect(await w.apply(await w.planned("organizer", SHARE), SHARE)).toEqual(refusal(409, "name_taken"));
  });

  // 応答が渡し先で違うと、AI が、本人に見えないプロジェクトの有無まで確かめられる
  const TARGETS = [{ to_project_id: SEEN_PRJ }, { to_project: "acme-batch" }, { to_project_id: OTHER_PRJ }, { to_project: "acme-hidden" }, { to_project_id: NO_PRJ }, { to_project: "acme-nowhere" }];

  it("トグル secret_shares が Off なら、渡し先が見えても見えなくても無くても、同じ feature_disabled で断り、案を残さない", async () => {
    const w = await setup();
    w.turn("secret_shares", false);
    for (const to of TARGETS) expect(await w.plan("organizer", { ...byName, ...to })).toEqual(refused("feature_disabled"));
    expect(await w.listed()).toEqual([]);
  });

  it("元のシークレットの渡し先が上限なら、渡し先が見えても見えなくても無くても、同じ too_many_projects で断り、案を残さない", async () => {
    const w = await setup();
    for (let n = 0; n < SECRET_SHARES_MAX; n += 1) {
      const to_project_id = id("prj", 0x200 + n);
      w.table.seed("secrets", writeRow(secretShareTargetCodec, { schema_version: 1, version: 1, incarnation: INC, secret_id: w.secretId, holder_id: PRJ, to_project_id, to_team_id: TEAM } as never));
    }
    for (const to of TARGETS) expect(await w.plan("organizer", { ...byName, ...to })).toEqual(refused("too_many_projects"));
    expect(await w.listed()).toEqual([]);
  });

  it("元のシークレットが無ければ、案にせず断る", async () => {
    const w = await setup();
    expect(await w.plan("organizer", { ...SHARE, name: "ACME_NOTHING" })).toEqual(refused("not_found"));
  });
});

describe("案を出せる役", () => {
  const INVITE = { kind: "invitation_create", team_id: TEAM, email: "ops@example.com", role: "member" };
  const plansOf = async (w: World) => (await w.listed()).map(({ plan_id }) => plan_id).sort();

  it.each([["ワーカーとレフェリー", "other"], ["役の無い要求", undefined]] as const)("%s の案は role_read_only で断り、案を残さない", async (_label, role) => {
    const w = await setup();
    for (const change of [INVITE, ENTRY, { kind: "repository_add", github_repo: "acme/guide" }]) expect(await w.plan(role, change)).toEqual(refused("role_read_only", null));
    expect(await w.listed()).toEqual([]);
    // 読むことはできる
    expect(await w.plan(role)).toMatchObject({ result: "project_settings" });
  });

  it("新しい案は、同じ役の確定待ちの案だけを置き換え、もう一方の役の案を残す", async () => {
    const w = await setup();
    const first = await w.planned("organizer", INVITE);
    const butler = await w.planned("butler", INVITE);
    expect(await plansOf(w)).toEqual([first, butler].sort());
    const second = await w.planned("organizer", SHARE);
    expect(await plansOf(w)).toEqual([butler, second].sort());
    const third = await w.planned("butler", SHARE);
    expect(await plansOf(w)).toEqual([second, third].sort());
  });
});

describe("トグル session_settings が Off の間", () => {
  it.each(["organizer", "butler", "other", undefined] as const)("役が %s でも、今の種類だけを受け、ほかは not_in_development で断る", async (role) => {
    const w = await setup({ on: false });
    const first = await w.planned(role, { kind: "repository_add", github_repo: "acme/guide" });
    // 役を見ないので、どの役の新しい案も、前の案を置き換える
    const second = await w.planned("butler", { kind: "project_create", name: "新しいサイト", primary_repository: "acme/new-site" });
    expect((await w.listed()).map(({ plan_id }) => plan_id)).toEqual([second]);
    expect(first).not.toBe(second);
    for (const [change] of CHANGES.filter(([{ kind }]) => kind !== "repository_add")) expect(await w.plan(role, change), change.kind).toEqual(refused("not_in_development"));
    expect(await w.plan(role, { kind: "repository_add", project_id: SEEN_PRJ, github_repo: "acme/guide" })).toEqual(refused("not_own_project"));
    expect(await w.plan(role)).toEqual(refused("not_mission", null));
  });

  it("Off にした後も、受けてあった案は本人が確定できる", async () => {
    const w = await setup();
    const change = { kind: "repository_remove", project_id: PRJ, github_repo: "acme/docs" };
    const plan = await w.planned("organizer", change);
    w.turn("session_settings", false);
    expect(await w.apply(plan, change)).toMatchObject({ ok: true });
  });
});

describe("ミッションのセッション", () => {
  it.each(["organizer", "butler", "other", undefined] as const)("役が %s でも、ほかのプロジェクトの案を今のとおり受け、前の案を置き換える。足した種類は受けない", async (role) => {
    const w = await setup({ mission: true });
    await w.planned("organizer", { kind: "repository_add", project_id: PRJ, github_repo: "acme/guide" });
    const plan = await w.planned(role, { kind: "repository_add", project_id: SEEN_PRJ, github_repo: "acme/guide" });
    expect((await w.listed()).map(({ plan_id }) => plan_id)).toEqual([plan]);
    for (const [change] of CHANGES.filter(([{ kind }]) => /^(secret_(update|delete)|repository_(remove|documents)|seat_|cloud_)/.test(kind))) expect(await w.plan(role, change), change.kind).toEqual(refused("not_in_mission"));
  });
});

// 現状固定（#4232）。期待値は settingPlansCreate と isOwn を分ける前の出力である
describe("案を受けるときの現状", () => {
  it("プロジェクトを書かないリポジトリの追加は、自分のプロジェクトのものとして受ける", async () => {
    const w = await setup();
    await w.planned("organizer", { kind: "repository_add", github_repo: "acme/guide" });
    expect((await w.listed())[0]?.changes[0]?.change).toEqual({ kind: "repository_add", project_id: PRJ, github_repo: "acme/guide" });
  });

  it("チームのシークレットは、自分のチームのもので、渡すのが自分のプロジェクトだけのときに限る", async () => {
    const w = await setup();
    const entry = (team_id: string, project_ids: string[]) => ({ ...ENTRY, place: { holder: "team", team_id, project_ids } });
    for (const change of [entry(OTHER_TEAM, [PRJ]), entry(TEAM, [PRJ, SEEN_PRJ])]) expect(await w.plan("organizer", change)).toEqual(refused("not_found"));
    expect(await w.plan("organizer", { kind: "secret_delete", target: { holder: "team", team_id: OTHER_TEAM }, name: NAME })).toEqual(refused("not_found"));
  });

  it("本人がプロジェクトを見られなくなっていれば、番号を付けずに not_found で断る", async () => {
    const w = await setup();
    w.project(PRJ, OTHER_TEAM, { name: "acme-web" });
    expect(await w.plan("organizer", { kind: "project_archive", project_id: PRJ })).toEqual(refused("not_found", null));
    expect(await w.plan("organizer")).toEqual(refused("not_found", null));
  });

  it("役の無い案は role_read_only で断り、変更の無い依頼はどの役にも今の設定を返す", async () => {
    const w = await setup();
    for (const role of [undefined, "other"] as const) {
      expect(await w.plan(role, { kind: "project_archive", project_id: PRJ })).toEqual(refused("role_read_only", null));
      expect(await w.plan(role)).toMatchObject({ result: "project_settings", settings: { project: { project_id: PRJ } } });
    }
  });
});
