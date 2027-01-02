import { sessionSecrets } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import { repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { SECRET_SHARES_MAX } from "@nd-factory/contracts/rows/secrets";
import { cognitoSubjectCodec } from "@nd-factory/contracts/rows/users";
import { createOpeningKey } from "@nd-factory/core/sealed-code";
import { describe, expect, it } from "vitest";
import { sessionSecretsWanted } from "../../src/modules/local/containers.ts";
import { deliverSecrets } from "../../src/modules/local/session-secrets.ts";
import { createSecretEntryCheck } from "../../src/modules/secrets/index.ts";
import { humanContextOf } from "../../src/modules/operate.ts";
import { putShare } from "./secret-share-rows.ts";
import { delegation, human, id, INC, MCH, MEMBER, mission, OTHER_PRJ, OTHER_TEAM, OUTSIDER, OWNER, PRJ, refusal, type Result, SES, TEAM, world } from "./world.ts";

// シークレットを別のプロジェクトへ渡す・取りやめる操作（#3854）。元は PRJ（TEAM）、渡し先は OTHER_PRJ（OTHER_TEAM）。
// ME は両方のチームの持ち主、SOURCE は元のチームだけの持ち主、TARGET は渡し先のチームだけの持ち主

const [SOURCE_ID, STRANGER_ID] = [id("usr", 4), id("usr", 5)];
const [ME, MEMBER_OF_SOURCE, TARGET, SOURCE, STRANGER] = [human(OWNER), human(MEMBER), human(OUTSIDER), human(SOURCE_ID), human(STRANGER_ID)];
const VALUE = "example-value-3854";
const NAME = "ACME_API_KEY";
const from = { holder: "project", project_id: PRJ };
const to = { holder: "project", project_id: OTHER_PRJ };
const share = { project_id: PRJ, name: NAME, to_project_id: OTHER_PRJ };
const OK = expect.objectContaining({ ok: true });
const decrypt = async ({ ciphertext }: { ciphertext: Uint8Array }) => Buffer.from(ciphertext).toString("utf8");

async function setup({ on = true } = {}) {
  const lines: string[] = [];
  const encrypt = async (value: string) => ({ ciphertext: new Uint8Array(Buffer.from(value)) });
  const w = world({ encrypt, logSink: (line) => lines.push(line) });
  if (!on) w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "secret_shares", on, updated_at: "2026-12-01T00:00:00.000Z" }));
  for (const user_id of [SOURCE_ID, STRANGER_ID]) w.table.seed("users", writeRow(cognitoSubjectCodec, { schema_version: 1, version: 1, incarnation: INC, cognito_sub: `sub-${user_id}`, cognito_username: `google_${user_id}`, idp: "google", subject: user_id, user_id, bound_auth_time: "2026-12-01T00:00:00.000Z" }));
  w.seat(OTHER_TEAM, OWNER, "owner");
  w.seat(TEAM, SOURCE_ID, "owner");
  w.table.seed("projects", writeRow(repositoryCodec, { schema_version: 1, version: 1, incarnation: INC, repo_id: id("repo", 9), project_id: OTHER_PRJ, github_repo: "acme/other", installation_id: 1001, primary: true, added_at: "2026-12-01T00:00:00.000Z" }));
  w.machine(MCH, OWNER, { containers: "ready" });
  const register = async (holder: object, name: string, more: object = {}) =>
    (await w.call(ME, "secrets.create", { ...holder, name, kind: "env", delivery: "always", description: "見本の用途", value: VALUE, ...more })).item["secret_id"] as string;
  const secret_id = await register(from, NAME);
  const list = async (holder: object, who = ME) => (await w.read(who, "secrets.list", holder)).items;
  const named = async (holder: object, who = ME) => (await list(holder, who)).find((item) => item["name"] === NAME);
  const give = (item: object = {}, who: Parameters<typeof w.call>[0] = ME) => w.call(who, "secret_shares.create", { ...share, ...item });
  const drop = (item: object, who: Parameters<typeof w.call>[0] = ME) => w.read(who, "secret_shares.delete", { secret_id, ...item });
  const isShareRow = (row: { readonly sk?: unknown }) => String(row.sk).startsWith("SHARED");
  const shareRows = () => w.table.rows("secrets").filter(isShareRow);
  const machineRow = () => w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` }) as unknown as MachineRow;
  const receive = async (session_id: string) => {
    const key = await createOpeningKey("session-secrets");
    const delivered = await deliverSecrets(w.db, machineRow(), { session_id: session_id as never, generation: 1, public_key: key.publicKey }, w.now.ms, decrypt);
    return delivered.ok ? sessionSecrets.parse(JSON.parse(await key.open(delivered.sealed))).map(({ name, value }) => `${name}=${value}`) : delivered.refusal;
  };
  // そのプロジェクトで次に始めるセッションが受け取るもの
  const next = async (project_id: string) => {
    const started = await w.call(ME, "session_containers.create", { project_id, machine_id: MCH, repository: project_id === PRJ ? "acme/web" : "acme/other" });
    if (!started.ok) throw new Error(JSON.stringify(started));
    return receive(started.item["session_id"] as string);
  };
  const audits = (project_id: string) => w.table.rows("audit").filter((row) => row["pk"] === `PROJECT#${project_id}` && String(row["operation"]).startsWith("secret_shares."));
  return { ...w, lines, encrypt, secret_id, register, list, named, give, drop, shareRows, machineRow, receive, next, audits };
}

type World = Awaited<ReturnType<typeof setup>>;
const elements = (rows: readonly Record<string, unknown>[]) => rows.filter((row) => row["item_index"] !== undefined);

describe("渡す", () => {
  it("名前と渡し先を指すと、値を送らずに渡し先のセッションで使える。もう渡してあれば、何も書かずに成功を返す", async () => {
    const w = await setup();
    expect(await w.next(OTHER_PRJ)).toBe("nothing_chosen");
    expect(await w.give()).toEqual({ ok: true, item: { secret_id: w.secret_id, to_project_id: OTHER_PRJ } });
    expect(await w.next(OTHER_PRJ)).toEqual([`${NAME}=${VALUE}`]);
    const before = w.table.rows("secrets");
    expect(await w.give()).toEqual(OK);
    expect(w.table.rows("secrets")).toEqual(before);
  });

  it("元で値を入れ替えると、渡し先で次に始まるセッションに、入れ替えた後の値が渡る", async () => {
    const w = await setup();
    await w.give();
    expect(await w.read(ME, "secrets.update", { ...from, secret_id: w.secret_id, version: 1, value: "example-value-next" })).toEqual(OK);
    expect(await w.next(OTHER_PRJ)).toEqual([`${NAME}=example-value-next`]);
  });

  it("登録から取りやめまで、値は応答・ログ・操作の記録・冪等の記録のどこにも出ない", async () => {
    const w = await setup();
    const replies = [await w.give(), await w.list(from), await w.list(to), await w.drop({ side: "to", project_id: OTHER_PRJ })];
    expect(replies[0]).toEqual(OK);
    expect(replies[3]).toEqual(OK);
    expect(w.audits(PRJ).length).toBeGreaterThan(0);
    const seen = JSON.stringify([replies, w.table.rows("audit"), w.table.rows("idempotency"), w.lines]);
    expect(seen).not.toContain(VALUE);
    // 操作の記録には名前も用途も書かない
    expect(JSON.stringify(w.table.rows("audit"))).not.toMatch(new RegExp(`${NAME}|見本の用途`));
  });

  it.each([
    ["元だけの持ち主", SOURCE, refusal(404, "not_found")],
    ["渡し先だけの持ち主", TARGET, refusal(404, "not_found")],
    ["元のメンバー", MEMBER_OF_SOURCE, refusal(403, "role_insufficient")],
    ["委任", delegation(OWNER), expect.objectContaining({ status: 403, reason: "human_only" })],
    ["ミッションの証明", mission(OWNER), expect.objectContaining({ status: 403, reason: "human_only" })],
  ])("%sの渡す操作は断り、行が増えない", async (_name, who, expected) => {
    const w = await setup();
    expect(await w.give({}, who)).toEqual(expected);
    expect(w.shareRows()).toEqual([]);
  });

  it.each([["元", TEAM], ["渡し先", OTHER_TEAM]])("確かめてから書くまでの間に%sのチームの席を失うと、渡さない", async (_name, team) => {
    const w = await setup();
    const { transactWrite } = w.db;
    let lost = false;
    Object.assign(w.db, {
      transactWrite: async (...args: Parameters<typeof transactWrite>) => {
        if (!lost && JSON.stringify(args[0]).includes("SHARED#")) {
          lost = true;
          await transactWrite([{ op: "delete", table: "teams", key: { pk: `TEAM#${team}`, sk: `SEAT#${OWNER}` }, condition: { kind: "exists", path: "pk" } } as never]);
        }
        return transactWrite(...args);
      },
    });
    expect(await w.give()).toMatchObject({ ok: false });
    expect(lost).toBe(true);
    expect(w.shareRows()).toEqual([]);
  });

  it("渡し先のチームではメンバーの人も断る", async () => {
    const w = await setup();
    w.seat(OTHER_TEAM, SOURCE_ID, "member");
    expect(await w.give({}, SOURCE)).toEqual(refusal(403, "role_insufficient"));
    expect(w.shareRows()).toEqual([]);
  });

  it("渡し先に登録したものか、渡し先で使うチームのものに同じ名前があれば、上書きせずに断る。使っていないチームのものは数えない", async () => {
    const own = await setup();
    await own.register(to, NAME, { value: "example-own-value" });
    expect(await own.give()).toEqual(refusal(409, "name_taken"));
    expect(await own.next(OTHER_PRJ)).toEqual([`${NAME}=example-own-value`]);

    const team = await setup();
    const ofTeam = { holder: "team", team_id: OTHER_TEAM };
    const teamSecret = await team.register(ofTeam, NAME, { project_ids: [OTHER_PRJ] });
    expect(await team.give()).toEqual(refusal(409, "name_taken"));
    expect(await team.read(ME, "secrets.update", { ...ofTeam, secret_id: teamSecret, version: 1, project_ids: [] })).toEqual(OK);
    expect(await team.give()).toEqual(OK);
  });

  it("無い名前・値の無いもの・元と同じ渡し先は、理由を分けて断る", async () => {
    const w = await setup();
    await w.register(from, "ACME_EMPTY", { value: undefined });
    expect(await w.give({ name: "ACME_MISSING" })).toEqual(refusal(404, "not_found"));
    expect(await w.give({ name: "ACME_EMPTY" })).toEqual(refusal(400, "value_required"));
    expect(await w.give({ to_project_id: PRJ })).toEqual(refusal(400, "item_invalid"));
    expect(w.shareRows()).toEqual([]);
  });

  it("渡されたものと同じ名前は、渡し先での登録・値を入れる案・さらに渡すことのどれでも received_secret で断り、渡されたものはそのまま使える", async () => {
    const w = await setup();
    await w.give();
    const entry = { name: NAME, delivery: "ask", description: "見本の用途" } as const;
    const refused = refusal(409, "received_secret");
    expect(await w.call(ME, "secrets.create", { ...to, ...entry, kind: "env", value: "example-other" })).toEqual(refused);
    const check = createSecretEntryCheck({ visibleProjects: async () => [PRJ, OTHER_PRJ], encrypt: w.encrypt, isPrivateRepository: async () => true });
    const plan = (project_id: typeof PRJ) => check(humanContextOf(w.db, w.clock, OWNER), { kind: "secret_entry", place: { holder: "project", project_id }, secret_kind: "env", ...entry });
    expect((await plan(OTHER_PRJ))?.result).toEqual(refused);
    // 元のプロジェクトでは、登録済みの名前に値を入れ直せる
    expect(await plan(PRJ)).toBeNull();
    expect(await w.give({ project_id: OTHER_PRJ, to_project_id: PRJ })).toEqual(refused);
    expect(await w.next(OTHER_PRJ)).toEqual([`${NAME}=${VALUE}`]);
  });
});

describe("渡し先の上限と、元の削除", () => {
  // 渡し先を count 個用意して渡す
  async function shareWith(w: World, count: number): Promise<Result[]> {
    const replies: Result[] = [];
    for (let n = 0; n < count; n += 1) {
      const project = id("prj", 100 + n);
      w.project(project, OTHER_TEAM);
      replies.push(await w.give({ to_project_id: project }));
    }
    return replies;
  }

  it("20 まで渡せ、21 個目は too_many_projects で断る。渡し先が 20 ある元も削除でき、渡しの行と渡し先の名前の行がすべて消える", async () => {
    const w = await setup();
    const replies = await shareWith(w, SECRET_SHARES_MAX + 1);
    expect(SECRET_SHARES_MAX).toBe(20);
    expect(replies.slice(0, 20).every((reply) => reply.ok)).toBe(true);
    expect(replies[20]).toEqual({ ...refusal(409, "too_many_projects"), capacity: { now: 20, limit: 20, unit: "items", reduce: "remove" } });
    expect(w.shareRows()).toHaveLength(40);
    expect(await w.read(ME, "secrets.delete", { ...from, secret_id: w.secret_id, version: 1 })).toEqual(OK);
    expect(w.table.rows("secrets").map((row) => String(row["sk"]).split("#")[0])).toEqual(["DELETED"]);
  });

  it("見えない渡し先が 20 あっても、まとめて取りやめられ、渡し先ごとに記録が残る", async () => {
    const w = await setup();
    await shareWith(w, SECRET_SHARES_MAX);
    expect(await w.drop({ side: "from_unseen", project_id: PRJ }, SOURCE)).toEqual(OK);
    expect(w.shareRows()).toEqual([]);
    expect(elements(w.audits(id("prj", 100))).filter((row) => row["operation"] === "secret_shares.delete")).toHaveLength(1);
  });

  it.each<[string, (w: World) => unknown]>([
    ["元のシークレットの削除", (w) => w.read(ME, "secrets.delete", { ...from, secret_id: w.secret_id, version: 1 })],
    ["元のプロジェクトの移し", (w) => w.project(PRJ, OTHER_TEAM)],
    ["元のプロジェクトの永久のアーカイブ", (w) => w.read(ME, "projects.archive", { project_id: PRJ, version: 1 })],
  ])("%sの後は、渡し先の一覧から消え、次のセッションに渡らない", async (_name, end) => {
    const w = await setup();
    await w.give();
    await end(w);
    expect(await w.list(to)).toEqual([]);
    expect(await w.next(OTHER_PRJ)).toBe("nothing_chosen");
  });
});

describe("取りやめる", () => {
  const SIDES = [
    ["元のチームの持ち主", { side: "from", project_id: PRJ, to_project_id: OTHER_PRJ }, ME],
    ["渡し先だけの持ち主", { side: "to", project_id: OTHER_PRJ }, TARGET],
    ["渡し先が見えない元の持ち主", { side: "from_unseen", project_id: PRJ }, SOURCE],
  ] as const;

  it.each(SIDES)("%sが取りやめると、渡し先の一覧とセッションから消え、元ではそのまま使える", async (_name, item, who) => {
    const w = await setup();
    await w.give();
    w.session({ project_id: OTHER_PRJ, team_id: OTHER_TEAM, secret_ids: [w.secret_id] as never, live_secrets: true, resumed_at: new Date(w.now.ms).toISOString(), secrets_placed: { revision: 0, secret_ids: [w.secret_id] as never } });
    w.now.ms += 1000;
    expect(await sessionSecretsWanted(w.db, { row: w.machineRow() }, w.now.ms)).toEqual([]);
    expect(await w.drop(item, who)).toEqual({ ok: true, item: { secret_id: w.secret_id } });
    expect(await w.list(to)).toEqual([]);
    // 動いているセッションは届け直しを求め、次に始まるシェルから使えない
    expect(await sessionSecretsWanted(w.db, { row: w.machineRow() }, w.now.ms)).toMatchObject([{ session_id: SES, revision: 1 }]);
    expect(await w.receive(SES)).toEqual([]);
    expect(await w.next(OTHER_PRJ)).toBe("nothing_chosen");
    expect(await w.next(PRJ)).toEqual([`${NAME}=${VALUE}`]);
    // 名前の行も消えるので、渡し先で同じ名前を登録できる
    expect(await w.register(to, NAME)).toMatch(/^sec_/);
  });

  it.each([
    ["どちらの持ち主でもない人", STRANGER, refusal(404, "not_found")],
    ["元のメンバー", MEMBER_OF_SOURCE, refusal(403, "role_insufficient")],
    ["委任", delegation(OWNER), expect.objectContaining({ status: 403, reason: "human_only" })],
    ["ミッションの証明", mission(OWNER), expect.objectContaining({ status: 403, reason: "human_only" })],
  ])("%sの取りやめは断り、渡しは残る", async (_name, who, expected) => {
    const w = await setup();
    await w.give();
    for (const item of [{ side: "from", project_id: PRJ, to_project_id: OTHER_PRJ }, { side: "from_unseen", project_id: PRJ }]) expect(await w.drop(item, who)).toEqual(expected);
    expect(await w.drop({ side: "to", project_id: OTHER_PRJ }, who)).not.toMatchObject({ ok: true });
    expect(w.shareRows()).toHaveLength(2);
  });

  it("見えない渡し先を ID で指しても、無い渡し先と同じ 404 で断る。見える渡し先は、まとめての取りやめで消えない", async () => {
    const w = await setup();
    await w.give();
    expect(await w.drop({ side: "from", project_id: PRJ, to_project_id: OTHER_PRJ }, SOURCE)).toEqual(refusal(404, "not_found"));
    expect(await w.drop({ side: "from_unseen", project_id: PRJ })).toEqual(refusal(404, "not_found"));
    expect(w.shareRows()).toHaveLength(2);
  });
});

describe("一覧と操作の記録に、もう一方を見せない", () => {
  it("元の一覧は見える渡し先を shared で返し、渡し先の一覧は received を付ける。どちらでもないものには、どちらの項目も付けない", async () => {
    const w = await setup();
    await w.register(from, "ACME_PLAIN");
    await w.give();
    const items = await w.list(from);
    expect(items.find((item) => item["name"] === NAME)).toMatchObject({ shared: { project_ids: [OTHER_PRJ], has_unseen: false } });
    expect(items.find((item) => item["name"] === NAME)).not.toHaveProperty("received");
    for (const field of ["shared", "received"]) expect(items.find((item) => item["name"] === "ACME_PLAIN")).not.toHaveProperty(field);
    const received = await w.named(to);
    expect(received).toMatchObject({ secret_id: w.secret_id, received: true, holder_id: OTHER_PRJ, updated_by: OWNER, description: "見本の用途" });
    expect(received).not.toHaveProperty("shared");
  });

  it("見えない渡し先は、元の持ち主のログインにだけ、あることだけを返す。メンバーと AI には何も返さない", async () => {
    const w = await setup();
    await w.give();
    expect(await w.named(from, SOURCE)).toMatchObject({ shared: { project_ids: [], has_unseen: true } });
    expect(JSON.stringify(await w.list(from, SOURCE))).not.toMatch(new RegExp(`${OTHER_PRJ}|${OTHER_TEAM}`));
    for (const who of [MEMBER_OF_SOURCE, mission(SOURCE_ID), delegation(OWNER)] as const) expect(await w.named(from, who as typeof ME)).not.toHaveProperty("shared");
  });

  it("渡し先の一覧にも操作の記録にも、元のプロジェクトとチームの ID が無い。元の記録にも、渡し先の ID が無い", async () => {
    const w = await setup();
    // 元で最後に変えた人を、渡し先に席の無い人にする
    expect(await w.read(SOURCE, "secrets.update", { ...from, secret_id: w.secret_id, version: 1, description: "見本の用途" })).toEqual(OK);
    await w.give();
    const listed = JSON.stringify([await w.list(to, TARGET), await w.read(TARGET, "session_secrets.list", { project_id: OTHER_PRJ, repository: "acme/other" })]);
    expect(listed).toContain(w.secret_id);
    await w.drop({ side: "from_unseen", project_id: PRJ }, SOURCE);
    const [ofSource, ofTarget] = [w.audits(PRJ), w.audits(OTHER_PRJ)];
    for (const hidden of [PRJ, TEAM, SOURCE_ID]) expect(listed + JSON.stringify(ofTarget)).not.toContain(hidden);
    for (const hidden of [OTHER_PRJ, OTHER_TEAM]) expect(JSON.stringify(ofSource)).not.toContain(hidden);
    // 渡した人は両方に席があるので、どちらにも残る。取りやめた人は渡し先に席が無いので、元の側にだけ残る
    expect(elements(ofTarget).map((row) => [row["operation"], row["target_ids"], (row["actor"] as { kind: string }).kind])).toEqual([
      ["secret_shares.create", [w.secret_id, OTHER_PRJ], "human"],
      ["secret_shares.delete", [w.secret_id, OTHER_PRJ], "system"],
    ]);
    expect(elements(ofSource).map((row) => [row["operation"], row["target_ids"], (row["actor"] as { user_id: string }).user_id])).toEqual([
      ["secret_shares.create", [w.secret_id, PRJ], OWNER],
      ["secret_shares.delete", [w.secret_id, PRJ], SOURCE_ID],
    ]);
  });
});

describe("トグル secret_shares", () => {
  it("既定は On で、何も決めていなくても渡せる", async () => {
    const w = await setup();
    expect(await w.give()).toEqual(OK);
  });

  it("Off にすると渡す操作を feature_disabled で断り、行を書かない", async () => {
    const w = await setup({ on: false });
    expect(await w.give()).toEqual(refusal(404, "feature_disabled"));
    expect(w.shareRows()).toEqual([]);
  });

  it("Off でも、渡し済みのものは使え、取りやめられる", async () => {
    const w = await setup({ on: false });
    await putShare(w.db, { secret_id: w.secret_id, name: NAME, from: { project: PRJ, team: TEAM }, to: { project: OTHER_PRJ, team: OTHER_TEAM } });
    expect(await w.next(OTHER_PRJ)).toEqual([`${NAME}=${VALUE}`]);
    expect(await w.named(to)).toMatchObject({ received: true });
    expect(await w.drop({ side: "from", project_id: PRJ, to_project_id: OTHER_PRJ })).toEqual(OK);
    expect(w.shareRows()).toEqual([]);
  });
});
