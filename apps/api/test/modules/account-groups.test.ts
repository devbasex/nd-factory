import { writeRow } from "@nd-factory/contracts/row-codec";
import { accountGroupsCodec } from "@nd-factory/contracts/rows/account-groups";
import type { MachineRow, SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { secretKey, type SecretRow, secretWriterOf } from "@nd-factory/contracts/rows/secrets";
import { userCodec } from "@nd-factory/contracts/rows/users";
import type { Principal } from "@nd-factory/core/auth";
import { createOpeningKey } from "@nd-factory/core/sealed-code";
import { describe, expect, it } from "vitest";
import { sessionReportsCreate, sessionSecretsWanted } from "../../src/modules/local/containers.ts";
import { chooseSecrets, deliverSecrets, machineSecretNames } from "../../src/modules/local/session-secrets.ts";
import { moveWrites } from "../../src/modules/local/session-moves.ts";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { repositoriesOf } from "../../src/modules/projects/rows.ts";
import { delegation, human, id, INC, MCH, MCH2, MEMBER, mission, OTHER_TEAM, OWNER, PRJ, refusal, SES, TEAM, uuid, world } from "./world.ts";

// アカウントグループを取り違えない守りのうち、シークレットの分（docs/nd-factory/work-teams.md の「取り違えない守り」）。
// 消したアカウントグループのものも並べるので、行を置いて確かめる。足す・入れる・移す操作は account-group-operations.test.ts、コネクタの分は connector-proofs.test.ts と connector-fn.test.ts にある

const ME = human(OWNER);
const AT = "2026-12-01T00:00:00.000Z";
const WORK = id("prj", 0x20);
const NEXT_PRJ = id("prj", 0x21);
const [A, B] = [`acg_${uuid(0xa)}`, `acg_${uuid(0xb)}`] as const;
type Group = SecretRow["account_group"];

function setup({ groups = [A, B], on = true }: { groups?: readonly string[]; on?: boolean } = {}) {
  const github = { contents: async () => ({ query: async () => ({ visibility: "PRIVATE" }) }) } as unknown as GithubApp;
  const w = world({ github, encrypt: async (value) => ({ ciphertext: new Uint8Array(Buffer.from(value)) }) });
  const turn = (value: boolean) => w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "account_groups", on: value, updated_at: AT }));
  turn(on);
  w.project(WORK, TEAM);
  for (const [n, project_id, github_repo] of [[0x20, WORK, "acme/ndf-home"], [0x21, NEXT_PRJ, "acme/next"]] as const) {
    w.table.seed("projects", writeRow(repositoryCodec, { schema_version: 1, version: 1, incarnation: INC, repo_id: id("repo", n), project_id, github_repo, installation_id: 1001, primary: true, added_at: AT }));
  }
  w.table.seed("users", writeRow(userCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, login_count: 1, display_name: "acme-dev", created_at: AT, work_project_id: WORK }));
  for (const machine of [MCH, MCH2]) w.machine(machine, OWNER, { containers: "ready", runtime_features: ["consultation", "consultation_diff", "mission", "account_secrets", "session_move"] });
  // 追加したアカウントグループ。空なら、行の無い人
  const own = (ids: readonly string[]) =>
    w.table.seed("users", writeRow(accountGroupsCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, default_name: "default", groups: ids.map((group_id) => ({ group_id, name: "acme" })) }));
  if (groups.length > 0) own(groups);

  const change = (secret_id: string, over: Partial<SecretRow>) => {
    const key = secretKey({ holder_id: OWNER, secret_id });
    const { account_group: _before, ...row } = w.table.row("secrets", key) as unknown as SecretRow;
    const next = { ...row, ...over };
    w.table.seed("secrets", writeRow(secretWriterOf(next), next));
  };
  const move = (secret_id: string, account_group: Group) => change(secret_id, account_group === undefined ? {} : { account_group });
  let made = 0;
  // 消したアカウントグループのものも置けるよう、初めのものに別の名前で登録してから行を直す。値は「名前@グループ」
  const secret = async (name: string, account_group: Group, over: object = {}): Promise<string> => {
    const label = { [A]: "a", [B]: "b", any: "any" }[account_group ?? ""] ?? "first";
    const created = await w.call(ME, "secrets.create", { holder: "user", account_group: "default", project_ids: [PRJ], name: `ACME_TMP_${(made += 1)}`, kind: "env", delivery: "always", description: "見本の用途", value: `${name}@${label}`, ...over });
    expect(created).toMatchObject({ ok: true });
    const secret_id = created.item["secret_id"] as string;
    change(secret_id, { name, ...(account_group === undefined ? {} : { account_group }) });
    return secret_id;
  };
  /** 初めのもの・A・B・「どのグループでも使う」に 1 つずつ */
  const four = async () => ({ first: await secret("FIRST", undefined), a: await secret("ONLY_A", A), b: await secret("ONLY_B", B), any: await secret("SHARED", "any") });

  const machineRow = (machine: string = MCH) => w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${machine}` }) as unknown as MachineRow;
  const rowOf = (session_id: string = SES, machine: string = MCH) => w.table.row("local", { pk: `MACHINE#${machine}`, sk: `CONTAINER#${session_id}` }) as unknown as SessionContainerRow;
  const receive = async (session_id: string = SES) => {
    const key = await createOpeningKey("session-secrets");
    const got = await deliverSecrets(w.db, machineRow(), { session_id: session_id as never, generation: rowOf(session_id).generation, public_key: key.publicKey }, w.now.ms, async ({ ciphertext }) => Buffer.from(ciphertext).toString("utf8"));
    return got.ok ? (JSON.parse(await key.open(got.sealed)) as { value: string }[]).map(({ value }) => value).sort() : got.refusal;
  };
  const wanted = () => sessionSecretsWanted(w.db, { row: machineRow() }, w.now.ms);
  const choose = async (accountGroup: SessionContainerRow["account_group"], asked?: string[]) =>
    chooseSecrets(w.db, { userId: OWNER, projectId: PRJ, teamId: TEAM, accountGroup }, (await repositoriesOf(w.db, PRJ))[0]!.row, asked, async () => true);
  // 置いた組のまま動いているプロジェクトのセッション
  const running = (account_group: SessionContainerRow["account_group"], ids: readonly string[], over: Partial<SessionContainerRow> = {}) =>
    w.session({ ...(account_group === undefined ? {} : { account_group }), secret_ids: ids as never, live_secrets: true, resumed_at: new Date(w.now.ms).toISOString(), ...over });
  const consultation = { theme_id: `thm_${uuid(1)}`, web: false, mission: true } as never;
  const missionIn = (account_group: SessionContainerRow["account_group"], over: Partial<SessionContainerRow> = {}) =>
    w.session({ project_id: WORK, repository: "acme/ndf-home", consultation, ...(account_group === undefined ? {} : { account_group }), live_secrets: true, instruction: "start", state: "preparing", ...over });
  const resume = (item: object = {}) => w.read(ME, "session_containers.resume", { machine_id: MCH, session_id: SES, ...item });
  // 2 つの始める操作。どちらも同じ決まりで、行のアカウントグループを決める
  const starts = {
    "session_containers.create": (item: object = {}, principal: Principal = ME) => w.call(principal, "session_containers.create", { project_id: PRJ, machine_id: MCH, repository: "acme/web", ...item }),
    "consultations.create": (item: object = {}, principal: Principal = ME) => w.call(principal, "consultations.create", { project_id: WORK, machine_id: MCH, ...item }),
  };
  const sessions = () => w.table.rows("local").filter((row) => String(row["sk"]).startsWith("CONTAINER#")).map((row) => row["session_id"]);
  return { ...w, turn, starts, sessions, own, move, change, secret, four, machineRow, rowOf, receive, wanted, choose, running, missionIn, resume };
}

describe("セッションの開始", () => {
  it("使えるのは、セッションと同じアカウントグループのものと「どのグループでも使う」ものだけで、使えない ID が 1 つでもあれば始めない", async () => {
    const w = setup();
    const { first, a, b, any } = await w.four();
    expect(await w.choose(A)).toEqual({ ok: true, ids: [a, any] });
    expect(await w.choose(B)).toEqual({ ok: true, ids: [b, any] });
    expect(await w.choose(undefined)).toEqual({ ok: true, ids: [first, any] });
    expect(await w.choose("none")).toEqual({ ok: true, ids: [any] });
    expect(await w.choose(A, [a, b])).toEqual({ ok: false, reason: "state_mismatch" });
    expect(await w.choose(A, [first])).toEqual({ ok: false, reason: "state_mismatch" });
  });

  it("2 つ以上の人が選ばずに始めると、none の印を付けて「どのグループでも使う」ものだけを渡し、一覧にもそれだけを出す", async () => {
    const w = setup();
    const { first, any } = await w.four();
    const start = (item: object = {}) => w.call(ME, "session_containers.create", { project_id: PRJ, machine_id: MCH, repository: "acme/web", ...item });
    expect((await w.read(ME, "session_secrets.list", { project_id: PRJ, repository: "acme/web" })).items.map((s) => s["secret_id"])).toEqual([any]);
    expect(await start({ secret_ids: [first, any] })).toEqual(refusal(409, "state_mismatch"));
    expect(w.table.rows("local").filter((row) => String(row["sk"]).startsWith("CONTAINER#"))).toEqual([]);
    const session = (await start()).item["session_id"] as string;
    expect(w.rowOf(session)).toMatchObject({ schema_version: 2, account_group: "none", secret_ids: [any] });
    expect(await w.receive(session)).toEqual(["SHARED@any"]);
  });

  it("2 つ以上の人が選ばずに始めたミッションのセッションにも、「どのグループでも使う」ものだけを渡す", async () => {
    const w = setup();
    await w.four();
    const session = (await w.call(ME, "consultations.create", { project_id: WORK, machine_id: MCH })).item["session_id"] as string;
    expect(w.rowOf(session)).toMatchObject({ schema_version: 2, account_group: "none" });
    expect(await w.receive(session)).toEqual(["SHARED@any"]);
  });

  it.each([["A", A, ["ONLY_A@a", "SHARED@any"]], ["none", "none", ["SHARED@any"]], ["初めの", undefined, ["FIRST@first", "SHARED@any"]]] as const)("%s アカウントグループのミッションのセッションに、ほかのグループのものは名前も届かない", async (_name, group, expected) => {
    const w = setup();
    await w.four();
    w.missionIn(group);
    expect(await w.receive()).toEqual(expected);
  });
});

describe.each(["session_containers.create", "consultations.create"] as const)("%s で指すアカウントグループ", (name) => {
  const AI = mission(OWNER);
  /** 始めたセッションの行の、アカウントグループの 2 つの列 */
  const started = async (w: ReturnType<typeof setup>, item: object = {}, principal: Principal = ME) => {
    const made = await w.starts[name](item, principal);
    expect(made).toMatchObject({ ok: true });
    const { account_group, account_group_inherited } = w.rowOf(made.item["session_id"] as string);
    return { account_group, account_group_inherited };
  };

  it("本人が指すと、行にその ID が残る。初めのものは default で指し、行に列を付けない", async () => {
    const w = setup();
    expect(await started(w, { account_group: B })).toEqual({ account_group: B });
    expect(await started(w, { account_group: "default" })).toEqual({});
  });

  it("省くと、2 つ以上の人では none になり、1 つの人では列が付かない", async () => {
    expect(await started(setup())).toEqual({ account_group: "none" });
    expect(await started(setup({ groups: [] }))).toEqual({});
  });

  it("ほかの人のものと無いものを指すと、同じ 404 になり、行ができない", async () => {
    const w = setup({ groups: [A] });
    w.table.seed("users", writeRow(accountGroupsCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: MEMBER, default_name: "default", groups: [{ group_id: B, name: "acme" }] }));
    for (const account_group of [B, `acg_${uuid(0xc)}`]) expect(await w.starts[name]({ account_group })).toEqual(refusal(404, "not_found"));
    expect(w.sessions()).toEqual([]);
  });

  it.each([["A", A, { account_group: A }], ["none", "none", { account_group: "none" }], ["初めの", undefined, {}]] as const)("AI が %s アカウントグループのセッションから省いて始めると、引き継いで印を付ける", async (_name, group, expected) => {
    const w = setup();
    w.missionIn(group);
    expect(await started(w, {}, AI)).toEqual({ ...expected, account_group_inherited: true });
  });

  it("AI は自分のセッションのものだけを指せる。ほかのものは、無いものと同じ 404 になり、行ができない", async () => {
    const w = setup();
    w.missionIn(A);
    for (const account_group of [B, "default", `acg_${uuid(0xc)}`]) expect(await w.starts[name]({ account_group }, AI)).toEqual(refusal(404, "not_found"));
    expect(w.sessions()).toEqual([SES]);
    expect(await started(w, { account_group: A }, AI)).toEqual({ account_group: A, account_group_inherited: true });
  });

  it("呼んだセッションの分からない AI が始めると、2 つ以上の人では none になり、引き継いだ印は付かない", async () => {
    const w = setup();
    expect(await started(w, {}, { kind: "mission", userId: OWNER, sessionId: null })).toEqual({ account_group: "none" });
    expect(await started(w, {}, AI)).toEqual({ account_group: "none" });
    expect(await w.starts[name]({ account_group: A }, AI)).toEqual(refusal(404, "not_found"));
  });

  it("トグルが Off の間は、指すと 404 feature_disabled になる。省けば始められ、2 つ以上の人では none のまま", async () => {
    const w = setup({ on: false });
    expect(await w.starts[name]({ account_group: A })).toEqual(refusal(404, "feature_disabled"));
    expect(w.sessions()).toEqual([]);
    expect(await started(w)).toEqual({ account_group: "none" });
  });

  it("始めた後に変える口は無く、再開でほかのものを指しても 400 で、行は始めたときのまま", async () => {
    const w = setup();
    const session_id = (await w.starts[name]({ account_group: A })).item["session_id"] as string;
    w.table.seed("local", { ...w.rowOf(session_id), state: "stopped", instruction: null });
    expect(await w.resume({ session_id, account_group: B })).toMatchObject({ ok: false, status: 400 });
    expect(await w.resume({ session_id })).toMatchObject({ ok: true });
    expect(w.rowOf(session_id)).toMatchObject({ state: "resuming", account_group: A });
  });
});

describe("アカウントグループを指した開始", () => {
  it("使えないシークレットの ID が 1 つでもあれば 409 で行ができず、省くと、そのグループの「いつも渡す」だけが渡る", async () => {
    const w = setup();
    const { first, a, b, any } = await w.four();
    const start = w.starts["session_containers.create"];
    for (const other of [b, first]) expect(await start({ account_group: A, secret_ids: [a, other] })).toEqual(refusal(409, "state_mismatch"));
    expect(w.sessions()).toEqual([]);
    const chosen = (await start({ account_group: A, secret_ids: [a, any] })).item["session_id"] as string;
    expect(await w.receive(chosen)).toEqual(["ONLY_A@a", "SHARED@any"]);
    const always = (await start({ account_group: B })).item["session_id"] as string;
    expect(await w.receive(always)).toEqual(["ONLY_B@b", "SHARED@any"]);
  });

  it("ミッションのセッションには、指したアカウントグループのものと「どのグループでも使う」ものだけが渡る", async () => {
    const w = setup();
    await w.four();
    const session = (await w.starts["consultations.create"]({ account_group: A })).item["session_id"] as string;
    expect(await w.receive(session)).toEqual(["ONLY_A@a", "SHARED@any"]);
  });

  it("テーマの相談の続きは、始めたときのアカウントグループのまま再開し、別のものを指すと 409 で動かさない", async () => {
    const w = setup();
    const theme_id = `thm_${uuid(2)}`;
    w.missionIn(A, { state: "stopped", instruction: null, consultation: { theme_id, web: false } as never });
    const go = w.starts["consultations.create"];
    expect(await go({ theme_id, account_group: B })).toEqual(refusal(409, "state_mismatch"));
    expect(w.rowOf()).toMatchObject({ state: "stopped", account_group: A });
    expect(await go({ theme_id })).toMatchObject({ ok: true, item: { session_id: SES } });
    expect(w.rowOf()).toMatchObject({ state: "resuming", account_group: A });
  });
});

describe("一覧に出すアカウントグループ", () => {
  const AI = mission(OWNER);
  // 範囲に「自分の手元のマシン」と、2 つのプロジェクトを選んだ委任
  const READS_LOCAL = { ...delegation(OWNER), scope: { projectIds: [PRJ, WORK], operations: "manage", localMachines: true } } as Principal;
  const listed = async (w: ReturnType<typeof setup>, principal: Principal) => (await w.read(principal, "session_containers.list", {})).items.map((row) => [row["account_group"], row["account_group_inherited"]]);

  it.each([["A", A, A], ["選ばずに始めた", "none", "none"], ["初めの", undefined, "default"]] as const)("%s セッションの一覧で、本人には使っているものと、AI が引き継いだ印が返る", async (_name, group, shown) => {
    const w = setup();
    w.running(group, []);
    expect(await listed(w, ME)).toEqual([[shown, undefined]]);
    w.missionIn(group, { account_group_inherited: true });
    expect(await listed(w, ME)).toEqual([[shown, true]]);
  });

  it("委任とミッションのセッションの AI には、どちらの欄も返さず、ほかの人にはセッションも返さない", async () => {
    const w = setup();
    w.missionIn(A, { account_group_inherited: true });
    for (const principal of [AI, READS_LOCAL]) {
      const { items } = await w.read(principal, "session_containers.list", {});
      expect(items).toHaveLength(1);
      expect(JSON.stringify(items)).not.toMatch(/account_group|acg_/);
    }
    expect(await listed(w, human(MEMBER))).toEqual([]);
  });

  it("ミッションのセッションの渡るものの一覧は、渡すプロジェクトも渡し方も見ずに、指したグループのものと「どのグループでも使う」ものを返す", async () => {
    const w = setup();
    await w.four();
    await w.secret("ASKED_A", A, { delivery: "ask", project_ids: [] });
    const given = async (principal: Principal, item: object = {}) => {
      const got = await w.read(principal, "session_secrets.list", { project_id: WORK, repository: "acme/ndf-home", mission: true, ...item });
      return got.ok ? got.items.map((row) => `${String(row["name"])}:${String(row["delivery"])}`).sort() : got;
    };
    expect(await given(ME, { account_group: A })).toEqual(["ASKED_A:always", "ONLY_A:always", "SHARED:always"]);
    expect(await given(ME, { account_group: "default" })).toEqual(["FIRST:always", "SHARED:always"]);
    expect(await given(ME)).toEqual(["SHARED:always"]);
    // AI にはそのセッションのものだけ、委任には本人のものを 1 つも返さない
    w.missionIn(B);
    expect(await given(AI)).toEqual(["ONLY_B:always", "SHARED:always"]);
    expect(await given(AI, { account_group: A })).toEqual(refusal(404, "not_found"));
    expect(await given(READS_LOCAL)).toEqual([]);
  });
});

describe("アカウントグループの行が無い人", () => {
  it("始めるセッションの行は前と同じ形で、渡るものも前と変わらない", async () => {
    const w = setup({ groups: [] });
    await w.secret("ONE", undefined);
    await w.secret("OTHER", undefined, { delivery: "ask" });
    await w.secret("ELSEWHERE", undefined, { project_ids: [] });
    const session = (await w.call(ME, "session_containers.create", { project_id: PRJ, machine_id: MCH, repository: "acme/web" })).item["session_id"] as string;
    expect(w.rowOf(session)).toMatchObject({ schema_version: 1 });
    expect(w.rowOf(session)).not.toHaveProperty("account_group");
    expect(await w.receive(session)).toEqual(["ONE@first"]);
    const talk = (await w.call(ME, "consultations.create", { project_id: WORK, machine_id: MCH })).item["session_id"] as string;
    expect(w.rowOf(talk)).toMatchObject({ schema_version: 1 });
    expect(await w.receive(talk)).toEqual(["ELSEWHERE@first", "ONE@first", "OTHER@first"]);
  });

  it("2 つ目を足しただけでは、動いているセッションから鍵が外れない", async () => {
    const w = setup({ groups: [] });
    const one = await w.secret("ONE", undefined);
    w.running(undefined, [one]);
    w.now.ms += 1000;
    w.own([A]);
    expect(await w.wanted()).toEqual([]);
    expect(w.rowOf().secret_ids).toEqual([one]);
  });
});

describe("同じ名前の鍵", () => {
  it("セッションのグループのものが「どのグループでも使う」ものに勝つ。グループに無ければ、後のものを渡す", async () => {
    const w = setup();
    // 先に登録したほうが勝つのではないことも見る
    const any = await w.secret("ACME_TOKEN", "any");
    const a = await w.secret("ACME_TOKEN", A);
    expect(await w.choose(A)).toEqual({ ok: true, ids: [a] });
    expect(await w.choose(B)).toEqual({ ok: true, ids: [any] });
    w.missionIn(A);
    expect(await w.receive()).toEqual(["ACME_TOKEN@a"]);
    w.missionIn(B);
    expect(await w.receive()).toEqual(["ACME_TOKEN@any"]);
  });
});

describe("セッションの再開", () => {
  it("止めている間に B へ移した鍵は、A のセッションの再開で渡らず、指すと 409 で選び直しを求める", async () => {
    const w = setup();
    const { a, any } = await w.four();
    w.running(A, [a, any], { state: "stopped" });
    w.move(a, B);
    expect(await w.resume({ secret_ids: [a, any] })).toEqual(refusal(409, "state_mismatch"));
    expect(await w.resume()).toMatchObject({ ok: true });
    expect(w.rowOf()).toMatchObject({ schema_version: 2, account_group: A, secret_ids: [any] });
    expect(await w.receive()).toEqual(["SHARED@any"]);
  });

  it("別の PC へ移した行も、始めたときのアカウントグループのままにする", async () => {
    const w = setup();
    w.running(A, [], { state: "stopped", account_group_inherited: true });
    await w.db.transactWrite(moveWrites(w.rowOf(), { machine_id: MCH2 }, undefined, { team_id: TEAM }, new Date(w.now.ms).toISOString()).writes as never);
    expect(w.rowOf(SES, MCH2)).toMatchObject({ schema_version: 2, account_group: A, account_group_inherited: true, moved_from: MCH });
  });

  it("ミッションのセッションは止めずに、使える分だけで再開する", async () => {
    const w = setup();
    const { a } = await w.four();
    w.missionIn(A, { state: "stopped", instruction: null });
    w.move(a, B);
    expect(await w.resume({ secret_ids: [a] })).toEqual(refusal(409, "state_mismatch"));
    expect(await w.resume()).toMatchObject({ ok: true });
    expect(await w.receive()).toEqual(["SHARED@any"]);
  });
});

describe("動いているセッションへの受け渡し", () => {
  it("別のアカウントグループのものは足せない", async () => {
    const w = setup();
    const { a, b, any } = await w.four();
    w.running(A, [a]);
    const give = (secret_ids: string[]) => w.read(ME, "session_secrets.give", { machine_id: MCH, session_id: SES, secret_ids });
    expect(await give([any, b])).toEqual(refusal(409, "state_mismatch"));
    expect(w.rowOf().secret_ids).toEqual([a]);
    expect(await give([any])).toMatchObject({ ok: true });
    expect(w.rowOf()).toMatchObject({ account_group: A, secret_ids: [a, any] });
  });

  it("鍵を移すと、次のハートビートで組から外して届け直し、元に戻しても自動では戻らない", async () => {
    const w = setup();
    const { a, any } = await w.four();
    w.running(A, [a, any]);
    w.now.ms += 1000;
    expect(await w.wanted()).toEqual([]);
    w.move(a, B);
    expect(await w.wanted()).toEqual([{ session_id: SES, generation: 1, revision: 1 }]);
    expect(w.rowOf().secret_ids).toEqual([any]);
    expect(await w.receive()).toEqual(["SHARED@any"]);
    w.move(a, A);
    await w.wanted();
    expect(w.rowOf().secret_ids).toEqual([any]);
  });

  it("判定の後、受け取りの前に移しても、値を 1 つも返さない", async () => {
    const w = setup();
    const { a, any } = await w.four();
    w.running(A, [a, any], { instruction: "start", state: "preparing" });
    w.move(a, B);
    expect(await w.receive()).toBe("secret_gone");
  });

  it("動いているミッションのセッションからも、移した鍵が次のハートビートで消える。別のグループのセッションは、変わった分だけを見る", async () => {
    const w = setup();
    const { a } = await w.four();
    const other = `ses_${uuid(0x52)}` as never;
    for (const [group, over] of [[A, {}], ["none", { session_id: other }]] as const) {
      w.missionIn(group, over);
      expect(await sessionReportsCreate(w.db, MCH, [{ session_id: (over as { session_id?: string }).session_id ?? SES, generation: 1, kind: "running", live_secrets: true } as never], w.now.ms)).toBeDefined();
    }
    // 初めのハートビートで、今の一覧の要約値を行に残す
    await w.wanted();
    const before = [w.rowOf().secrets_revision, w.rowOf(other).secrets_revision];
    w.move(a, B);
    await w.wanted();
    expect([w.rowOf().secrets_revision, w.rowOf(other).secrets_revision]).toEqual([before[0]! + 1, before[1]]);
    expect(await w.receive()).toEqual(["SHARED@any"]);
  });

  it("無くした PC の値を替えるための名前には、渡した後に別のグループへ移したものも出す", async () => {
    const w = setup();
    const { a } = await w.four();
    w.missionIn(A);
    w.move(a, B);
    expect(await machineSecretNames(w.db, w.machineRow())).toContain("ONLY_A");
  });
});

describe("選ばずに始めたセッションと、消したアカウントグループのセッション", () => {
  it.each([["none", "none", [A, B]], ["消したグループ", A, [B]]] as const)("%s のセッションには「どのグループでも使う」ものだけが渡り、初めのグループの鍵は渡らない", async (_name, group, groups) => {
    const w = setup({ groups });
    const { first, any } = await w.four();
    expect(await w.choose(group)).toEqual({ ok: true, ids: [any] });
    expect(await w.choose(group, [first])).toEqual({ ok: false, reason: "state_mismatch" });
    w.missionIn(group);
    expect(await w.receive()).toEqual(["SHARED@any"]);
  });
});

it("フィーチャートグル account_groups が Off でも、判定が効く", async () => {
  const w = setup();
  const { b, any } = await w.four();
  w.turn(false);
  expect(await w.choose(A, [b])).toEqual({ ok: false, reason: "state_mismatch" });
  expect((await w.read(ME, "session_secrets.list", { project_id: PRJ, repository: "acme/web" })).items.map((s) => s["secret_id"])).toEqual([any]);
  w.missionIn(A);
  expect(await w.receive()).toEqual(["ONLY_A@a", "SHARED@any"]);
});

describe("チームとプロジェクトが変わったとき", () => {
  const groupsOf = (w: ReturnType<typeof setup>) => w.table.rows("secrets").filter((row) => String(row["sk"]).startsWith("SECRET#")).map((row) => [row["secret_id"], row["account_group"]]);

  it("チームの席を外れると、そのチームのセッションにだけ渡らなくなり、鍵のアカウントグループと、ほかのチームのセッションは変わらない", async () => {
    const w = setup();
    w.seat(OTHER_TEAM, OWNER, "member");
    w.project(NEXT_PRJ, OTHER_TEAM);
    const a = await w.secret("ONLY_A", A, { project_ids: [PRJ, NEXT_PRJ] });
    const other = `ses_${uuid(0x52)}`;
    const starting = { instruction: "start", state: "preparing" } as const;
    w.running(A, [a], starting);
    w.running(A, [a], { ...starting, session_id: other as never, project_id: NEXT_PRJ, team_id: OTHER_TEAM, repository: "acme/next" });
    const before = groupsOf(w);
    await w.unseat(TEAM, OWNER);
    expect(await w.receive()).toBe("no_seat");
    expect(await w.receive(other)).toEqual(["ONLY_A@a"]);
    expect(groupsOf(w)).toEqual(before);
  });

  it("新しいチームに入っただけでは、どの鍵も渡る先が増えない", async () => {
    const w = setup();
    const { a } = await w.four();
    const before = w.table.rows("secrets");
    w.seat(OTHER_TEAM, OWNER, "member");
    w.project(NEXT_PRJ, OTHER_TEAM);
    expect(w.table.rows("secrets")).toEqual(before);
    const [repository] = await repositoriesOf(w.db, NEXT_PRJ);
    const choose = (asked?: string[]) => chooseSecrets(w.db, { userId: OWNER, projectId: NEXT_PRJ, teamId: OTHER_TEAM, accountGroup: A }, repository!.row, asked, async () => true);
    expect(await choose()).toEqual({ ok: true, ids: [] });
    expect(await choose([a])).toEqual({ ok: false, reason: "state_mismatch" });
  });

  it("プロジェクトの割り当てのチームが変わっても、再開したセッションのアカウントグループは変わらず、ほかのグループの鍵は渡らない", async () => {
    const w = setup();
    const { a, b, any } = await w.four();
    w.running(A, [a, any], { state: "stopped" });
    w.seat(OTHER_TEAM, OWNER, "member");
    w.project(PRJ, OTHER_TEAM);
    expect(await w.resume({ secret_ids: [a, b] })).toEqual(refusal(409, "state_mismatch"));
    expect(await w.resume()).toMatchObject({ ok: true });
    expect(w.rowOf()).toMatchObject({ team_id: OTHER_TEAM, account_group: A });
    expect(await w.receive()).toEqual(["ONLY_A@a", "SHARED@any"]);
  });
});

it("アカウントグループに入ったシークレットを直しても、入っているグループは変わらない", async () => {
  const w = setup();
  const { a } = await w.four();
  const update = { holder: "user", secret_id: a, version: 1, kind: "env", delivery: "ask", project_ids: [PRJ] };
  expect(await w.read(ME, "secrets.update", update)).toMatchObject({ ok: true });
  expect(w.table.row("secrets", secretKey({ holder_id: OWNER, secret_id: a }))).toMatchObject({ schema_version: 2, account_group: A, delivery: "ask" });
});
