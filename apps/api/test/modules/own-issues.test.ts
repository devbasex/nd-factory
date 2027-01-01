import { heartbeatRequest, heartbeatResponse, type HeartbeatQueue, type OwnIssuesResult } from "@nd-factory/contracts/machine-endpoint";
import { type OwnIssuesFound, QUEUE_ADDS_MAX, type QueueAdd } from "@nd-factory/contracts/rows/local";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { repositoryCodec } from "@nd-factory/contracts/rows/projects";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { queuesHeartbeat, sessionReportsCreate } from "../../src/modules/local/containers.ts";
import { ownIssuesAsks, ownIssuesResults, queueAddResults } from "../../src/modules/local/own-issues.ts";
import { delegation, human, INC, linkGithub, MCH, MEMBER, mission, OUTSIDER, OWNER, PRJ, refusal, SES, uuid, world } from "./world.ts";

// 計画に無い自分の Issue / チケットを読む頼みと、計画に入れる頼み（#2275。own-issues.md）

const NOT_FOUND = refusal(404, "not_found");
const SESSION = SES as Id<"ses">;
const MINUTE = 60_000;

const issueOf = (github: string, number: number): OwnIssuesFound["issues"][number] => ({ github, number, title: `作業 ${number}`, url: `https://github.com/${github}/issues/${number}`, updated_at: "2026-12-09T00:00:00.000Z", reason: "out_of_scope" });
const foundOf = (...issues: OwnIssuesFound["issues"]): OwnIssuesFound => ({ problem: null, repositories: [...new Set(issues.map((i) => i.github))].map((github) => ({ github })), issues });
const queued = (name: string, github = "acme/web") => ({ kind: "issue", repo: "web", github, name, result: "queued", reason: null, title: null, position: 1, waits: [] });

const setup = ({ linked = true, features = ["own_issues", "authored_issues"], over = {} as Parameters<ReturnType<typeof world>["session"]>[0] } = {}) => {
  const w = world();
  w.machine(MCH, OWNER, { containers: "ready", runtime_features: features });
  w.session(over);
  if (linked) linkGithub(w.table);
  const machineDb = grantedDb(w.db);
  const get = (item: object = {}, principal = human(OWNER)) => w.read(principal, "session_own_issues.get", { machine_id: MCH, session_id: SES, ...item });
  const add = (item: object = {}, principal = human(OWNER)) => w.call(principal, "session_queue_issues.add", { machine_id: MCH, session_id: SES, github: "acme/web", tracker: "github", number: 21, how: { kind: "plan", before: null }, ...item });
  const asks = () => ownIssuesAsks(machineDb, MCH, w.now.ms);
  const answer = async (found: OwnIssuesFound, read_id?: string) => {
    const wanted = read_id ?? (await asks()).reads[0]?.read_id ?? "";
    await ownIssuesResults(machineDb, MCH, [{ session_id: SESSION, read_id: wanted, found }], w.now.ms);
  };
  const settle = (add_id: string, state: "applied" | "failed", text: string | null = null) => queueAddResults(machineDb, MCH, [{ session_id: SESSION, add_id, state, text }], w.now.ms);
  const adds = async () => ((await w.read(human(OWNER), "session_containers.list", {})).items[0]?.["queue_adds"] ?? []) as QueueAdd[];
  const queue = (items: object[], order = true) => queuesHeartbeat(machineDb, MCH, [{ session_id: SESSION, queue: { status_version: "1", state: "running", concurrency: 2, running: 0, items, runs: [], ...(order ? { order: true } : {}) } as HeartbeatQueue["queue"] }], w.now.ms);
  return { ...w, machineDb, get, add, asks, answer, settle, adds, queue };
};

describe("計画に無い自分の Issue / チケットを読む", () => {
  it("読むと、つないだ GitHub のアカウントとプロジェクトのリポジトリを添えた頼みを渡し、結果を受けると返す", async () => {
    const at = setup();
    expect((await at.get()).item).toMatchObject({ reading: true, read_at: null, problem: null, issues: [] });
    const { reads } = await at.asks();
    expect(reads).toEqual([{ session_id: SES, read_id: expect.any(String), github_user_ids: ["1001"], repositories: expect.arrayContaining(["acme/Web", "acme/api", "acme/docs"]) }]);
    // 待つ間に読み直しても、頼みを増やさない
    await at.get();
    expect((await at.asks()).reads).toEqual(reads);
    await at.answer(foundOf(issueOf("acme/web", 21)));
    expect((await at.get()).item).toMatchObject({ reading: false, read_at: new Date(at.now.ms).toISOString(), issues: [{ github: "acme/web", number: 21, reason: "out_of_scope" }] });
    expect((await at.asks()).reads).toEqual([]);
  });

  it("読めた分だけの結果は、頼みを待ちのまま残して返し、続きを受けると入れ替える", async () => {
    const at = setup();
    await at.get();
    const read_id = (await at.asks()).reads[0]?.read_id ?? "";
    const send = (more: { more?: true }, ...issues: OwnIssuesFound["issues"]) => ownIssuesResults(at.machineDb, MCH, [{ session_id: SESSION, read_id, found: foundOf(...issues), ...more }], at.now.ms);
    await send({ more: true }, issueOf("acme/web", 21));
    expect((await at.get()).item).toMatchObject({ reading: true, issues: [{ number: 21 }] });
    expect((await at.asks()).reads).toMatchObject([{ read_id }]);
    await send({}, issueOf("acme/web", 21), issueOf("acme/web", 20));
    expect((await at.get()).item).toMatchObject({ reading: false, issues: [{ number: 21 }, { number: 20 }] });
    expect((await at.asks()).reads).toEqual([]);
  });

  it("結果を 5 分覚え、過ぎるか「更新」を指定すると、前の結果を出したまま頼み直す", async () => {
    const at = setup();
    await at.get();
    await at.answer(foundOf(issueOf("acme/web", 21)));
    at.now.ms += 4 * MINUTE;
    expect((await at.get()).item).toMatchObject({ reading: false });
    expect((await at.get({ refresh: true })).item).toMatchObject({ reading: true, issues: [{ number: 21 }] });
    await at.answer(foundOf(issueOf("acme/web", 22)));
    expect((await at.get()).item).toMatchObject({ reading: false, issues: [{ number: 22 }] });
    at.now.ms += 5 * MINUTE;
    expect((await at.get()).item).toMatchObject({ reading: true, issues: [{ number: 22 }] });
  });

  it("2 分待っても結果の無い頼みは渡さず、次に読まれたら新しく頼む。前の頼みの結果は捨てる", async () => {
    const at = setup();
    await at.get();
    const first = (await at.asks()).reads[0]?.read_id;
    at.now.ms += 2 * MINUTE;
    expect((await at.asks()).reads).toEqual([]);
    await at.get();
    expect((await at.asks()).reads[0]?.read_id).not.toBe(first);
    await at.answer(foundOf(issueOf("acme/web", 21)), first);
    expect((await at.get()).item).toMatchObject({ reading: true, issues: [] });
  });

  it("プロジェクトの外のリポジトリの Issue は、nd ランタイムが送っても返さない。読んだ後にプロジェクトから外したリポジトリの分も返さない", async () => {
    const at = setup();
    await at.get();
    await at.answer(foundOf(issueOf("acme/web", 21), issueOf("acme/api", 5), issueOf("other/secret", 9)));
    expect(JSON.stringify(at.table.rows("local"))).not.toContain("other/secret");
    const shown = async () => {
      const { repositories, issues } = (await at.get()).item as unknown as OwnIssuesFound;
      return [repositories, issues].map((list) => list.map(({ github }) => github));
    };
    expect(await shown()).toEqual([["acme/web", "acme/api"], ["acme/web", "acme/api"]]);
    const api = at.table.rows("projects").find((r) => r["github_repo"] === "acme/api");
    await at.db.transactWrite([{ op: "delete", table: "projects", key: { pk: `PROJECT#${PRJ}`, sk: String(api?.["sk"]) }, condition: { kind: "exists", path: "pk" } }] as never);
    expect(await shown()).toEqual([["acme/web"], ["acme/web"]]);
  });

  it.each([
    ["GitHub のアカウントをつないでいない", { linked: false }, "not_linked"],
    ["nd ランタイムが古い", { features: ["editor"] }, "runtime_outdated"],
    ["セッションが止まっている", { over: { state: "stopped" as const } }, "not_running"],
  ])("%sときは、頼まずに理由を返す", async (_name, options, problem) => {
    const at = setup(options);
    expect((await at.get()).item).toMatchObject({ reading: false, problem, issues: [] });
    expect((await at.asks()).reads).toEqual([]);
  });

  it.each(["unreachable", "account_mismatch"] as const)("nd ランタイムが読めなかった理由 %s を返す", async (problem) => {
    const at = setup();
    await at.get();
    await at.answer({ problem, repositories: [], issues: [] });
    expect((await at.get()).item).toMatchObject({ reading: false, problem, issues: [] });
  });

  it("つなぐ GitHub のアカウントを変えたら、前のアカウントで読んだ結果を返さない", async () => {
    const at = setup();
    await at.get();
    await at.answer(foundOf(issueOf("acme/web", 21)));
    linkGithub(at.table, "2002");
    expect((await at.get()).item).toMatchObject({ reading: true, issues: [] });
  });

  it("持ち主本人（ミッションの証明を含む）だけが読める。ほかの人と委任には、無いときと同じに返す", async () => {
    const at = setup();
    for (const principal of [human(MEMBER), human(OUTSIDER), delegation(OWNER)]) expect(await at.get({}, principal)).toEqual(NOT_FOUND);
    expect((await at.asks()).reads).toEqual([]);
    expect(await at.get({}, mission(OWNER))).toMatchObject({ ok: true });
  });

  it("マシンとつながっていなければ、読む方は理由を返し、計画に入れる方は断る", async () => {
    const at = setup();
    at.now.ms += 60 * MINUTE;
    expect((await at.get()).item).toMatchObject({ reading: false, problem: "machine_offline" });
    expect(await at.add()).toEqual(refusal(409, "containers_unavailable"));
  });

  it("自分が起票したものを読む頼みと結果は、自分が担当のものと別に持つ（#3063）", async () => {
    const at = setup();
    await at.get();
    await at.get({ authored: true });
    const { reads } = await at.asks();
    expect(reads.map(({ authored }) => authored).toSorted()).toEqual([true, undefined]);
    const issue = { ...issueOf("acme/web", 31), assignees: ["hanako"] };
    await at.answer(foundOf(issue), reads.find(({ authored }) => authored === true)?.read_id);
    expect((await at.get({ authored: true })).item).toMatchObject({ reading: false, issues: [issue] });
    expect((await at.get()).item).toMatchObject({ reading: true, issues: [] });
    await at.answer(foundOf(issueOf("acme/web", 21)));
    expect((await at.get()).item).toMatchObject({ reading: false, issues: [{ number: 21 }] });
    expect((await at.get({ authored: true })).item).toMatchObject({ reading: false, issues: [{ number: 31 }] });
  });

  it("起票したものを読めない前の版の nd ランタイムには、起票したものだけを頼まずに理由を返す（#3063）", async () => {
    const at = setup({ features: ["own_issues"] });
    expect((await at.get({ authored: true })).item).toMatchObject({ reading: false, problem: "runtime_outdated", issues: [] });
    expect((await at.asks()).reads).toEqual([]);
    expect((await at.get()).item).toMatchObject({ reading: true, problem: null });
  });

  it("セッションを削除すると、読んだ結果も消える", async () => {
    const at = setup();
    await at.get({ authored: true });
    await at.get();
    await at.answer(foundOf(issueOf("acme/web", 21)));
    await at.read(human(OWNER), "session_containers.delete", { machine_id: MCH, session_id: SES });
    const generation = at.table.rows("local").find((r) => r["session_id"] === SES && r["generation"] !== undefined)?.["generation"] as number;
    expect(await sessionReportsCreate(at.machineDb, MCH, [{ session_id: SESSION, generation, kind: "deleted" }], at.now.ms)).toEqual(["recorded"]);
    expect(at.table.rows("local").filter((r) => String(r["sk"]).startsWith("OWN_ISSUES#"))).toEqual([]);
  });
});

describe("計画に無い自分の Issue / チケットを計画に入れる", () => {
  it("落とした位置と管理先を添えて渡し、受けたことを一覧に出す。待つ間の 2 回目は同じ頼みを返す", async () => {
    const at = setup();
    await at.queue([queued("#11"), queued("#12")]);
    const how = { kind: "plan", before: "#12" };
    const add_id = (await at.add({ how })).item["add_id"] as string;
    expect((await at.asks()).adds).toEqual([{ session_id: SES, add_id, github: "acme/Web", tracker: "github", number: 21, how, github_user_ids: ["1001"] }]);
    expect((await at.add({ how })).item["add_id"]).toBe(add_id);
    const [pending] = await at.adds();
    expect(pending).toMatchObject({ add_id, number: 21, how, state: "pending", problem: null });
    expect(pending).not.toHaveProperty("github_user_ids");
    await at.settle(add_id, "applied");
    expect(await at.adds()).toMatchObject([{ add_id, state: "applied", problem: null }]);
    expect((await at.asks()).adds).toEqual([]);
  });

  it("続けて頼んだものは、前の頼みを消さずに並べる。Redmine のチケットと、1 件だけの実行も渡す", async () => {
    const at = setup();
    await at.add();
    await at.add({ github: "acme/api", tracker: "redmine", number: 4321, how: { kind: "run_once" } });
    expect((await at.asks()).adds).toMatchObject([{ github: "acme/Web", number: 21 }, { github: "acme/api", tracker: "redmine", number: 4321, how: { kind: "run_once" } }]);
  });

  it("断られた理由は、秘密の形を伏せて一覧に出す", async () => {
    const at = setup();
    const secret = `ghp_${"A1b2".repeat(9)}`;
    await at.settle((await at.add()).item["add_id"] as string, "failed", `計画が止まっている\ntoken=${secret}`);
    const [failed] = await at.adds();
    expect(failed).toMatchObject({ state: "failed", problem: expect.stringContaining("計画が止まっている") });
    expect(failed?.problem).not.toContain(secret);
  });

  it("持ち主本人のほかは計画に入れられない。ほかの人には無いときと同じに返し、委任は断る", async () => {
    const at = setup();
    for (const principal of [human(MEMBER), human(OUTSIDER)]) expect(await at.add({}, principal)).toEqual(NOT_FOUND);
    expect(await at.add({}, delegation(OWNER))).toMatchObject({ status: 403 });
    expect(await at.adds()).toEqual([]);
  });

  it("プロジェクトの外のリポジトリの Issue は受けない", async () => {
    const at = setup();
    expect(await at.add({ github: "other/secret" })).toEqual(refusal(409, "repo_not_in_project"));
    expect(await at.adds()).toEqual([]);
  });

  it.each([
    ["GitHub のアカウントをつないでいない", { linked: false }, "github_not_linked"],
    ["nd ランタイムが古い", { features: ["editor"] }, "runtime_outdated"],
    ["セッションが止まっている", { over: { state: "stopped" as const } }, "state_mismatch"],
  ])("%sときは断る", async (_name, options, reason) => {
    expect(await setup(options).add()).toEqual(refusal(409, reason));
  });

  it("位置を決めたのに、その項目が同じリポジトリの順番待ちに無ければ断る。NDF が並び順を受けなければ、位置を外して末尾に入れる", async () => {
    const at = setup();
    await at.queue([queued("#11"), queued("#12", "acme/api")]);
    for (const before of ["#99", "#12"]) expect(await at.add({ how: { kind: "plan", before } })).toEqual(refusal(409, "state_mismatch"));
    await at.queue([queued("#11")], false);
    expect(await at.add({ how: { kind: "plan", before: "#11" } })).toMatchObject({ ok: true });
    expect(await at.adds()).toMatchObject([{ number: 21, how: { kind: "plan", before: null }, state: "pending" }]);
  });

  it("ミッションの計画を扱えない前の版の nd ランタイムでは、無いことにせず、古いことを返す", async () => {
    const at = setup({ over: { consultation: { theme_id: `thm_${uuid(1)}`, web: false, mission: true } as never } });
    expect((await at.get()).item).toMatchObject({ reading: false, problem: "runtime_outdated" });
    expect(await at.add()).toEqual(refusal(409, "runtime_outdated"));
  });

  it("登録していないリポジトリの Issue は、頼みを残さずに断る", async () => {
    const at = setup();
    expect(await at.add({ github: "acme/other" })).toEqual(refusal(409, "repo_not_in_project"));
    expect(await at.adds()).toEqual([]);
  });

  it("上限まで待っていれば断り、終わったものがあれば、その古い方を落として足す", async () => {
    const at = setup();
    const ids: string[] = [];
    for (let number = 1; number <= QUEUE_ADDS_MAX; number += 1) ids.push((await at.add({ number })).item["add_id"] as string);
    expect(await at.add({ number: 99 })).toEqual(refusal(409, "queue_adds_full"));
    await at.settle(ids[4] ?? "", "applied");
    expect(await at.add({ number: 99 })).toMatchObject({ ok: true });
    const numbers = (await at.adds()).map(({ number }) => number);
    expect(numbers).toHaveLength(QUEUE_ADDS_MAX);
    expect(numbers).not.toContain(5);
    expect(numbers.at(-1)).toBe(99);
  });
});

describe("ハートビートの形", () => {
  const base = { sessions: [], paused: false, collector: "not_used", no_organizer: false, rejected_sessions: 0, key_storage: "file" };
  const result: OwnIssuesResult = { session_id: SESSION, read_id: uuid(1), found: foundOf(issueOf("acme/web", 1)) };

  it("前の版の nd ランタイムが送る、結果の無い要求と、頼みの無い応答を受ける", () => {
    expect(heartbeatRequest.safeParse(base).success).toBe(true);
    expect(heartbeatResponse.safeParse({ request_interval_seconds: 60 }).success).toBe(true);
  });

  it("結果は一時停止の間も受け、51 件目からの件数とリンクを持てる。リンクは http か https だけにする", () => {
    const withRest = (url: string) => ({ ...base, paused: true, own_issues_results: [{ ...result, found: { ...result.found, repositories: [{ github: "acme/web", rest: { count: 12, url } }] } }] });
    expect(heartbeatRequest.safeParse(withRest("https://github.com/acme/web/issues")).success).toBe(true);
    expect(heartbeatRequest.safeParse(withRest("javascript:alert(1)")).success).toBe(false);
    const many = Array.from({ length: 51 }, (_, k) => issueOf("acme/web", k + 1));
    expect(heartbeatRequest.safeParse({ ...base, own_issues_results: [{ ...result, found: foundOf(...many) }] }).success).toBe(false);
  });
});

describe("上限のために読まないリポジトリの数（#3687）", () => {
  /** 初めからある 3 つに足して、プロジェクトのリポジトリを count 個にする */
  const withRepositories = (at: ReturnType<typeof setup>, count: number) => {
    for (let n = 3; n < count; n += 1) {
      at.table.seed("projects", writeRow(repositoryCodec, { schema_version: 1, version: 1, incarnation: INC, repo_id: `repo_${uuid(0x3687_00 + n)}`, project_id: PRJ, github_repo: `acme/more-${n}`, installation_id: 1001, primary: false, added_at: "2026-12-10T00:00:00.000Z" }));
    }
  };

  it("100 を超えたプロジェクトでは、読まない数だけを返し、名前とリンクは返さない。収まれば項目を付けない", async () => {
    const at = setup();
    expect((await at.get()).item).not.toHaveProperty("repositories_rest");
    withRepositories(at, 104);
    const { item } = await at.get();
    expect(item).toMatchObject({ repositories_rest: 4, repositories: [] });
    expect(JSON.stringify(item)).not.toContain("more-");
    expect((await at.asks()).reads[0]?.repositories).toHaveLength(100);
  });

  it("見えない人には、残りの数も返さず、無いセッションと同じ返しにする", async () => {
    const at = setup();
    withRepositories(at, 104);
    for (const principal of [human(MEMBER), human(OUTSIDER), delegation(OWNER)]) expect(await at.get({}, principal)).toEqual(NOT_FOUND);
  });

  it("プロジェクトの外のリポジトリの、残りの数とリンクは返さない", async () => {
    const at = setup();
    await at.get();
    const rest = (github: string, count: number) => ({ github, rest: { count, url: `https://github.com/${github}/issues` } });
    await at.answer({ problem: null, repositories: [rest("acme/web", 3), rest("other/secret", 77)], issues: [] });
    const { item } = await at.get();
    expect(item).toMatchObject({ repositories: [rest("acme/web", 3)] });
    expect(JSON.stringify(item)).not.toMatch(/secret|"count":77/);
  });
});

describe("セッションのキューの残りの数（#3687）", () => {
  const readQueues = (at: ReturnType<typeof setup>, principal = human(OWNER)) => at.read(principal, "session_queues.list", { machine_id: MCH, session_id: SES });
  const send = (at: ReturnType<typeof setup>, over: object) =>
    queuesHeartbeat(at.machineDb, MCH, [{ session_id: SESSION, queue: { status_version: "1", state: "running", concurrency: 2, running: 0, items: [queued("#1")], runs: [], ...over } as HeartbeatQueue["queue"] }], at.now.ms);

  it("受けた残りの数を、持ち主にだけ返す", async () => {
    const at = setup();
    await send(at, { rest: { runs: 5, repositories: 2 } });
    expect((await readQueues(at)).items).toMatchObject([{ queue: { rest: { runs: 5, repositories: 2 } } }]);
    for (const principal of [human(MEMBER), human(OUTSIDER)]) expect((await readQueues(at, principal)).items).toEqual([]);
  });

  it("残りの数を付けない前の版の送信も受け、項目を足さずに返す", async () => {
    const at = setup();
    await send(at, {});
    const { items } = await readQueues(at);
    expect(items).toMatchObject([{ queue: { items: [{ name: "#1" }] } }]);
    expect(JSON.stringify(items)).not.toContain('"rest"');
  });
});
