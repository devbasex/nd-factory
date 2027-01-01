import { ownIssuesResult, type OwnIssuesWanted } from "@nd-factory/contracts/machine-endpoint";
import type { OwnIssuesFound } from "@nd-factory/contracts/rows/local";
import type { PlanFacts } from "@nd-factory/contracts/runtime-channel/queues";
import { describe, expect, it } from "vitest";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import { createOwnIssuesReader, readOwnIssues } from "../src/own-issues.ts";
import { planFactsOf } from "../src/plan-facts.ts";
import { localJobs } from "./fixtures/session-jobs.ts";

// 計画に無い自分の Issue / チケットを、コンテナの中で読む（#2615。own-issues.md）。コンテナの中のコマンドは偽物

const SESSION = "ses_01890a5d-ac96-774b-bcce-000000000001" as OwnIssuesWanted["session_id"];
const READ = "01890a5d-ac96-774b-bcce-0000000000d1";
const NOW = Date.parse("2026-12-26T00:00:00Z");
const ME = { databaseId: 1001, login: "mika" };
const REDMINE = "https://redmine.example.com";

/** others は、自分のほかの担当者。author が無ければ、ほかの人が起票したもの */
type Issue = { number: number; assignee?: string | null; others?: string[]; author?: string; minutesAgo?: number; title?: string };
const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: "" });
const timeOf = (minutesAgo: number): string => new Date(NOW - minutesAgo * 60_000).toISOString();
/** 番号の大きいものほど新しい、本人が担当の Issue */
const issues = (from: number, count: number): Issue[] => Array.from({ length: count }, (_, i) => ({ number: from + i }));
const range = (from: number, count: number): number[] => issues(from, count).map(({ number }) => number);

type World = {
  /** GitHub のリポジトリごとの開いた Issue。無いリポジトリは、本人に見えないもの */
  github: Record<string, Issue[]>;
  viewer?: { databaseId: number; login: string };
  configured?: string | null;
  clones?: { path: string; github: string; joined?: boolean; redmine?: string | null }[];
  tickets?: { mine: { id: number; author?: { id: number }; assigned_to?: { id: number; name?: string } }[]; listed: object };
  /** GitHub への n 回目（0 から）の答えを差し替える */
  gh?: (index: number) => CommandResult | Error | undefined;
};

function container(world: World) {
  const queries: string[] = [];
  const viewer = world.viewer ?? ME;
  const answer = (query: string): CommandResult => {
    const data: Record<string, unknown> = { viewer };
    const errors: object[] = [];
    for (const [, key = "", owner, name, args = ""] of query.matchAll(/(r\d+):repository\(owner:"([^"]+)",name:"([^"]+)"\)\{issues\(([^{]*\{[^}]*\}[^{]*\{[^}]*\})\)/g)) {
      const open = world.github[`${owner}/${name}`];
      if (open === undefined) {
        errors.push({ type: "NOT_FOUND", path: [key] });
        data[key] = null;
        continue;
      }
      const login = /assignee:"([^"]+)"/.exec(args)?.[1];
      const author = /createdBy:"([^"]+)"/.exec(args)?.[1];
      const isMine = (one: Issue) => (author === undefined ? (one.assignee ?? (one.assignee === null ? null : ME.login)) === login : one.author === author);
      const loginsOf = ({ assignee = ME.login, others = [] }: Issue) => [...(assignee === null ? [] : [assignee]), ...others];
      const mine = open.filter(isMine).map((one) => ({ number: one.number, title: one.title ?? `作業 ${one.number}`, updatedAt: timeOf(one.minutesAgo ?? 10_000 - one.number), ...(author === undefined ? {} : { assignees: { nodes: loginsOf(one).map((name) => ({ login: name })) } }) }));
      mine.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      const from = Number(/after:"(\d+)"/.exec(args)?.[1] ?? 0);
      const to = from + 100;
      data[key] = { issues: { totalCount: mine.length, pageInfo: { hasNextPage: to < mine.length, endCursor: String(to) }, nodes: mine.slice(from, to) }, ...(author === undefined ? {} : { mine: { totalCount: open.filter((one) => one.author === author && loginsOf(one).includes(author)).length } }) };
    }
    return { code: errors.length === 0 ? 0 : 1, stdout: JSON.stringify({ data, ...(errors.length === 0 ? {} : { errors }) }), stderr: "" };
  };
  const gh: CommandRunner = async (args) => {
    if (args[0] === "config") return world.configured === null ? { code: 1, stdout: "", stderr: "" } : ok(`${world.configured ?? viewer.login}\n`);
    const query = args.at(-1) ?? "";
    const given = world.gh?.(queries.length);
    queries.push(query);
    if (given instanceof Error) throw given;
    return given ?? answer(query);
  };
  const sh: CommandRunner = async (args) => {
    const script = args[1] ?? "";
    if (script.includes("remote get-url")) {
      const lines = (world.clones ?? []).map(({ path, github, joined, redmine }) => [path, `https://x:token@github.com/${github}.git`, joined === true ? "joined" : "", redmine === undefined ? "" : JSON.stringify({ issues: { primary: "redmine", redmine: redmine === null ? {} : { url: redmine } } })].join("\t"));
      return ok(`${lines.join("\n")}\n`);
    }
    if (script.includes("tickets list")) return ok(JSON.stringify(world.tickets?.listed));
    const url = args[args.indexOf("api") + 1];
    const mine = world.tickets?.mine ?? [];
    return ok(JSON.stringify({ status_code: 200, body: url === "/users/current.json" ? { user: { id: 7 } } : { issues: mine, total_count: mine.length } }));
  };
  const run = (command: string): CommandRunner => (command === "gh" ? gh : command === "sh" ? sh : async () => ({ code: 1, stdout: "", stderr: "" }));
  return { queries, place: { container_id: SESSION, run } };
}

/** 計画の `--status`。repos は、場所ごとの順番待ち・範囲の外の番号 */
const planOf = (repos: Record<string, { queue?: number[]; outside?: number[]; leaving?: boolean; items?: object[] }>): PlanFacts | null =>
  planFactsOf(
    {
      metrics: { repos: Object.entries(repos).map(([repo, { queue = [], outside = [], leaving = false }]) => ({ repo, queue, running: [], leaving, outside_why: { scope: outside, no_assignee: [] } })) },
      items: Object.entries(repos).flatMap(([repo, { items = [] }]) => items.map((item) => ({ kind: "issue", repo, ...item }))),
    },
    NOW,
  );

const WEB = { path: "/work/web", github: "acme/web" };
const API = { path: "/work/api", github: "acme/api" };

async function read(world: World, plan: PlanFacts | null = planOf({ "/work/web": {} }), repositories = ["acme/web"], authored?: true) {
  const { place, queries } = container(world);
  const parts: OwnIssuesFound[] = [];
  const wanted: OwnIssuesWanted = { session_id: SESSION, read_id: READ, github_user_ids: ["1001"], repositories, ...(authored === undefined ? {} : { authored }) };
  const found = await readOwnIssues(wanted, { jobs: localJobs((_id, command) => place.run(command)), isRunning: async () => true, maskOf: async () => (text) => text.replaceAll("hunter2", "***"), planOf: () => plan, nowMs: () => NOW }, (part) => parts.push(part));
  for (const one of [...parts, found]) expect(ownIssuesResult.safeParse({ session_id: SESSION, read_id: READ, found: one }).error).toBeUndefined();
  return { found, parts, queries, numbers: found.issues.map(({ number }) => number) };
}

describe("計画に無い自分の Issue を GitHub から読む", () => {
  it("計画のどの状態にもある Issue を除き、更新の新しい順に 50 件まで返す。51 件目からは件数とリンクにする", async () => {
    const states = ["running", "queued", "blocked", "waiting_on", "verifying", "asking", "done"].map((result, i) => ({ name: `#${60 - i}`, result }));
    const { found, numbers } = await read({ github: { "acme/web": issues(1, 60) }, clones: [WEB] }, planOf({ "/work/web": { items: states, queue: [53] } }));
    // 60〜54 は計画の項目、53 は順番待ちの番号だけにあるもの
    expect(numbers).toEqual(range(3, 50).reverse());
    expect(found.repositories).toEqual([{ github: "acme/web", rest: { count: 2, url: expect.stringMatching(/^https:\/\/github\.com\/acme\/web\/issues\?q=.*assignee/) } }]);
    expect(found.issues[0]).toEqual({ github: "acme/web", number: 52, title: "作業 52", url: "https://github.com/acme/web/issues/52", updated_at: timeOf(9_948), reason: null });
  });

  it("50 件に届くまで続きを読む。初めに読めた分がすべて計画にあれば、先には渡さない", async () => {
    const { numbers, parts, queries } = await read({ github: { "acme/web": issues(1, 250) }, clones: [WEB] }, planOf({ "/work/web": { queue: range(121, 130) } }));
    expect(numbers).toEqual(range(71, 50).reverse());
    expect(parts).toEqual([]);
    expect(queries).toHaveLength(2);
  });

  it("続きを読む間に、初めに読めた分を先に渡す", async () => {
    const { numbers, parts } = await read({ github: { "acme/web": issues(1, 200) }, clones: [WEB] }, planOf({ "/work/web": { queue: range(101, 90) } }));
    expect(parts.map(({ issues: part }) => part.map(({ number }) => number))).toEqual([range(191, 10).reverse()]);
    expect(numbers).toEqual([...range(191, 10).reverse(), ...range(61, 40).reverse()]);
  });

  it("続きを読むのは 3 回までにし、読み切れなければ、件数がこれより多いかもしれない印を付ける", async () => {
    const { numbers, found, queries } = await read({ github: { "acme/web": issues(1, 400) }, clones: [WEB] }, planOf({ "/work/web": { queue: range(51, 340) } }));
    expect(queries).toHaveLength(3);
    expect(numbers).toEqual(range(391, 10).reverse());
    // 読んでいない 100 件のうち、50 件は計画にある
    expect(found.repositories[0]?.rest).toMatchObject({ count: 50, at_least: true });
  });

  it("続きだけを読めなければ、読めた分を返す", async () => {
    const { numbers, found } = await read({ github: { "acme/web": issues(1, 200) }, clones: [WEB], gh: (index) => (index === 1 ? { code: 1, stdout: "", stderr: "gh: HTTP 502" } : undefined) }, planOf({ "/work/web": { queue: range(101, 90) } }));
    expect(found.problem).toBeNull();
    expect(numbers).toEqual(range(191, 10).reverse());
  });

  it("ほかの人の担当と担当者の無い Issue と、頼まれていないリポジトリの Issue を返さない", async () => {
    const mixed: Issue[] = [{ number: 1 }, { number: 2, assignee: "someone" }, { number: 3, assignee: null }];
    const { found, queries } = await read({ github: { "acme/web": mixed, "other/secret": issues(9, 1) }, clones: [WEB, { path: "/work/secret", github: "other/secret" }] });
    expect(found.issues.map(({ github, number }) => [github, number])).toEqual([["acme/web", 1]]);
    expect(queries.join()).not.toContain("secret");
  });

  it("本人が GitHub で見られないリポジトリは、題を返さず、そのリポジトリだけの読めない理由にする", async () => {
    const { found } = await read({ github: { "acme/web": issues(1, 1) }, clones: [WEB] }, planOf({ "/work/web": {} }), ["acme/web", "acme/hidden"]);
    expect(found.repositories).toEqual([{ github: "acme/web" }, { github: "acme/hidden", unread: "not_found" }]);
    expect(found.issues.map(({ github }) => github)).toEqual(["acme/web"]);
  });

  it("計画に無い理由を、分かるものだけ付ける", async () => {
    const world: World = { github: { "acme/web": issues(1, 2), "acme/api": issues(3, 1), "acme/docs": issues(4, 1), "acme/none": issues(5, 1) }, clones: [WEB, { ...API, joined: true }, { path: "/work/docs", github: "acme/docs" }] };
    const { found } = await read(world, planOf({ "/work/web": { outside: [2] } }), ["acme/web", "acme/api", "acme/docs", "acme/none"]);
    expect(Object.fromEntries(found.issues.map(({ number, reason }) => [number, reason]))).toEqual({ 1: null, 2: "out_of_scope", 3: "repo_left", 4: "repo_not_in_plan", 5: "repo_not_in_plan" });
    const leaving = await read({ github: { "acme/web": issues(1, 1) }, clones: [WEB] }, planOf({ "/work/web": { leaving: true } }));
    expect(leaving.found.issues[0]?.reason).toBe("repo_left");
  });

  it("題は、渡したシークレットの値を伏せて返す", async () => {
    const { found } = await read({ github: { "acme/web": [{ number: 1, title: "hunter2 を消す" }] }, clones: [WEB] });
    expect(found.issues[0]?.title).toBe("*** を消す");
  });

  it("`gh` の設定の名前が古ければ、今のアカウントの名前で読み直す", async () => {
    for (const configured of ["old-name", null]) expect((await read({ github: { "acme/web": [{ number: 1 }, { number: 2, assignee: "old-name" }] }, clones: [WEB], configured })).numbers).toEqual([1]);
  });

  it.each([
    ["GitHub に届かない", { gh: () => ({ code: 1, stdout: "", stderr: "error connecting to api.github.com" }) }, "unreachable"],
    ["GitHub が時間内に返さない", { gh: () => Object.assign(new Error("時間切れ"), { code: "ETIMEDOUT" }) }, "unreachable"],
    ["ログインしていない", { gh: () => ({ code: 4, stdout: "", stderr: "To get started with GitHub CLI, please run: gh auth login" }) }, "signed_out"],
    ["token が切れている", { gh: () => ({ code: 1, stdout: '{"message":"Bad credentials"}', stderr: "gh: Bad credentials (HTTP 401)" }) }, "signed_out"],
    ["つないだアカウントと違う", { viewer: { databaseId: 2002, login: "other" } }, "account_mismatch"],
  ] as const)("%sときは、何も返さずに理由を返す", async (_name, over, problem) => {
    const { found, parts } = await read({ github: { "acme/web": issues(1, 1) }, clones: [WEB], ...over });
    expect(found).toEqual({ problem, repositories: [], issues: [] });
    expect(parts).toEqual([]);
  });

  it("計画を読めなければ、計画に無いとは言えないので、理由を返す", async () => {
    expect((await read({ github: { "acme/web": issues(1, 1) }, clones: [WEB] }, null)).found.problem).toBe("other");
  });
});

describe("計画に無い自分のチケットを Redmine から読む", () => {
  const listed = (...numbers: number[]) => ({ error: null, items: numbers.map((number) => ({ number, subject: `チケット ${number}`, updated_on: timeOf(100 - number) })) });
  const mine = (id: number, user = 7) => ({ id, assigned_to: { id: user } });
  const redmine = { ...API, redmine: REDMINE };

  it("本人が担当のチケットを、Redmine のリンクと題で返す。同じ番号の GitHub の Issue は読まない", async () => {
    const world: World = { github: { "acme/web": [{ number: 11, minutesAgo: 95 }], "acme/api": issues(11, 1) }, clones: [WEB, redmine], tickets: { mine: [mine(11), mine(12), mine(14), mine(15, 99)], listed: listed(11, 12, 13, 15) } };
    const { found, queries } = await read(world, planOf({ "/work/web": {}, "/work/api": { queue: [12] } }), ["acme/web", "acme/api"]);
    // 12 は計画にある。13 はほかの人の担当、14 は抽出条件の外、15 は本人の入るグループの担当
    expect(found.issues.map(({ github, number, title, url }) => ({ github, number, title, url }))).toEqual([
      { github: "acme/api", number: 11, title: "チケット 11", url: `${REDMINE}/issues/11` },
      { github: "acme/web", number: 11, title: "作業 11", url: "https://github.com/acme/web/issues/11" },
    ]);
    expect(found.repositories).toEqual([{ github: "acme/web" }, { github: "acme/api", tracker: { kind: "redmine", url: REDMINE } }]);
    expect(queries.join()).not.toContain('name:"api"');
  });

  it("読む回数の上限までに読み切れなければ、残りの件数がこれより多いかもしれない印を付ける（#3687）", async () => {
    const many = Array.from({ length: 301 }, (_, i) => mine(i + 1));
    const { found } = await read({ github: {}, clones: [redmine], tickets: { mine: many, listed: listed(11) } }, planOf({}), ["acme/api"]);
    expect(found.repositories[0]?.rest).toEqual({ count: 1, url: expect.stringContaining(REDMINE), at_least: true });
  });

  it.each([
    ["資格情報が無い", { error: "auth", items: [] }, REDMINE, "auth"],
    ["リンクを作れる URL が設定に無い", listed(11), null, "other"],
  ] as const)("%sときは、そのリポジトリだけの読めない理由にし、GitHub の分は返す", async (_name, tickets, url, unread) => {
    const { found } = await read({ github: { "acme/web": issues(1, 1) }, clones: [WEB, { ...API, redmine: url }], tickets: { mine: [mine(11)], listed: tickets } }, planOf({ "/work/web": {} }), ["acme/web", "acme/api"]);
    expect(found.repositories[1]).toMatchObject({ github: "acme/api", unread });
    expect(found.issues.map(({ github }) => github)).toEqual(["acme/web"]);
  });
});

describe("計画に無い、自分が起票して担当でないものを読む（#3063）", () => {
  const authored = (from: number, count: number, over: Partial<Issue> = {}): Issue[] => issues(from, count).map((one) => ({ ...one, author: ME.login, assignee: null, ...over }));
  const readAuthored = async (world: World, plan = planOf({ "/work/web": {} }), repositories = ["acme/web"]) => await read(world, plan, repositories, true);

  it("自分が起票したもののうち、自分が担当のものと計画にあるものを除き、担当者を添えて新しい順に返す", async () => {
    const world: World = {
      github: { "acme/web": [...authored(1, 1), ...authored(2, 1, { assignee: "hanako", others: ["taro"] }), ...authored(3, 1, { assignee: "Mika" }), ...authored(4, 1, { assignee: "hanako", others: [ME.login] }), ...authored(5, 1), { number: 6, assignee: null, author: "hanako" }] },
      clones: [WEB],
    };
    const { found } = await readAuthored(world, planOf({ "/work/web": { queue: [5] } }));
    expect(found.issues.map(({ number, assignees }) => [number, assignees])).toEqual([[2, ["hanako", "taro"]], [1, []]]);
  });

  it("51 件目からは、自分が担当のものを数えない件数と、起票者で絞った一覧へのリンクにする", async () => {
    // 新しい 100 件はどれも自分が担当で、続きを読まないと 1 件も見つからない
    const { found, numbers, queries } = await readAuthored({ github: { "acme/web": [...authored(1, 60), ...authored(101, 100, { assignee: ME.login })] }, clones: [WEB] });
    expect(queries).toHaveLength(2);
    expect(numbers).toEqual(range(11, 50).reverse());
    const { rest } = found.repositories[0]!;
    expect(rest).toEqual({ count: 10, url: expect.any(String) });
    expect(new URL(rest!.url).searchParams.get("q")).toBe("is:issue is:open author:@me -assignee:@me sort:updated-desc");
  });

  it("ほかのリポジトリだけで 50 件に届いても、自分が担当のものしか読めていないリポジトリの続きを読む", async () => {
    const world: World = { github: { "acme/web": authored(1, 60, { minutesAgo: 9_000 }), "acme/api": [...authored(1, 1, { minutesAgo: 200 }), ...authored(101, 100, { assignee: ME.login, minutesAgo: 100 })] }, clones: [WEB, API] };
    const { found } = await readAuthored(world, planOf({ "/work/web": {}, "/work/api": {} }), ["acme/web", "acme/api"]);
    expect(found.issues[0]).toMatchObject({ github: "acme/api", number: 1 });
  });

  it("担当者の名前も、渡したシークレットの値を伏せて返す", async () => {
    expect((await readAuthored({ github: { "acme/web": authored(1, 1, { assignee: "hunter2" }) }, clones: [WEB] })).found.issues[0]?.assignees).toEqual(["***"]);
  });

  it("つないだアカウントと違えば、読んだものを捨てる", async () => {
    const { found } = await readAuthored({ github: { "acme/web": authored(1, 1) }, clones: [WEB], viewer: { databaseId: 2002, login: ME.login } });
    expect(found).toEqual({ problem: "account_mismatch", repositories: [], issues: [] });
  });

  it("Redmine は、本人が作成者で担当でないチケットを、担当者と Redmine のリンクで返す", async () => {
    const by = (id: number, assigned_to?: { id: number; name?: string }, author = 7) => ({ id, author: { id: author }, ...(assigned_to === undefined ? {} : { assigned_to }) });
    const listed = { error: null, items: [11, 12, 13, 14].map((number) => ({ number, subject: `チケット ${number}`, updated_on: timeOf(100 - number) })) };
    const world: World = { github: {}, clones: [{ ...API, redmine: REDMINE }], tickets: { mine: [by(11), by(12, { id: 8, name: "山田 花子" }), by(13, { id: 7, name: "本人" }), by(14, undefined, 8)], listed } };
    const { found } = await readAuthored(world, planOf({ "/work/api": {} }), ["acme/api"]);
    expect(found.issues.map(({ number, title, url, assignees }) => ({ number, title, url, assignees }))).toEqual([
      { number: 12, title: "チケット 12", url: `${REDMINE}/issues/12`, assignees: ["山田 花子"] },
      { number: 11, title: "チケット 11", url: `${REDMINE}/issues/11`, assignees: [] },
    ]);
  });
});

describe("読む頼みを受ける", () => {
  it("同じ頼みは、結果を送るまで読み直さない。読めた分は、続きの結果ができるまで印を付けて持つ", async () => {
    const { place, queries } = container({ github: { "acme/web": issues(1, 200) }, clones: [WEB] });
    const seen: (true | undefined)[] = [];
    const reader = createOwnIssuesReader({ jobs: localJobs((_id, command) => place.run(command)), isRunning: async () => true, maskOf: async () => (text) => text, planOf: () => planOf({ "/work/web": { queue: range(101, 90) } }), nowMs: () => NOW, onDone: () => seen.push(...reader.results().map(({ more }) => more)) });
    const wanted: OwnIssuesWanted = { session_id: SESSION, read_id: READ, github_user_ids: ["1001"], repositories: ["acme/web"] };
    reader.accept([wanted]);
    reader.accept([wanted]);
    await reader.idle();
    reader.accept([wanted]);
    await reader.idle();
    expect(seen).toEqual([true, undefined]);
    expect(queries).toHaveLength(2);
    reader.sent([...reader.results()]);
    expect(reader.results()).toEqual([]);
  });
});
