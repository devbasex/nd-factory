import type { ProposedSettingChange } from "@nd-factory/contracts/rows/local/setting-proposals";
import type { SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { githubInstallationCodec } from "@nd-factory/contracts/rows/projects";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { describe, expect, it, vi } from "vitest";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { createApiScope } from "../../src/entries/api-fn.ts";
import { createLocalHandlers } from "../../src/modules/local/index.ts";
import { settingPlansCreate } from "../../src/modules/local/setting-plans.ts";
import { machineAuditItem } from "../../src/modules/machines/machine-auth.ts";
import { createOperate } from "../../src/modules/operate.ts";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { createProjectHandlers } from "../../src/modules/projects/index.ts";
import { human, INC, MCH, OTHER_PRJ, OWNER, PRJ, refusal, SES, T0, TEAM, uuid, world } from "./world.ts";

// 開発のセッションからの設定の案（#3673。docs/nd-factory/mission-setting-plans.md の「開発のセッションから出す案」）

const ME = human(OWNER);
const CREATE = { kind: "project_create", name: "新しいサイト", primary_repository: "acme/new-site" } as const;
const ADD = { kind: "repository_add", github_repo: "acme/guide" } as const;
const START = { kind: "session_create", repository: "acme/web", name: "移した後の直し", first_message: "README を読んでください。" } as const;
const CONSULTATION = { theme_id: `thm_${uuid(0x71)}`, web: false };

const REPOSITORIES = ["acme/new-site", "acme/guide"].map((name, index) => ({ repository_id: index + 1, name, private: true }));
const app = {
  clientId: "acme-client",
  slug: "acme-nd-factory",
  exchangeCode: async () => "acme-user-token",
  installationsOfUser: async () => [{ installation_id: 1001, account: "acme", selection: "all", repositories: REPOSITORIES }],
  installation: async () => ({ account: "acme", state: "active", repositories: REPOSITORIES }),
} as unknown as GithubApp;

function setup(over: Partial<SessionContainerRow> = {}) {
  const w = world({ github: app });
  w.machine(MCH, OWNER, { containers: "ready", enabled_team_ids: [TEAM] });
  w.session(over);
  w.table.seed("projects", writeRow(githubInstallationCodec, { schema_version: 1, version: 1, incarnation: INC, team_id: TEAM, user_id: OWNER, installation_id: 1001, repository_ids: [1, 2], linked_at: new Date(T0).toISOString() }));
  const machineDb = grantedDb(w.db);
  // 案を受ける間に、GitHub へ非公開かを聞いたら数える
  const isPrivateRepository = vi.fn(async () => true);
  const handlers = { ...createProjectHandlers({ github: app, visibleProjects: async () => [], isPrivateRepository, clock: w.clock, webOrigin: "https://app.example.com" }), ...createLocalHandlers({ isPrivateRepository }) };
  const operate = createOperate({ scope: createApiScope(machineDb), handlers: () => handlers });
  const audit = (more: object) => machineAuditItem({ clock: w.clock }, { userId: OWNER, machineId: MCH, requestId: "req-1", operation: "machine.setting_plans.create", status: 200, reasons: [], outcome: "ok", targetIds: {}, ...more });
  const plan = (...changes: ProposedSettingChange[]) => settingPlansCreate({ operate }, machineDb, w.clock, { machine_id: MCH, user_id: OWNER }, { session_id: SES, changes }, audit, { detailed: false, project: false });
  const planned = async (...changes: ProposedSettingChange[]): Promise<string> => {
    const result = await plan(...changes);
    if (result.result !== "planned") throw new Error(JSON.stringify(result));
    return result.plan_id;
  };
  const changesOf = async (planId: string) => {
    const { items } = await w.read(ME, "setting_plans.list", { machine_id: MCH, session_id: SES });
    return items.find((item) => item["plan_id"] === planId)!["changes"] as { change: Record<string, unknown>; names: object; state: string }[];
  };
  const apply = (plan_id: string, index: number, change: object) => w.call(ME, "setting_plans.apply", { plan_id, index, change });
  /** 設定とセッションの行。案の行と、カードを読み直させる番号の行（MARK#）は、案を受けると変わるので除く */
  const settled = () => JSON.stringify([w.table.rows("teams"), w.table.rows("projects"), (w.table.rows("local") as { sk: string }[]).filter(({ sk }) => !/^(SETTING_PLAN|MARK)#/.test(sk))]);
  const sessions = () => (w.table.rows("local") as Record<string, unknown>[]).filter((row) => row["first_message"] !== undefined);
  return { ...w, plan, planned, changesOf, apply, settled, sessions, isPrivateRepository };
}
const refused = (reason: string, index: number | null = 0) => ({ result: "refused", reason, index });

describe("開発のセッションから出す設定の案", () => {
  it("3 つの案を受けるだけでは何も変わらず、GitHub にも聞かない。本人が確定したものだけが行われる", async () => {
    const w = setup();
    const before = w.settled();
    const id = await w.planned(CREATE, ADD, START);
    expect(w.settled()).toBe(before);
    expect(w.isPrivateRepository).not.toHaveBeenCalled();

    // 対象のプロジェクトと PC は、サーバーが案のセッションから決める
    const add = { ...ADD, project_id: PRJ };
    const start = { ...START, project_id: PRJ, machine_id: MCH };
    const changes = await w.changesOf(id);
    expect(changes.map(({ change, state }) => [change, state])).toEqual([[CREATE, "open"], [add, "open"], [start, "open"]]);
    expect(changes[2]!.names).toMatchObject({ project: "acme-web", machine: expect.any(String) });

    expect(await w.apply(id, 2, start)).toMatchObject({ ok: true, item: { plan_id: id, index: 2, session_id: expect.stringMatching(/^ses_/) } });
    expect(w.sessions()).toMatchObject([{ project_id: PRJ, machine_id: MCH, repository: "acme/Web", name: START.name, first_message: START.first_message, state: "preparing" }]);
    expect((await w.changesOf(id)).map(({ state }) => state)).toEqual(["open", "open", "applied"]);

    expect(await w.apply(id, 1, add)).toMatchObject({ ok: true });
    expect(await w.apply(id, 0, { ...CREATE, team_id: TEAM })).toMatchObject({ ok: true });
    expect(w.table.rows("projects")).toEqual(expect.arrayContaining([expect.objectContaining({ github_repo: "acme/guide", project_id: PRJ }), expect.objectContaining({ name: CREATE.name, current_team_id: TEAM })]));
  });

  it("本人が読んだ案と違うセッションの開始は、確定できない", async () => {
    const w = setup();
    const id = await w.planned(START);
    const start = { ...START, project_id: PRJ, machine_id: MCH };
    const before = w.settled();
    for (const over of [{ first_message: "別の文" }, { name: "別の名前" }, { repository: "acme/docs" }, { branch: "other" }]) expect(await w.apply(id, 0, { ...start, ...over }), JSON.stringify(over)).toEqual(refusal(409, "state_mismatch"));
    expect(w.settled()).toBe(before);
  });

  it("作るプロジェクトのセッションは、この会話の案で本人が作った後だけ受ける。元のプロジェクトのサブのリポジトリでも、作ったプロジェクトで始める", async () => {
    const w = setup();
    const start = { ...START, repository: "acme/new-site" } as const;
    expect(await w.plan(CREATE, start)).toEqual(refused("not_own_project", 1));
    await w.apply(await w.planned({ ...ADD, github_repo: "acme/new-site" }), 0, { ...ADD, github_repo: "acme/new-site", project_id: PRJ });
    const created = await w.apply(await w.planned(CREATE), 0, { ...CREATE, team_id: TEAM });
    const projectId = created.item["project_id"] as typeof PRJ;
    expect((await w.changesOf(await w.planned(start)))[0]!.change).toEqual({ ...start, project_id: projectId, machine_id: MCH });
    // 登録していないリポジトリは、プロジェクトを指しても始められない
    expect(await w.plan({ ...START, project_id: projectId, repository: "acme/unknown" })).toEqual(refused("repo_not_in_project"));
  });

  it("自分のプロジェクトに関わらない案と、3 つのほかの案は、理由を付けて断り、案を残さない", async () => {
    const w = setup();
    const before = w.table.rows("local").length;
    const others: [ProposedSettingChange, string][] = [
      [{ ...ADD, project_id: OTHER_PRJ }, "not_own_project"],
      [{ ...START, project_id: OTHER_PRJ }, "not_own_project"],
      [{ ...START, repository: "acme/unknown" }, "not_own_project"],
      [{ kind: "project_archive", project_id: PRJ }, "not_in_development"],
      [{ kind: "invitation_create", team_id: TEAM, email: "ops@example.com", role: "member" }, "not_in_development"],
      [{ kind: "session_delete", machine_id: MCH, session_id: SES }, "not_in_development"],
      [{ kind: "secret_entry", place: { holder: "project", project_id: PRJ }, name: "ACME_API_TOKEN", secret_kind: "env", delivery: "ask", description: "作業に使う" }, "not_in_development"],
    ];
    for (const [change, reason] of others) expect(await w.plan(CREATE, change), change.kind).toEqual(refused(reason, 1));
    expect(w.table.rows("local")).toHaveLength(before);
  });

  it("今の設定は読めない。テーマの相談からは、案も出せない", async () => {
    expect(await setup().plan()).toEqual(refused("not_mission", null));
    expect(await setup({ consultation: CONSULTATION }).plan(CREATE)).toEqual(refused("not_mission", null));
  });
});

describe("ミッションのセッションの案は変わらない", () => {
  it("セッションの開始と、プロジェクトを指さないリポジトリの追加は受けない", async () => {
    const w = setup({ consultation: { ...CONSULTATION, mission: true } });
    expect(await w.plan(START)).toEqual(refused("starts_directly"));
    expect(await w.plan(ADD)).toEqual(refused("item_invalid"));
    expect(await w.plan({ ...ADD, project_id: PRJ })).toMatchObject({ result: "planned" });
  });
});
