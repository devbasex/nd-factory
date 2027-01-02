import { developmentSettingChange, importSettingChange, sessionSettingChange, settingChange, settingPlanCodec, type SettingPlanChange, type SettingPlanRow } from "@nd-factory/contracts/rows/local/setting-proposals";
import { githubInstallationCodec } from "@nd-factory/contracts/rows/projects";
import { globalFlagCodec, type UsageCount } from "@nd-factory/contracts/rows/saas";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { describe, expect, it } from "vitest";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { countFeatureUsage } from "../../src/modules/saas/feature-usage.ts";
import { delegation, human, INC, MCH, MEMBER, MEMBER_MCH, OTHER_PRJ, OTHER_TEAM, OWNER, PRJ, refusal, SES, T0, TEAM, uuid, world } from "./world.ts";

// 設定の案の読み出し・確定（#1598。docs/nd-factory/detail/setting-plans.md の「設定の案」）。案の受け取りのテストは setting-plans-create.test.ts にあり、ここでは案の行を直に置く

const NOT_FOUND = refusal(404, "not_found");
const MISMATCH = refusal(409, "state_mismatch");
const ME = human(OWNER);
const PLAN = `spl_${uuid(0x80)}`;
const at = (ms: number) => new Date(ms).toISOString();

type Change = SettingPlanChange["change"];
type Planned = readonly [change: Change, before?: SettingPlanChange["before"]];

const app = {
  installation: async () => ({ account: "acme", suspended: false, repositories: [{ repository_id: 1, name: "acme/new-site", private: true }] }),
} as unknown as GithubApp;

const setup = () => {
  const logs: string[] = [];
  const w = world({ github: app, encrypt: async () => ({ ciphertext: new Uint8Array([1]) }), logSink: (line) => logs.push(line) });
  w.table.seed("projects", writeRow(githubInstallationCodec, { schema_version: 1, version: 1, incarnation: INC, team_id: TEAM, user_id: OWNER, installation_id: 1001, repository_ids: [1], linked_at: at(T0) }));
  const plan = (planned: readonly Planned[], over: Partial<SettingPlanRow> = {}) => {
    const changes = planned.map(([change, before = {}]): SettingPlanChange => ({ change, before, names: { team: null, project: null, machine: null }, state: over.direct === true ? "applied" : "open" }));
    w.table.seed("local", writeRow(settingPlanCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, plan_id: PLAN, machine_id: MCH, session_id: SES, direct: false, changes, created_at: at(T0), updated_at: at(T0), expire_at: T0 / 1000 + 86_400, ...over }));
  };
  const list = (principal = ME, item: object = {}) => w.read(principal, "setting_plans.list", { machine_id: MCH, session_id: SES, ...item });
  const apply = (index: number, change: object, principal = ME) => w.call(principal, "setting_plans.apply", { plan_id: PLAN, index, change });
  const states = async () => ((await list()).items[0]!["changes"] as { state: string }[]).map((change) => change.state);
  const audits = () => w.table.rows("audit") as Record<string, unknown>[];
  // 案の行と設定の行の全部。断った確定が何も書かないことを見る
  const rows = () => JSON.stringify((["local", "teams", "projects", "users"] as const).map((table) => w.table.rows(table)));
  return { ...w, logs, plan, list, apply, states, audits, rows };
};

const CREATE: Planned = [{ kind: "project_create", team_id: TEAM, name: "新しいサイト", primary_repository: "acme/new-site" }];
const INVITE: Planned = [{ kind: "invitation_create", team_id: TEAM, email: "ops@example.com", role: "member" }];

describe("設定の案を確定する", () => {
  it("1 件ずつ確定すると変わる。どの案を確定し、どの対象を変えたかは操作の記録に残り、案の中身は記録にもログにも出ない", async () => {
    const w = setup();
    w.plan([CREATE, INVITE]);
    expect(await w.states()).toEqual(["open", "open"]);
    // 人が案の名前を直してから確定できる
    const made = await w.apply(0, { ...CREATE[0], name: "acme-shop" });
    expect(made).toMatchObject({ ok: true, item: { plan_id: PLAN, index: 0, project_id: expect.stringMatching(/^prj_/) } });
    expect(await w.states()).toEqual(["applied", "open"]);
    expect(await w.apply(1, INVITE[0])).toMatchObject({ ok: true, item: { plan_id: PLAN, index: 1 } });
    expect((await w.read(ME, "projects.list", {})).items.map((project) => project["name"])).toContain("acme-shop");
    expect((await w.read(ME, "invitations.list", { team_id: TEAM })).items).toMatchObject([{ email: "ops@example.com" }]);
    const targets = w.audits().filter((row) => row["operation"] === "setting_plans.apply").map((row) => row["target_ids"]);
    expect(targets).toEqual(expect.arrayContaining([expect.arrayContaining([PLAN, (made as unknown as { item: { project_id: string } }).item.project_id])]));
    for (const text of ["acme-shop", "ops@example.com"]) expect(JSON.stringify([w.audits(), w.logs])).not.toContain(text);
  });

  it("シークレットの渡しでない種類を確定しても、機能の使われ方の secret_shares は増えない（#3913）", async () => {
    const w = setup();
    w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "secret_shares", on: true, updated_at: at(T0) }));
    w.plan([CREATE, INVITE]);
    for (const [index, [change]] of [CREATE, INVITE].entries()) expect(await w.apply(index, change)).toMatchObject({ ok: true });
    w.now.ms += 86_400_000;
    await countFeatureUsage(w);
    const days = w.table.rows("saas").filter((row) => String(row["sk"]).startsWith("DAY#"));
    const usesOf = (kind: "flags" | "operations", name: string) => days.flatMap((row) => row[kind] as UsageCount[]).filter((count) => count.name === name).reduce((sum, { uses }) => sum + uses, 0);
    expect(usesOf("operations", "setting_plans.apply")).toBe(2);
    expect(usesOf("flags", "secret_shares")).toBe(0);
  });

  it("無い番号・案と違う種類や対象・もう確定した変更は、確定しない", async () => {
    const w = setup();
    w.plan([INVITE, CREATE]);
    const before = w.rows();
    expect(await w.apply(2, INVITE[0])).toEqual(MISMATCH);
    expect(await w.apply(0, CREATE[0])).toEqual(MISMATCH);
    expect(await w.apply(0, { ...INVITE[0], role: "owner" })).toEqual(MISMATCH);
    expect(w.rows()).toBe(before);

    expect(await w.apply(0, INVITE[0])).toMatchObject({ ok: true });
    const applied = w.rows();
    expect(await w.apply(0, INVITE[0])).toEqual(MISMATCH);
    expect(w.rows()).toBe(applied);
  });

  it("指したセッションの案だけを新しい順に出す。期限を過ぎた案は出さず、確定もできない", async () => {
    const w = setup();
    const [later, other] = [`spl_${uuid(0x81)}`, `spl_${uuid(0x82)}`];
    w.plan([INVITE]);
    w.plan([INVITE], { plan_id: later as SettingPlanRow["plan_id"] });
    w.plan([INVITE], { plan_id: other as SettingPlanRow["plan_id"], session_id: `ses_${uuid(0x83)}` as SettingPlanRow["session_id"] });
    expect((await w.list()).items.map((plan) => plan["plan_id"])).toEqual([later, PLAN]);
    w.now.ms += 86_401_000;
    expect((await w.list()).items).toEqual([]);
    expect(await w.apply(0, INVITE[0])).toEqual(NOT_FOUND);
  });
});

describe("今は AI が直に変える設定の、前に書いた案（#2541）", () => {
  const FORMER: readonly Planned[] = [
    [{ kind: "team_create", name: "acme-lab" }],
    [{ kind: "team_rename", team_id: TEAM, name: "acme-dev" }, { name: "acme" }],
    [{ kind: "project_create", team_change: 0, name: "acme-docs", primary_repository: "acme/new-site" }],
    [{ kind: "project_rename", project_id: PRJ, name: "acme-shop" }, { name: "acme-web" }],
    [{ kind: "account", time_zone: "Asia/Tokyo" }, { time_zone: "UTC" }],
    [{ kind: "machine_team", machine_id: MCH, team_id: TEAM, use: "off_keep" }, { use: "on" }],
    [{ kind: "machine_concurrency", machine_id: MCH, container: 4, machine: 8 }, { container: null, machine: null }],
    [{ kind: "session_create", project_change: 2, machine_id: MCH, repository: "acme/new-site", name: "最初の版", first_message: "README を書いてください。" }],
  ];

  it("一覧で読めるが、確定はできず、何も変わらない", async () => {
    const w = setup();
    w.plan(FORMER);
    expect((await w.list()).items[0]!["changes"]).toMatchObject(FORMER.map(([change]) => ({ change, state: "open" })));
    const before = w.rows();
    for (const [index, [change]] of FORMER.entries()) expect(await w.apply(index, change), change.kind).toMatchObject({ ok: false });
    // 作るチームを後から選んでも、確定しない
    expect(await w.apply(2, { ...CREATE[0], name: "acme-docs" })).toEqual(MISMATCH);
    expect(w.rows()).toBe(before);
  });

  it("確定なしで変えた前の行も読める", async () => {
    const w = setup();
    w.plan([[{ kind: "account", color_theme: "dark-modern" }, { color_theme: "standard" }]], { direct: true });
    expect((await w.list()).items).toMatchObject([{ direct: true, changes: [{ state: "applied" }] }]);
    expect(await w.apply(0, { kind: "account", color_theme: "dark-modern" })).toEqual(MISMATCH);
  });
});

describe("自分のプロジェクトの設定を変える種類と、後の版が書く預けた値の登録（#3984）", () => {
  const SECRET = { target: { holder: "project", project_id: PRJ }, name: "ACME_API_KEY" } as const;
  const ENTRY = { kind: "secret_entry", place: { holder: "project", project_id: PRJ }, name: "ACME_SIGNING_KEY", secret_kind: "env", delivery: "ask" } as const;
  const LATER: readonly Change[] = [
    { kind: "secret_update", ...SECRET, delivery: "always" },
    { kind: "secret_delete", ...SECRET },
    { kind: "repository_remove", project_id: PRJ, github_repo: "acme/docs" },
    { kind: "repository_documents", project_id: PRJ, github_repo: "acme/docs", doc_branch: null, doc_paths: ["docs"] },
    { kind: "seat_update", team_id: TEAM, user_id: MEMBER, role: "owner" },
    { kind: "seat_delete", team_id: TEAM, user_id: MEMBER },
    { kind: "cloud_federation", project_id: PRJ, aws: null },
    { ...ENTRY, held: `hld_${uuid(0x95)}` },
  ];

  it("一覧で読め、ほかの案も一緒に返る", async () => {
    const w = setup();
    w.plan([...LATER.map((change): Planned => [change]), INVITE]);
    expect((await w.list()).items).toMatchObject([{ changes: [...LATER, INVITE[0]].map((change) => ({ change, state: "open" })) }]);
  });

  it("預けた値の案は、held を外し、値のあるシークレットの ID を添えても確定できず、何も変わらない", async () => {
    const w = setup();
    const held = LATER.at(-1)!;
    w.plan([[held]]);
    const made = (await w.call(ME, "secrets.create", { holder: "project", project_id: PRJ, name: ENTRY.name, kind: "env", delivery: "ask", description: "見本の用途", value: "example-secret-value" })) as unknown as { item: { secret_id: string } };
    const everything = () => JSON.stringify([w.rows(), w.table.rows("secrets")]);
    const before = everything();
    expect(await w.apply(0, held)).toMatchObject({ ok: false });
    expect(await w.apply(0, { ...ENTRY, secret_id: made.item.secret_id })).toEqual(MISMATCH);
    expect(everything()).toBe(before);
  });
});

describe("本人の権限を超えない（I46）", () => {
  it("ほかのチーム・プロジェクト・PC の変更は、無いものと同じ 404 で断り、何も書かない", async () => {
    const changes = (team_id: string, project_id: string, machine_id: string) =>
      [
        { ...CREATE[0], team_id },
        { ...INVITE[0], team_id },
        { kind: "project_archive", project_id },
        { kind: "machine_delete", machine_id, removal_kind: "no_longer_used" },
      ].map((change): Planned => [settingChange.parse(change)]);
    for (const planned of [changes(OTHER_TEAM, OTHER_PRJ, MEMBER_MCH), changes(`team_${uuid(0x90)}`, `prj_${uuid(0x91)}`, `mch_${uuid(0x92)}`)]) {
      const w = setup();
      w.plan(planned);
      const before = w.rows();
      for (const [index, [change]] of planned.entries()) expect(await w.apply(index, change), change.kind).toEqual(NOT_FOUND);
      expect(w.rows()).toBe(before);
    }
  });

  it("持ち主でなくなったチームの変更は、フロントと同じ理由で断る", async () => {
    const w = setup();
    w.plan([INVITE]);
    w.seat(TEAM, OWNER, "member");
    expect(await w.apply(0, INVITE[0])).toEqual(refusal(403, "role_insufficient"));
    await w.unseat(TEAM, OWNER);
    expect(await w.apply(0, INVITE[0])).toEqual(NOT_FOUND);
  });

  it("登録できないリポジトリは断り、案は確定を待つまま残る", async () => {
    const w = setup();
    const create: Change = { kind: "project_create", team_id: TEAM, name: "x", primary_repository: "acme/unknown" };
    w.plan([[create]]);
    const before = w.rows();
    expect(await w.apply(0, create)).toEqual(refusal(409, "repository_not_allowed"));
    expect(w.rows()).toBe(before);
  });
});

describe("確定は、本人の操作だけで起きる（I47）", () => {
  it("ほかの人と委任からは、案を読めず、確定もできない", async () => {
    const w = setup();
    w.plan([INVITE]);
    const before = w.rows();
    for (const principal of [human(MEMBER), delegation(OWNER)]) expect(await w.list(principal)).toEqual(NOT_FOUND);
    expect(await w.apply(0, INVITE[0], human(MEMBER))).toEqual(NOT_FOUND);
    expect(await w.apply(0, INVITE[0], delegation(OWNER))).toMatchObject({ status: 403, reason: "human_only" });
    expect(w.rows()).toBe(before);
  });

  it("会話の AI が案に書けるのは、割り当てと見られる範囲を変える種類（K6）・消すと戻せない種類（K7）・シークレットの入力・シークレットの移動・シークレットの渡しだけである", () => {
    const kindsOf = (union: { readonly options: readonly { readonly shape: { readonly kind: { readonly value: string } } }[] }) => union.options.map((option) => option.shape.kind.value).toSorted();
    const confirmed = ["project_transfer", "project_transfer_accept", "project_archive", "invitation_create", "shared_document_place", "work_repository_create", "work_repository_update", "work_repository_delete", "account_delete", "team_delete", "machine_delete", "session_delete", "secret_share"];
    // シークレットは、値の欄の無い secret_entry・secret_share と、移す先の欄の無い secret_move だけがある（packages/contracts/test/secret-entry.test.ts）
    expect(kindsOf(sessionSettingChange)).toEqual(["project_create", "repository_add", ...confirmed, "secret_entry", "secret_move"].toSorted());
    expect(kindsOf(developmentSettingChange)).toEqual(["project_create", "repository_add", "session_create"]);
    // 取り込みの案は、PC とセッションを指す種類と PC から転送を持たない
    const imported = ["team_create", "team_rename", "project_create", "project_rename", "account", "ndf_user_setting", "notification_target", "solo_team_create", "repository_add"];
    expect(kindsOf(importSettingChange)).toEqual([...imported, "shared_document_place"].toSorted());
    // 行は、このほかに PC から転送の案と、前に書いた案だけにある種類と、開発のセッションの AI だけが書く種類も読める
    const own = ["secret_update", "secret_delete", "repository_remove", "repository_documents", "seat_update", "seat_delete", "cloud_federation"];
    expect(kindsOf(settingChange)).toEqual([...confirmed, "secret_entry", "secret_move", "secret_transfer", ...imported, "machine_team", "machine_concurrency", "session_create", ...own].toSorted());
  });

  it("人に限ったままの操作は、案の種類に無い", () => {
    const kinds = [
      { kind: "project_transfer", project_id: PRJ, team_id: TEAM },
      { kind: "seat_update", team_id: TEAM, role: "owner" },
      { kind: "machine_create", name: "x" },
      { kind: "approval_answer", answer: "approved" },
      { kind: "secret", name: "ACME_API_TOKEN", value: "example-secret-value" },
    ];
    for (const change of kinds) expect(settingChange.safeParse(change).success, change.kind).toBe(false);
  });

  it("プロジェクトを作るチームは、確定で選んだものだけを見る。本人が見られないチームなら、案に何と書いてあっても 404 で断る（P2）", async () => {
    const w = setup();
    w.plan([CREATE]);
    const before = w.rows();
    expect(await w.apply(0, { ...CREATE[0], team_id: OTHER_TEAM })).toEqual(NOT_FOUND);
    expect(w.rows()).toBe(before);
  });
});
