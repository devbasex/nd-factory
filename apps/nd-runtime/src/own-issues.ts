import type { OwnIssuesResult, OwnIssuesWanted } from "@nd-factory/contracts/machine-endpoint";
import { OWN_ISSUES_ASSIGNEE_MAX, OWN_ISSUES_ASSIGNEES_MAX, OWN_ISSUES_MAX, type OwnIssuesFound, ownIssuesFound, QUEUE_TITLE_MAX, type TitleMissing } from "@nd-factory/contracts/rows/local";
import type { SessionJobParams, SessionJobResult, SessionJobs } from "@nd-factory/contracts/runtime-channel";
import type { PlanFacts, RawOwnIssues } from "@nd-factory/contracts/runtime-channel/queues";
import type { IssueTracker } from "@nd-factory/contracts/values";
import { z } from "zod";
import type { CommandResult, CommandRunner } from "./command.ts";
import { readPlanFacts } from "./ndf-runs.ts";
import { createSerialResults, type SerialResults } from "./serial-results.ts";
import type { SessionPlace } from "./session-approvals.ts";
import { limited, safeText } from "./session-queue-items.ts";
import { githubOfOrigin, TITLE_MISSING, trackerOfProject } from "./session-queues.ts";
import type { Mask } from "./session-secrets.ts";
import { SESSION_ENV } from "./session-shell.ts";
import { isErrno } from "./state.ts";

// 計画に無い自分の Issue / チケットを、セッションのコンテナの中で読む（#2615。docs/nd-factory/detail/own-issues.md）。
// `gh` と redmine-cli は本人の資格情報で読むので、本人が見られないものは返らない。送るのは番号・題・リンク・更新の時刻と、自分が起票したものの担当者だけで、題は、渡したシークレットの値を本体が伏せてから切る

/** 1 回のコマンドを待つ上限（ミリ秒） */
const READ_TIMEOUT_MS = 30_000;
/** 続きを読む回数の上限と、1 回に 1 つのリポジトリから読む数 */
const ROUNDS_MAX = 3;
const PAGE = 100;
/** 周期の読み取りで覚えた計画を使う長さ（ミリ秒）。計画の読み取りは数秒かかるので、覚えた値があれば読み直さない */
const PLAN_KEEP_MS = 5 * 60_000;

type Problem = NonNullable<OwnIssuesFound["problem"]>;
/** 打った結果。時間切れなら null */
type Ran = CommandResult | null;

async function run(command: CommandRunner, args: readonly string[], signal?: AbortSignal, cwd?: string): Promise<Ran> {
  try {
    return await command(args, { timeoutMs: READ_TIMEOUT_MS, ...(cwd === undefined ? {} : { cwd }), ...(signal === undefined ? {} : { signal }) });
  } catch (error) {
    signal?.throwIfAborted();
    // 時間切れはつながらないものと同じに扱う。ほかは起動できない
    return isErrno(error, "ETIMEDOUT") ? null : { code: 127, stdout: "", stderr: "" };
  }
}

// ---- コンテナの中のクローン ----

/** コンテナの中のクローン 1 つ。joined は、計画に入ったことのある印（session.sh と session-queues.ts が置く）があるか */
export type Clone = { readonly path: string; readonly joined: boolean; readonly tracker: IssueTracker | null };
/**
 * セッションのリポジトリと、引数の名前のクローンの、場所・origin・計画に入ったことのある印・`.ndf/project.json` を、1 つずつタブ区切りの 1 行で出す。
 * 1 回で読むのは、コンテナへ打つ回数だけ初めの行が遅れるため。タブと改行は JSON の文字列の中に現れないので、消しても値は変わらない
 */
const CLONES = `for p in "$ND_RELAY_CONTAINER_NAME" "$@"; do
  d="/work/$p"; [ -e "$d/.git" ] || continue
  printf '%s\\t%s\\t' "$d" "$(git -C "$d" remote get-url origin 2> /dev/null)"
  [ ! -e "/work/.nd/planned-$p" ] || printf joined
  printf '\\t'; cat "$d/.ndf/project.json" 2> /dev/null | tr -d '\\t\\r\\n'; echo
done`;

/** リポジトリ（小文字の owner/name）ごとのクローン。コンテナの中で打てなければ null */
export async function readClones(place: SessionPlace, repositories: readonly string[], signal?: AbortSignal): Promise<ReadonlyMap<string, Clone> | null> {
  const result = await run(place.run("sh"), ["-c", CLONES, "sh", ...repositories.map((name) => name.slice(name.indexOf("/") + 1))], signal);
  if (result?.code !== 0) return null;
  const wanted = new Set(repositories.map((name) => name.toLowerCase()));
  return new Map(
    result.stdout.split("\n").flatMap((line) => {
      const [path = "", origin = "", joined, project = ""] = line.split("\t");
      const github = githubOfOrigin(origin)?.toLowerCase();
      return github === undefined || !wanted.has(github) ? [] : [[github, { path, joined: joined === "joined", tracker: trackerOfProject(project) }] as const];
    }),
  );
}

/** 計画から外したリポジトリか。NDF は外したことを覚えないので、入ったことのある印で見分ける */
export const hasLeft = (clone: Clone, plan: PlanFacts): boolean => {
  const planned = plan.repos.get(clone.path);
  return planned === undefined ? clone.joined : planned.leaving;
};

// ---- GitHub ----

const graphqlOutput = z.looseObject({
  data: z.record(z.string(), z.unknown()).nullish().catch(null),
  errors: z.array(z.looseObject({ type: z.string().optional().catch(undefined), path: z.array(z.unknown()).optional().catch(undefined) })).optional().catch(undefined),
});
type Graphql = z.infer<typeof graphqlOutput>;
/** `gh` がログインしていないときの終了コード */
const GH_SIGNED_OUT = 4;
/** GitHub に届かないときの `gh` の文 */
const UNREACHABLE = /error connecting|dial tcp|no such host|timeout|timed out|connection (?:refused|reset)|TLS handshake|network is unreachable|\bHTTP 5\d\d\b/i;

/** GraphQL を 1 回打つ。読めなければ理由。無いリポジトリが混ざると、`gh` は読めた分を出したうえで 1 で終わる */
async function askGithub(place: SessionPlace, query: string, signal?: AbortSignal): Promise<Graphql | Problem> {
  const result = await run(place.run("gh"), ["api", "graphql", "-f", `query=${query}`], signal);
  if (result === null) return "unreachable";
  let output: Graphql | undefined;
  try {
    output = graphqlOutput.safeParse(JSON.parse(result.stdout)).data;
  } catch {
    // JSON でない。下で終了コードと文から理由を決める
  }
  if (output?.data != null) return output;
  if (result.code === GH_SIGNED_OUT || /\bHTTP 401\b/.test(result.stderr)) return "signed_out";
  return UNREACHABLE.test(result.stderr) ? "unreachable" : "other";
}

const viewerData = z.looseObject({ viewer: z.looseObject({ databaseId: z.int(), login: z.string().min(1) }) });
const VIEWER = "viewer{databaseId login}";
/** 読んだアカウントの名前。つないだアカウント（users）のどれとも違えば理由 */
function accountOf({ data }: Graphql, users: readonly string[]): { readonly login: string } | Problem {
  const viewer = viewerData.safeParse(data).data?.viewer;
  if (viewer === undefined) return "other";
  return users.includes(String(viewer.databaseId)) ? { login: viewer.login } : "account_mismatch";
}
/** `gh` の設定にある名前。GitHub に聞かずに分かるが、環境変数の token では違い得るので、読んだ結果のアカウントと照らして使う。無ければ null */
async function configuredLogin(place: SessionPlace, signal?: AbortSignal): Promise<string | null> {
  const result = await run(place.run("gh"), ["config", "get", "user", "-h", "github.com"], signal);
  return (result?.code === 0 && result.stdout.trim()) || null;
}
/** コンテナの `gh` のアカウントの名前。つないだアカウント（users）のどれとも違うか、読めなければ理由 */
export async function readAccount(place: SessionPlace, users: readonly string[], signal?: AbortSignal): Promise<{ readonly login: string } | Problem> {
  const output = await askGithub(place, `query{${VIEWER}}`, signal);
  if (typeof output === "string") return output;
  return accountOf(output, users);
}

/** 自分が担当のものと、自分が起票し自分が担当でないもの（#3063）のどちらを読むか */
type Relation = "assigned" | "authored";
/** 読んだ Issue / チケット 1 つ。assignees は自分が起票したものを読んだときだけ持つ */
type Found = { readonly number: number; readonly title: string; readonly updated_at: string; readonly assignees?: readonly string[] };
/** リポジトリ 1 つから読んだもの。total は読む対象の開いた数、next は続きの位置（読み終えたら null）、oldest は読んだうち最も古い更新の時刻（まだ読めていなければ null）。isPartial は、読む回数の上限で止め、total が正しい数より少ないかもしれない印 */
type Stream = { readonly github: string; readonly issues: Found[]; total: number; next: string | null; oldest: string | null; unread?: TitleMissing; isPartial?: true };

const issuesNode = z.looseObject({
  issues: z.looseObject({
    totalCount: z.int().min(0),
    pageInfo: z.looseObject({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
    nodes: z.array(
      z.looseObject({ number: z.int().min(1), title: z.string(), updatedAt: z.iso.datetime({ offset: true }), assignees: z.looseObject({ nodes: z.array(z.looseObject({ login: z.string() })) }).optional() }),
    ),
  }),
  // 自分が起票したもののうち、自分が担当の数
  mine: z.looseObject({ totalCount: z.int().min(0) }).optional(),
});
/** GraphQL の絞り込みは「担当でない」を書けないので、自分が起票したものは担当者も読み、受けてから除く。除く数は別に数える */
const FIELDS: Readonly<Record<Relation, (login: string) => { readonly filter: string; readonly node: string; readonly more: string }>> = {
  assigned: (login) => ({ filter: `assignee:${login}`, node: "", more: "" }),
  authored: (login) => ({
    filter: `createdBy:${login}`,
    node: ` assignees(first:${OWN_ISSUES_ASSIGNEES_MAX}){nodes{login}}`,
    more: ` mine:issues(states:OPEN,filterBy:{createdBy:${login},assignee:${login}}){totalCount}`,
  }),
};
const issuesField = (login: string, relation: Relation, { github, next }: Stream, index: number): string => {
  const [owner, name] = github.split("/");
  const { filter, node, more } = FIELDS[relation](JSON.stringify(login));
  return `r${index}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){issues(first:${PAGE},${next === null ? "" : `after:${JSON.stringify(next)},`}states:OPEN,orderBy:{field:UPDATED_AT,direction:DESC},filterBy:{${filter}}){totalCount pageInfo{hasNextPage endCursor} nodes{number title updatedAt${node}}}${more}}`;
};
/** GraphQL の失敗の種類と、そのリポジトリだけを読めなかった理由 */
const REPOSITORY_ERRORS: ReadonlyMap<string | undefined, TitleMissing> = new Map([
  ["NOT_FOUND", "not_found"],
  ["FORBIDDEN", "forbidden"],
]);

/**
 * login が担当の（relation が authored なら、起票して担当でない）Issue を、streams の続きから 1 回で読み足す。打てないか、アカウントがつないだもの（users）と違えば、理由を返して何も足さない。
 * login が今のアカウントの名前と違えば（`gh` の設定が古い）、今の名前で読み直す。読んだときの名前を返す
 */
async function readRound(place: SessionPlace, login: string, { github_user_ids: users, relation }: { readonly github_user_ids: readonly string[]; readonly relation: Relation }, streams: readonly Stream[], signal?: AbortSignal): Promise<{ readonly login: string } | Problem> {
  const output = await askGithub(place, `query{${VIEWER} ${streams.map((stream, index) => issuesField(login, relation, stream, index)).join(" ")}}`, signal);
  if (typeof output === "string") return output;
  const account = accountOf(output, users);
  if (typeof account === "string") return account;
  if (account.login.toLowerCase() !== login.toLowerCase()) return await readRound(place, account.login, { github_user_ids: users, relation }, streams, signal);
  streams.forEach((stream, index) => {
    const read = issuesNode.safeParse(output.data?.[`r${index}`]).data;
    if (read === undefined) {
      stream.next = null;
      if (stream.oldest === null) stream.unread = REPOSITORY_ERRORS.get(output.errors?.find(({ path }) => path?.[0] === `r${index}`)?.type) ?? "other";
      return;
    }
    const { totalCount, pageInfo, nodes } = read.issues;
    const found = nodes.map(({ number, title, updatedAt, assignees }) => ({ number, title, updated_at: new Date(updatedAt).toISOString(), ...(relation === "assigned" ? {} : { assignees: (assignees?.nodes ?? []).map((one) => one.login) }) }));
    stream.issues.push(...found.filter((one) => one.assignees?.some((name) => name.toLowerCase() === login.toLowerCase()) !== true));
    stream.total = totalCount - (read.mine?.totalCount ?? 0);
    stream.oldest = found.at(-1)?.updated_at ?? "";
    stream.next = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  });
  return account;
}

// ---- Redmine ----

/** 対象の開いたチケット。抽出条件とプロジェクトの範囲は NDF が当てる。本文は長いので、使う項目だけを通す */
const TICKETS = `cd "$1" || exit 1; ${SESSION_ENV}ndf --output-format=json tickets list --state open | tail -n 1 | jq -c '{error: .metrics.error, items: [.items[]? | {number, subject, updated_on}]}'`;
/** redmine-cli を、渡したシークレットと PATH で打つ。NDF の `tickets list` は担当者を返さないので、自分の番号はここから取る */
const REDMINE = `cd "$1" || exit 1; shift; ${SESSION_ENV}exec redmine "$@"`;
const ticketsOutput = z.looseObject({
  error: z.string().nullish(),
  items: z.array(z.looseObject({ number: z.int().min(1), subject: z.string(), updated_on: z.iso.datetime({ offset: true }) })),
});
const redmineReply = z.looseObject({ status_code: z.int(), body: z.unknown() });
const userBody = z.looseObject({ user: z.looseObject({ id: z.int() }) });
const redmineUser = z.looseObject({ id: z.int(), name: z.string().optional() });
const mineBody = z.looseObject({ issues: z.array(z.looseObject({ id: z.int(), author: redmineUser.nullish(), assigned_to: redmineUser.nullish() })), total_count: z.int() });
type RedmineIssue = z.infer<typeof mineBody>["issues"][number];
/** Redmine の抽出の条件と、受けた 1 件を残すか。`me` は本人の入るグループの担当も返すので、本人の ID と照らす */
const REDMINE_MINE: Readonly<Record<Relation, { readonly param: string; readonly isMine: (issue: RedmineIssue, me: number) => boolean }>> = {
  assigned: { param: "assigned_to_id=me", isMine: ({ assigned_to }, me) => assigned_to?.id === me },
  authored: { param: "author_id=me", isMine: ({ author, assigned_to }, me) => author?.id === me && assigned_to?.id !== me },
};

/** Redmine の状態と、フロントに出す理由 */
const REDMINE_ERRORS: ReadonlyMap<number, TitleMissing> = new Map([
  [401, "auth"],
  [403, "forbidden"],
  [404, "not_found"],
]);

/** Redmine を 1 回読む。本文か、読めない理由 */
async function askRedmine(place: SessionPlace, path: string, url: string, params: readonly string[], signal?: AbortSignal): Promise<{ readonly body: unknown } | TitleMissing> {
  const result = await run(place.run("sh"), ["-c", REDMINE, "sh", path, "api", url, "-X", "GET", "-i", "-o", "json", ...params.flatMap((param) => ["-f", param])], signal);
  if (result === null) return "connect";
  if (result.code === 127) return "no_cli";
  try {
    // 応答は、文字列の中に生の制御文字を含みうる
    // eslint-disable-next-line no-control-regex
    const reply = redmineReply.parse(JSON.parse(result.stdout.replace(/[\u0000-\u001f]/g, " ")));
    if (reply.status_code === 200) return { body: reply.body };
    return REDMINE_ERRORS.get(reply.status_code) ?? (reply.status_code >= 500 ? "connect" : "other");
  } catch {
    return /auth_failed/.test(result.stderr) ? "auth" : result.code === 0 ? "other" : "connect";
  }
}

/** 本人の（relation で選ぶ）開いたチケットの番号と担当者の名前。担当者がいなければ空。isAll は、上限までに読み切ったか */
async function readMine(place: SessionPlace, path: string, relation: Relation, signal?: AbortSignal): Promise<{ readonly mine: ReadonlyMap<number, readonly string[]>; readonly isAll: boolean } | TitleMissing> {
  const user = await askRedmine(place, path, "/users/current.json", [], signal);
  if (typeof user === "string") return user;
  const me = userBody.safeParse(user.body).data?.user.id;
  if (me === undefined) return "other";
  const { param, isMine } = REDMINE_MINE[relation];
  const mine = new Map<number, readonly string[]>();
  for (let round = 0; round < ROUNDS_MAX; round += 1) {
    const page = await askRedmine(place, path, "/issues.json", [param, "status_id=open", "sort=updated_on:desc", `limit=${PAGE}`, `offset=${round * PAGE}`], signal);
    if (typeof page === "string") return page;
    const body = mineBody.safeParse(page.body).data;
    if (body === undefined) return "other";
    for (const issue of body.issues) if (isMine(issue, me)) mine.set(issue.id, issue.assigned_to == null ? [] : [issue.assigned_to.name ?? `#${issue.assigned_to.id}`]);
    if (body.issues.length === 0 || (round + 1) * PAGE >= body.total_count) return { mine, isAll: true };
  }
  return { mine, isAll: false };
}

async function readTickets(place: SessionPlace, path: string, signal?: AbortSignal): Promise<Found[] | TitleMissing> {
  const result = await run(place.run("sh"), ["-c", TICKETS, "sh", path], signal);
  if (result === null) return "connect";
  try {
    const { error, items } = ticketsOutput.parse(JSON.parse(result.stdout));
    if (error != null) return TITLE_MISSING.get(error) ?? "other";
    return items.map(({ number, subject, updated_on }) => ({ number, title: subject, updated_at: new Date(updated_on).toISOString() }));
  } catch {
    return "other";
  }
}

/** 管理先が Redmine のリポジトリの、本人の（relation で選ぶ）開いたチケット。リンクを作れる URL が設定に無ければ読まない */
async function readRedmine(place: SessionPlace, github: string, { path, tracker }: Clone, relation: Relation, signal?: AbortSignal): Promise<Stream> {
  const stream = (issues: Found[], isAll: boolean): Stream => ({ github, issues, total: issues.length + (isAll ? 0 : 1), next: null, oldest: null, ...(isAll ? {} : { isPartial: true as const }) });
  if (tracker?.url == null) return { ...stream([], true), unread: "other" };
  const [mine, tickets] = await Promise.all([readMine(place, path, relation, signal), readTickets(place, path, signal)]);
  if (typeof tickets === "string") return { ...stream([], true), unread: tickets };
  if (typeof mine === "string") return { ...stream([], true), unread: mine };
  const found = tickets.flatMap((ticket) => {
    const assignees = mine.mine.get(ticket.number);
    return assignees === undefined ? [] : [{ ...ticket, ...(relation === "assigned" ? {} : { assignees }) }];
  });
  return stream(found, mine.isAll);
}

// ---- まとめる ----

/** 計画のどの状態にも無いものだけを、リポジトリと合わせて新しい順に並べたもの */
type Outside = Found & { readonly github: string };
type Reading = { readonly clones: ReadonlyMap<string, Clone>; readonly plan: PlanFacts; readonly relation: Relation };

const plannedIn = ({ clones, plan }: Reading, github: string) => {
  const clone = clones.get(github.toLowerCase());
  return clone === undefined ? undefined : plan.repos.get(clone.path);
};
const outsideOf = (reading: Reading, streams: readonly Stream[]): Outside[] =>
  streams
    .flatMap(({ github, issues }) => {
      const planned = plannedIn(reading, github);
      // 読む間に更新された Issue は、次のページにも出る
      return [...new Map(issues.map((one) => [one.number, one])).values()].filter(({ number }) => planned?.numbers.has(number) !== true).map((one) => ({ ...one, github }));
    })
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));

/** 計画に無い理由。分からなければ null */
function reasonOf({ clones, plan }: Reading, github: string, number: number): OwnIssuesFound["issues"][number]["reason"] {
  const clone = clones.get(github.toLowerCase());
  if (clone !== undefined && hasLeft(clone, plan)) return "repo_left";
  const planned = clone === undefined ? undefined : plan.repos.get(clone.path);
  if (planned === undefined) return "repo_not_in_plan";
  return planned.outside.has(number) ? "out_of_scope" : null;
}

/** 一覧の絞り込み（GitHub の検索の文と、Redmine の条件） */
const LIST_FILTERS: Readonly<Record<Relation, { readonly github: string; readonly redmine: string }>> = {
  assigned: { github: "assignee:@me", redmine: "assigned_to_id=me" },
  authored: { github: "author:@me -assignee:@me", redmine: "author_id=me" },
};
/** 管理先の、自分の開いた Issue / チケットの一覧 */
const listUrl = (relation: Relation, github: string, tracker: IssueTracker | null): string =>
  tracker?.url == null
    ? `https://github.com/${github}/issues?q=${encodeURIComponent(`is:issue is:open ${LIST_FILTERS[relation].github} sort:updated-desc`)}`
    : `${tracker.url}/issues?set_filter=1&${LIST_FILTERS[relation].redmine}`;
const issueUrl = (github: string, tracker: IssueTracker | null, number: number): string => `${tracker?.url ?? `https://github.com/${github}`}/issues/${number}`;

/** 載せなかった分の件数。まだ読んでいない分は、計画にあるかもしれない数を引いた、少なくともある数だけを数える */
function restOf(reading: Reading, { github, issues, total, isPartial }: Stream, tracker: IssueTracker | null, hidden: number): { rest?: NonNullable<OwnIssuesFound["repositories"][number]["rest"]> } {
  const read = new Set(issues.map(({ number }) => number));
  const unread = Math.max(0, total - read.size);
  const maybePlanned = [...(plannedIn(reading, github)?.numbers ?? [])].filter((number) => !read.has(number)).length;
  const count = hidden + Math.max(0, unread - maybePlanned);
  return count === 0 ? {} : { rest: { count, url: listUrl(reading.relation, github, tracker), ...(isPartial === true || (unread > 0 && maybePlanned > 0) ? { at_least: true as const } : {}) } };
}

function foundOf(reading: Reading, streams: readonly Stream[]): RawOwnIssues {
  const outside = outsideOf(reading, streams);
  const trackerOf = (github: string): IssueTracker | null => reading.clones.get(github.toLowerCase())?.tracker ?? null;
  const { kept } = limited(outside, OWN_ISSUES_MAX);
  const hidden = outside.slice(kept.length);
  return {
    problem: null,
    repositories: streams.map((stream) => {
      const { github, unread } = stream;
      const tracker = trackerOf(github);
      const rest = restOf(reading, stream, tracker, hidden.filter((one) => one.github === github).length);
      return { github, ...(tracker === null ? {} : { tracker }), ...(unread === undefined ? {} : { unread }), ...rest };
    }),
    issues: kept.map(({ github, number, title, updated_at, assignees }) => ({
      github,
      number,
      title,
      url: issueUrl(github, trackerOf(github), number),
      updated_at,
      reason: reasonOf(reading, github, number),
      ...(assignees === undefined ? {} : { assignees: [...assignees] }),
    })),
  };
}

/** 上限までの並びを確かめるのに、続きを読むリポジトリ。上限に届いていれば、その最後より新しいものが残り得るものだけにする */
function unsettled(reading: Reading, streams: readonly Stream[]): Stream[] {
  const last = outsideOf(reading, streams)[OWN_ISSUES_MAX - 1]?.updated_at;
  return streams.filter(({ next, oldest }) => next !== null && (last === undefined || (oldest ?? "") > last));
}

const unreadable = (problem: Problem): RawOwnIssues & OwnIssuesFound => ({ problem, repositories: [], issues: [] });

/** 頼み 1 つを読む。続きを読む間は、読めた分を yield で渡す。題は伏せていない。止める合図のほかでは投げない */
async function* findOwnIssues(place: SessionPlace, { wanted, now, plan: known }: SessionJobParams<"read_own_issues">, signal?: AbortSignal): AsyncGenerator<RawOwnIssues, RawOwnIssues, undefined> {
  const [configured, clones] = await Promise.all([configuredLogin(place, signal), readClones(place, wanted.repositories, signal)]);
  if (clones === null) return unreadable("other");
  const plan = known !== null && now - known.at < PLAN_KEEP_MS ? known : await readPlanFacts(place.run("ndf"), [...clones.values()][0]?.path ?? "/work", now, signal);
  // 計画を読めなければ、計画に無いとは言えない
  if (plan === null) return unreadable("other");
  const relation = wanted.authored === true ? "authored" : "assigned";
  const reading: Reading = { clones, plan, relation };
  const isRedmine = (github: string): boolean => clones.get(github.toLowerCase())?.tracker != null;
  const streams = wanted.repositories.filter((github) => !isRedmine(github)).map((github): Stream => ({ github, issues: [], total: 0, next: null, oldest: null }));
  // GitHub から読むなら、初めの 1 回でアカウントも確かめる。初めの行までの往復を 1 回減らすため
  let account = configured !== null && streams.length > 0 ? { login: configured } : await readAccount(place, wanted.github_user_ids, signal);
  if (typeof account === "string") return unreadable(account);
  const tickets: Stream[] = [];
  const reads = wanted.repositories.filter(isRedmine).map(async (github) => {
    const clone = clones.get(github.toLowerCase());
    if (clone !== undefined) tickets.push(await readRedmine(place, github, clone, relation, signal));
  });
  const redmine = Promise.all(reads);
  // 先に GitHub の側が投げても、捨てられた失敗にしない
  redmine.catch(() => undefined);
  let due = streams;
  for (let round = 0; round < ROUNDS_MAX && due.length > 0; round += 1) {
    const read = await readRound(place, account.login, { github_user_ids: wanted.github_user_ids, relation }, due, signal);
    // 初めの 1 回が打てなければ、本人かを確かめられていないので、Redmine の分も返さない。続きだけを読めなければ、読めた分を返す
    if (typeof read === "string" && round === 0) return unreadable(read);
    if (typeof read === "string") break;
    account = read;
    due = unsettled(reading, streams);
    const isLast = (due.length === 0 || round === ROUNDS_MAX - 1) && tickets.length === reads.length;
    const part = isLast ? null : foundOf(reading, [...streams, ...tickets]);
    if (part !== null && part.issues.length > 0) yield part;
  }
  await redmine;
  return foundOf(reading, wanted.repositories.flatMap((github) => [...streams, ...tickets].find((one) => one.github === github) ?? []));
}

/** 仕事 `read_own_issues` の実装。読めた分だけを返した頼みは、次に頼まれるまで続きを持つ。持っていなければ（通り道が切れた後など）、初めから読む */
export function createOwnIssuesReads(placeOf: (sessionId: string) => SessionPlace, signal?: AbortSignal) {
  const reading = new Map<string, ReturnType<typeof findOwnIssues>>();
  return async (params: SessionJobParams<"read_own_issues">): Promise<SessionJobResult<"read_own_issues">> => {
    const { session_id, read_id } = params.wanted;
    const read = reading.get(read_id) ?? findOwnIssues(placeOf(session_id), params, signal);
    reading.delete(read_id);
    const { done, value } = await read.next();
    if (done !== true) reading.set(read_id, read);
    return { found: value, more: done !== true };
  };
}

export type OwnIssuesDeps = {
  readonly jobs: SessionJobs;
  /** セッションのコンテナが動いているか */
  readonly isRunning: (sessionId: string) => Promise<boolean>;
  /** 渡したシークレットの値を伏せる。分からなければ null（題を送らない） */
  readonly maskOf: (sessionId: string) => Promise<Mask | null>;
  /** 周期の読み取りで覚えた計画。まだ読めていなければ null */
  readonly planOf: (sessionId: string) => PlanFacts | null;
  readonly nowMs: () => number;
  readonly signal?: AbortSignal | undefined;
};

/** 頼み 1 つを読み、題と担当者の名前を伏せてから切る。続きを読む間は、読めた分を onPart に渡す */
export async function readOwnIssues(wanted: OwnIssuesWanted, { jobs, isRunning, maskOf, planOf, nowMs }: Omit<OwnIssuesDeps, "signal">, onPart: (found: OwnIssuesFound) => void): Promise<OwnIssuesFound> {
  const mask = (await isRunning(wanted.session_id)) ? await maskOf(wanted.session_id) : null;
  if (mask === null) return unreadable("other");
  for (;;) {
    const { found, more } = await jobs.read_own_issues({ wanted, now: nowMs(), plan: planOf(wanted.session_id) });
    const safe = ownIssuesFound.parse({
      ...found,
      issues: found.issues.map(({ assignees, ...issue }) => ({
        ...issue,
        title: safeText(mask(issue.title), QUEUE_TITLE_MAX),
        ...(assignees === undefined ? {} : { assignees: assignees.map((name) => safeText(mask(name), OWN_ISSUES_ASSIGNEE_MAX)) }),
      })),
    });
    if (!more) return safe;
    onPart(safe);
  }
}

/** 受け取った頼みを、裏で 1 つずつ読む。送り終えた頼みがもう一度届いたら（サーバーが書けなかった）、読み直す */
export function createOwnIssuesReader(deps: OwnIssuesDeps & { readonly onDone: () => void }): SerialResults<OwnIssuesWanted, OwnIssuesResult> {
  /** 続きを読んでいる頼みの、読めた分（頼みの ID ごとに最後のもの） */
  const parts = new Map<string, OwnIssuesResult>();
  const serial = createSerialResults<OwnIssuesWanted, OwnIssuesResult>({
    idOf: ({ read_id }) => read_id,
    skip: ({ read_id }, pending) => pending.some((result) => result.read_id === read_id),
    run: async (wanted) => {
      const { session_id, read_id } = wanted;
      const onPart = (found: OwnIssuesFound): void => {
        parts.set(read_id, { session_id, read_id, found, more: true });
        deps.onDone();
      };
      try {
        return { session_id, read_id, found: await readOwnIssues(wanted, deps, onPart) };
      } catch {
        deps.signal?.throwIfAborted();
        return { session_id, read_id, found: unreadable("other") };
      } finally {
        parts.delete(read_id);
      }
    },
    signal: deps.signal,
    onDone: deps.onDone,
  });
  return {
    ...serial,
    results: () => [...parts.values(), ...serial.results()],
    sent: (results) => {
      for (const [id, part] of parts) if (results.includes(part)) parts.delete(id);
      serial.sent(results);
    },
  };
}
