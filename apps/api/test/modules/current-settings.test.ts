import { type CurrentSettings, settingPlanResponse } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { accountGroupsCodec } from "@nd-factory/contracts/rows/account-groups";
import { authStatesCodec, type AuthStatesRow, type SessionContainerRow, sessionContainerWriterOf } from "@nd-factory/contracts/rows/local";
import { destinationCodec, type DestinationRow } from "@nd-factory/contracts/rows/notices";
import { projectCodec, type ProjectRow, repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { type SecretRow, secretValueCodec, secretWriterOf } from "@nd-factory/contracts/rows/secrets";
import { seatCodec, teamCodec } from "@nd-factory/contracts/rows/teams";
import { userCodec } from "@nd-factory/contracts/rows/users";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { bodyOf, heartbeatBody, MCH, newEnv, OWNER, send, serverNonceOf } from "./machine-harness.ts";
import { id, INC, MEMBER, MEMBER_MCH, OTHER_PRJ, OTHER_TEAM, PRJ, SES, TEAM, uuid } from "./world.ts";

// `nd-settings show` が読む今の設定に足した値（#2183。docs/nd-factory/detail/api.md の「今の設定」）。マシンの経路から読み、本人がフロントで見られるものだけかと、
// シークレットの値が出ないことと、前の版の nd ランタイムが読めることを見る

const AT = "2026-12-01T00:00:00.000Z";
const [WORK_TEAM, WORK_PRJ] = [id("team", 7), id("prj", 7)];
const common = { schema_version: 1, version: 1, incarnation: INC };
// 作り物の値。暗号文・説明のどれも応答に出ないことを見る
const VALUE = "example-secret-value";
const ACCOUNT = { kind: "oauth", email: "ops@example.com", org_name: null, state: "relogin", percent: null, five_hour: null, seven_day: null, five_hour_resets_at: null, seven_day_resets_at: null, pinned: false, fetched_at: null, error: null } as const;

// 前の版の nd ランタイムが応答を読む形の写し。知らない項目があると応答の全体を読めない。今の形を変えても直さない
const beforeDetails = z.strictObject({
  session: z.strictObject({ machine_id: z.string(), conversation_id: z.string().nullable() }),
  account: z.strictObject({ display_name: z.string(), locale: z.string(), conversation_language: z.string(), time_zone: z.string(), color_theme: z.string() }),
  teams: z.array(z.strictObject({ team_id: z.string(), name: z.string(), my_role: z.string() })),
  projects: z.array(z.strictObject({ project_id: z.string(), team_id: z.string(), name: z.string() })),
  machines: z.array(z.strictObject({ machine_id: z.string(), name: z.string(), enabled_team_ids: z.array(z.string()), container: z.number().nullable(), machine: z.number().nullable() })),
  plans: z.array(z.unknown()),
});

async function setup() {
  const e = await newEnv();
  const team = (team_id: Id<"team">, user: string, role: "owner" | "member", name: string) => {
    e.table.seed("teams", writeRow(teamCodec, { ...common, team_id, name, plan: "unlimited", currency: "JPY", default_place: "machine", default_inference: "managed", created_at: AT }));
    e.table.seed("teams", writeRow(seatCodec, { ...common, team_id, user_id: user, role, added_at: AT } as never));
  };
  const project = (project_id: Id<"prj">, team_id: Id<"team">, name: string, repositories: readonly string[], over: Partial<ProjectRow> = {}) => {
    e.table.seed("projects", writeRow(projectCodec, { ...common, project_id, name, current_team_id: team_id, running_sprints: 0, gh_token_generation: 0, created_at: AT, ...over } as ProjectRow));
    repositories.forEach((github_repo, k) => e.table.seed("projects", writeRow(repositoryCodec, { ...common, repo_id: id("repo", Number(`0x${project_id.slice(-2)}`) * 16 + k), project_id, github_repo, installation_id: 1001, primary: k === 0, added_at: AT })));
  };
  const session = (n: number, over: Partial<SessionContainerRow>) =>
    e.table.seed("local", writeRow(sessionContainerWriterOf(over), { ...common, machine_id: MCH, session_id: `ses_${uuid(n)}`, project_id: PRJ, team_id: TEAM, repository: "acme/web", branch: null, state: "running", step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, created_at: AT, updated_at: AT, ...over } as SessionContainerRow));
  let secrets = 0;
  const secret = (holder_id: string, name: string, over: Partial<SecretRow> = {}) => {
    const ref = { holder_id, secret_id: `sec_${uuid((secrets += 1))}` };
    e.table.seed("secrets", writeRow(secretWriterOf(over), { ...common, ...ref, name, kind: "env", delivery: "ask", description: VALUE, has_value: true, updated_by: OWNER, updated_at: AT, ...over } as SecretRow));
    e.table.seed("secrets", writeRow(secretValueCodec, { ...common, schema_version: 2, ...ref, ciphertext: new TextEncoder().encode(VALUE) } as never));
  };
  const auths = (machine_id: string, items: AuthStatesRow["items"]) => e.table.seed("local", writeRow(authStatesCodec, { ...common, machine_id, items, reported_at: AT } as AuthStatesRow));
  const destination = (user_id: string) =>
    e.table.seed("notices", writeRow(destinationCodec, { ...common, destination_id: `dst_${uuid(1)}`, user_id, kind: "slack", secret_name: "acme/notify/1", fingerprint: "a".repeat(64), last4: "zzzz", state: "active", created_at: AT } as DestinationRow));

  team(TEAM, OWNER, "member", "acme");
  team(OTHER_TEAM, MEMBER, "owner", "ほかのチーム");
  project(PRJ, TEAM, "acme-web", ["acme/web", "acme/api"], { shared_documents: { github_repo: "acme/docs", installation_id: 1001 } });
  project(OTHER_PRJ, OTHER_TEAM, "見えないプロジェクト", ["acme/hidden"]);
  // 読むミッションのセッション
  session(0x51, { name: "ミッション", consultation: { theme_id: `thm_${uuid(0x71)}`, web: false, mission: true } as SessionContainerRow["consultation"] & object });

  let last = await send(e, { body: heartbeatBody({}, e.key) });
  const token = bodyOf(last)["token"] as string;
  /** features を省けば、足した値を読めない前の版の nd ランタイム */
  const show = async (features = "mission,current_settings"): Promise<CurrentSettings> => {
    e.table.setIndex("teams", "user-seats", e.table.rows("teams").filter((row) => row["user_id"] !== undefined));
    e.table.setIndex("projects", "team-projects", e.table.rows("projects").filter((row) => row["current_team_id"] !== undefined));
    last = await send(e, { path: "/v1/machine/setting_plans/create", body: { session_id: SES, changes: [] }, token, nonce: serverNonceOf(last), features });
    const result = bodyOf(last)["result"] as { readonly settings: CurrentSettings };
    if (last.statusCode !== 200 || result.settings === undefined) throw new Error(last.body);
    return result.settings;
  };
  const user = (work_project_id: Id<"prj">) => e.table.seed("users", writeRow(userCodec, { ...common, user_id: OWNER, login_count: 1, display_name: "acme-owner", created_at: AT, work_project_id }));
  return { e, team, project, session, secret, auths, destination, show, user, response: () => last };
}

describe("今の設定に足した値", () => {
  it("何も設定していなければ、無いことを返す", async () => {
    const w = await setup();
    expect(await w.show()).toMatchObject({ ndf_home: false, has_notification_target: false, secrets: [], machines: [{ machine_id: MCH, ndf_auths: null }] });
  });

  it("ndf-home と通知先の有無・リポジトリ・共有文書の置き場・動いているセッション・NDF の認証の状態を返す", async () => {
    const w = await setup();
    w.team(WORK_TEAM, OWNER, "owner", "ndf-home");
    w.project(WORK_PRJ, WORK_TEAM, "ndf-home", ["acme/ndf-home"]);
    w.user(WORK_PRJ);
    w.destination(OWNER);
    w.session(0x52, { name: "止めた", state: "stopped" });
    w.auths(MCH, [
      { kind: "github", name: null, state: "ready", usage_percent: null, resets_at: null },
      { kind: "claude", name: "main", state: "relogin", usage_percent: 40, resets_at: null, account: ACCOUNT },
    ]);

    const settings = await w.show();
    expect(settingPlanResponse.safeParse(bodyOf(w.response())).success).toBe(true);
    expect(settings).toMatchObject({ ndf_home: true, has_notification_target: true });
    expect(settings.projects.find((project) => project.project_id === PRJ)).toEqual({
      project_id: PRJ,
      team_id: TEAM,
      name: "acme-web",
      repositories: [{ github_repo: "acme/web", primary: true }, { github_repo: "acme/api", primary: false }],
      shared_documents: "acme/docs",
      sessions: [{ session_id: SES, machine_id: MCH, name: "ミッション" }],
    });
    expect(settings.projects.find((project) => project.project_id === WORK_PRJ)).toMatchObject({ shared_documents: null, sessions: [] });
    // メールアドレスと使用率は返さない
    expect(settings.machines[0]!.ndf_auths).toEqual([{ kind: "github", name: null, state: "ready" }, { kind: "claude", name: "main", state: "relogin" }]);
  });

  it("シークレットは名前・種類・置き場・渡し方・値の有無だけを返し、値も暗号文も説明も返さない", async () => {
    const w = await setup();
    w.secret(OWNER, "ACME_USER_TOKEN", { project_ids: [PRJ] });
    w.secret(TEAM, "ACME_TEAM_CONFIG", { kind: "file", delivery: "always", has_value: false });
    w.secret(PRJ, "ACME_PROJECT_TOKEN", { team_id: TEAM });
    const { secrets } = await w.show();
    expect(secrets).toEqual([
      { holder: "user", name: "ACME_USER_TOKEN", kind: "env", delivery: "ask", has_value: true },
      { holder: "team", team_id: TEAM, name: "ACME_TEAM_CONFIG", kind: "file", delivery: "always", has_value: false },
      { holder: "project", project_id: PRJ, name: "ACME_PROJECT_TOKEN", kind: "env", delivery: "ask", has_value: true },
    ]);
    const bytes = new TextEncoder().encode(VALUE);
    for (const leaked of [VALUE, Buffer.from(bytes).toString("base64"), JSON.stringify(bytes)]) expect(w.response().body).not.toContain(leaked);
  });

  it("本人のシークレットは、読むセッションのアカウントグループのものと「どのグループでも使う」ものだけを返す", async () => {
    const w = await setup();
    const [a, b] = [`acg_${uuid(0xa)}`, `acg_${uuid(0xb)}`] as const;
    w.e.table.seed("users", writeRow(accountGroupsCodec, { ...common, user_id: OWNER, default_name: "default", groups: [{ group_id: a, name: "取引先 A" }, { group_id: b, name: "取引先 B" }] }));
    w.secret(OWNER, "HIDDEN_FIRST_TOKEN");
    w.secret(OWNER, "ACME_A_TOKEN", { account_group: a });
    w.secret(OWNER, "HIDDEN_B_TOKEN", { account_group: b });
    w.secret(OWNER, "ACME_SHARED_TOKEN", { account_group: "any" });
    w.session(0x51, { name: "ミッション", account_group: a, consultation: { theme_id: `thm_${uuid(0x71)}`, web: false, mission: true } as SessionContainerRow["consultation"] & object });
    expect((await w.show()).secrets?.map(({ name }) => name)).toEqual(["ACME_A_TOKEN", "ACME_SHARED_TOKEN"]);
    expect(w.response().body).not.toMatch(/HIDDEN|取引先/);
  });

  it("見えないチームとプロジェクトのもの・前のチームが登録したシークレット・ほかの人の PC と通知先は、混ざらない", async () => {
    const w = await setup();
    const before = await w.show();
    w.secret(OTHER_TEAM, "HIDDEN_TEAM_TOKEN");
    w.secret(OTHER_PRJ, "HIDDEN_PROJECT_TOKEN", { team_id: OTHER_TEAM });
    w.secret(PRJ, "HIDDEN_PREVIOUS_TOKEN", { team_id: OTHER_TEAM });
    w.secret(MEMBER, "HIDDEN_MEMBER_TOKEN");
    w.session(0x53, { project_id: OTHER_PRJ, team_id: OTHER_TEAM, name: "見えないセッション" });
    w.session(0x54, { machine_id: MEMBER_MCH, name: "ほかの人のセッション" });
    w.auths(MEMBER_MCH, [{ kind: "github", name: null, state: "ready", usage_percent: null, resets_at: null }]);
    w.destination(MEMBER);
    // 席の無いチームへ移った後の ndf-home は、登録してあると言わない
    w.user(OTHER_PRJ);
    expect(await w.show()).toEqual(before);
  });
});

describe("前の版の nd ランタイム", () => {
  it("足した値を読めると知らせない nd ランタイムには、前と同じ形だけを返す", async () => {
    const w = await setup();
    w.secret(OWNER, "ACME_USER_TOKEN");
    w.destination(OWNER);
    // 0.x・ほかの機能だけを知らせる版のどちらも
    for (const features of ["", "mission,repository_prepare"]) expect(beforeDetails.safeParse(await w.show(features)).error, features).toBeUndefined();
    // 足した値を載せると、前の版は読めない。上の確かめが効いていることを見る
    expect(beforeDetails.safeParse(await w.show()).success).toBe(false);
  });
});
