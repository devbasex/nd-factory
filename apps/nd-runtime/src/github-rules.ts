import type { AuditGithub } from "@nd-factory/contracts/rows/audit";
import { type GithubPublication, githubPublication, type GithubVisibility } from "@nd-factory/contracts/rows/local";
import { type DocumentNode, Kind, type OperationDefinitionNode, parse, print, valueFromASTUntyped } from "graphql";

// GitHub の仲立ちの規則（docs/nd-factory/detail/work-repository.md の「GitHub の仲立ち」）。コンテナの git と gh の要求 1 つを、読む・書く・拒むに分け、書くなら宛先と中身を取り出す。
// 知らない形は拒む。GitHub が別の読み方をしないよう、書く要求は読み取った中身から組み直したもの（パス・本文・GraphQL の文書）だけを送る。通信はせず、宛先を確かめるのは github-gate.ts

type WriteKind = AuditGithub["kind"];
/** 宛先のリポジトリ。名前か、GraphQL の node の ID（リポジトリ・Issue・Pull Request・コメント） */
export type Destination = { readonly name: string } | { readonly node: string };
/** 公開の宛先へ出す文。comment の番号が node の ID からしか分からなければ null */
export type Draft = GithubPublication | { readonly action: "comment"; readonly number: null; readonly body: string };
type Service = "api" | "git";
/** GitHub へ送るもの。path は確かめたリポジトリの今の正式な名前から作る */
export type Forward = { readonly service: Service; readonly method: string; readonly path: (repository: string) => string; readonly body: Buffer | null };
type RefUpdate = { readonly ref: string; readonly deletes: boolean };
export type WritePlan = {
  readonly action: "write";
  readonly kind: WriteKind;
  readonly destination: Destination;
  readonly forward: Forward;
  /** 公開と internal の宛先なら、代わりに本人へ見せる文。無ければ、その宛先へは出せない */
  readonly draft: Draft | null;
  /** git push が変える参照。push の前の問い合わせなら空 */
  readonly refs: readonly RefUpdate[];
};
export type Plan = WritePlan | { readonly action: "read"; readonly forward: Forward } | { readonly action: "refuse"; readonly reason: RefusalReason };
export type RefusalReason = "host" | "path" | "operation" | "body" | "publication_body" | "public_repository" | "default_branch" | "branch" | "delete" | "merge" | "not_private";

export type GateRequest = { readonly method: string; readonly host: string; readonly path: string; readonly body: Buffer };

const refuse = (reason: RefusalReason): Plan => ({ action: "refuse", reason });

const API_HOSTS: ReadonlySet<string> = new Set(["api.github.com", "api.github.localhost"]);
const GIT_HOSTS: ReadonlySet<string> = new Set(["github.com", "github.localhost"]);

/** 要求 1 つを読み分ける */
export function planOf(request: GateRequest): Plan {
  const host = request.host.toLowerCase().replace(/:\d+$/, "");
  if (API_HOSTS.has(host)) return apiPlan(request);
  return GIT_HOSTS.has(host) ? gitPlan(request) : refuse("host");
}

// ---- REST ----

/** 読める API の頭の語。アカウントの設定（メールアドレス・鍵・token の一覧など）は読ませない */
const READABLE = /^\/(?:repos|repositories|search|users|orgs|issues|rate_limit|meta|user\/(?:repos|orgs|issues|teams|subscriptions))(?:\/|$)|^\/user$/;
const NAME = "([A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9_.-]+)";
const isRepositoryName = (name: string): boolean => new RegExp(`^${NAME}$`).test(name) && !/^\.{1,2}$/.test(name.split("/")[1] ?? "");

type Json = Record<string, unknown>;
type RestRule = { readonly method: string; readonly path: RegExp; readonly kind: WriteKind; readonly fields: readonly string[]; readonly draft?: (body: Json, number: number) => Draft | null };
const issueDraft = (body: Json): Draft | null => draftOf({ action: "issue", title: body["title"], body: body["body"] });
const commentDraft = (body: Json, number: number): Draft | null => draftOf({ action: "comment", number, body: body["body"] });
const ISSUE_FIELDS = ["title", "body", "labels", "assignees", "milestone"];
/** 通す REST の書き込み。載っていないもの（ファイルと参照の書き換え・承認のレビュー・設定・削除など）は拒む */
const REST_RULES: readonly RestRule[] = [
  { method: "POST", path: /^\/issues$/, kind: "issue", fields: ISSUE_FIELDS, draft: issueDraft },
  { method: "PATCH", path: /^\/issues\/(\d+)$/, kind: "issue", fields: [...ISSUE_FIELDS, "state", "state_reason"] },
  { method: "POST", path: /^\/issues\/(\d+)\/comments$/, kind: "comment", fields: ["body"], draft: commentDraft },
  { method: "PATCH", path: /^\/issues\/comments\/(\d+)$/, kind: "comment", fields: ["body"] },
  { method: "POST", path: /^\/issues\/(\d+)\/labels$/, kind: "issue", fields: ["labels"] },
  { method: "DELETE", path: /^\/issues\/(\d+)\/labels\/(?:[\w.~-]|%[0-9A-Fa-f]{2})+$/, kind: "issue", fields: [] },
  { method: "POST", path: /^\/issues\/(\d+)\/assignees$/, kind: "issue", fields: ["assignees"] },
  { method: "DELETE", path: /^\/issues\/(\d+)\/assignees$/, kind: "issue", fields: ["assignees"] },
  { method: "POST", path: /^\/pulls$/, kind: "pull_request", fields: ["title", "body", "head", "base", "draft", "maintainer_can_modify", "issue"] },
  { method: "PATCH", path: /^\/pulls\/(\d+)$/, kind: "pull_request", fields: ["title", "body", "state", "base", "maintainer_can_modify"] },
  { method: "POST", path: /^\/pulls\/(\d+)\/comments$/, kind: "comment", fields: ["body", "commit_id", "path", "line", "side", "start_line", "start_side", "in_reply_to", "subject_type"] },
  { method: "POST", path: /^\/pulls\/(\d+)\/requested_reviewers$/, kind: "pull_request", fields: ["reviewers", "team_reviewers"] },
  { method: "DELETE", path: /^\/pulls\/(\d+)\/requested_reviewers$/, kind: "pull_request", fields: ["reviewers", "team_reviewers"] },
  { method: "PUT", path: /^\/pulls\/(\d+)\/merge$/, kind: "merge", fields: ["commit_title", "commit_message", "sha", "merge_method"] },
];

/** 出してよい文の形なら、その文。題も本文も無い・長すぎるものは null */
function draftOf(value: { readonly action: "issue"; readonly title: unknown; readonly body: unknown } | { readonly action: "comment"; readonly number: number | null; readonly body: unknown }): Draft | null {
  const checked = githubPublication.safeParse(value.action === "comment" && value.number === null ? { ...value, number: 1 } : value);
  if (!checked.success) return null;
  return value.action === "comment" && value.number === null ? { action: "comment", number: null, body: checked.data.body } : checked.data;
}

/** 空のほかに、決めた欄だけを持つか */
const hasOnly = (body: Json, fields: readonly string[]): boolean => Object.entries(body).every(([key, value]) => fields.includes(key) || value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0));

function jsonOf(body: Buffer): Json | null {
  if (body.length === 0) return {};
  try {
    const value: unknown = JSON.parse(body.toString("utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;
  } catch {
    return null;
  }
}

/** パスと問い合わせ。`..` を含むパスは URL の読み方で畳んだものにする */
function urlOf(path: string): URL | null {
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) return null;
  return URL.canParse(`https://github.invalid${path}`) ? new URL(`https://github.invalid${path}`) : null;
}

function apiPlan({ method, path, body }: GateRequest): Plan {
  const url = urlOf(path);
  if (url === null) return refuse("path");
  if (url.pathname === "/graphql") return method === "POST" ? graphqlPlan(body) : refuse("operation");
  if (method === "GET" || method === "HEAD") return url.pathname === "/" || READABLE.test(url.pathname) ? { action: "read", forward: { service: "api", method, path: () => `${url.pathname}${url.search}`, body: null } } : refuse("path");
  const found = new RegExp(`^/repos/${NAME}(/.*)$`).exec(url.pathname);
  const name = found?.[1] ?? "";
  const rest = found?.[2] ?? "";
  const rule = REST_RULES.find((r) => r.method === method && r.path.test(rest));
  if (rule === undefined || !isRepositoryName(name)) return refuse("operation");
  const json = jsonOf(body);
  if (json === null || !hasOnly(json, rule.fields)) return refuse("body");
  const number = Number(rule.path.exec(rest)?.[1] ?? 0);
  const sent = body.length === 0 ? null : Buffer.from(JSON.stringify(json));
  return { action: "write", kind: rule.kind, destination: { name }, forward: { service: "api", method, path: (repository) => `/repos/${repository}${rest}`, body: sent }, draft: rule.draft?.(json, number) ?? null, refs: [] };
}

// ---- GraphQL ----

type MutationRule = { readonly kind: WriteKind; readonly target: string; readonly fields: readonly string[]; readonly draft?: (input: Json) => Draft | null };
const rule = (kind: WriteKind, target: string, fields: readonly string[], draft?: MutationRule["draft"]): MutationRule => ({ kind, target, fields, ...(draft === undefined ? {} : { draft }) });
/** 通す GraphQL の mutation と、宛先を指す欄と、許す入力の欄。載っていないもの（自動のマージ・承認・参照の書き換え・設定・削除など）は拒む */
const MUTATIONS: ReadonlyMap<string, MutationRule> = new Map([
  ["createIssue", rule("issue", "repositoryId", ["title", "body", "labelIds", "assigneeIds", "milestoneId", "issueTypeId", "parentIssueId"], issueDraft)],
  ["updateIssue", rule("issue", "id", ["title", "body", "labelIds", "assigneeIds", "milestoneId", "issueTypeId", "state"])],
  ["closeIssue", rule("issue", "issueId", ["stateReason", "duplicateIssueId"])],
  ["reopenIssue", rule("issue", "issueId", [])],
  ["addComment", rule("comment", "subjectId", ["body"], (input) => draftOf({ action: "comment", number: null, body: input["body"] }))],
  ["updateIssueComment", rule("comment", "id", ["body"])],
  ["createPullRequest", rule("pull_request", "repositoryId", ["title", "body", "baseRefName", "headRefName", "draft", "maintainerCanModify"])],
  ["updatePullRequest", rule("pull_request", "pullRequestId", ["title", "body", "baseRefName", "state", "labelIds", "assigneeIds", "milestoneId", "maintainerCanModify"])],
  ["closePullRequest", rule("pull_request", "pullRequestId", [])],
  ["reopenPullRequest", rule("pull_request", "pullRequestId", [])],
  ["markPullRequestReadyForReview", rule("pull_request", "pullRequestId", [])],
  ["convertPullRequestToDraft", rule("pull_request", "pullRequestId", [])],
  ["requestReviews", rule("pull_request", "pullRequestId", ["userIds", "teamIds", "botIds", "union"])],
  ["requestReviewsByLogin", rule("pull_request", "pullRequestId", ["userLogins", "teamSlugs", "botLogins", "union"])],
  ["addLabelsToLabelable", rule("issue", "labelableId", ["labelIds"])],
  ["removeLabelsFromLabelable", rule("issue", "labelableId", ["labelIds"])],
  ["addAssigneesToAssignable", rule("issue", "assignableId", ["assigneeIds"])],
  ["removeAssigneesFromAssignable", rule("issue", "assignableId", ["assigneeIds"])],
  ["replaceActorsForAssignable", rule("issue", "assignableId", ["actorIds", "actorLogins"])],
  ["mergePullRequest", rule("merge", "pullRequestId", ["mergeMethod", "commitHeadline", "commitBody", "expectedHeadOid"])],
]);
/** 読む文書の語の数の上限 */
const GRAPHQL_TOKENS_MAX = 20_000;

function documentOf(query: unknown): DocumentNode | null {
  if (typeof query !== "string") return null;
  try {
    return parse(query, { maxTokens: GRAPHQL_TOKENS_MAX });
  } catch {
    return null;
  }
}

function graphqlPlan(body: Buffer): Plan {
  const json = jsonOf(body);
  const document = documentOf(json?.["query"]);
  if (json === null || document === null || document.definitions.some((d) => d.kind !== Kind.OPERATION_DEFINITION && d.kind !== Kind.FRAGMENT_DEFINITION)) return refuse("body");
  const given = json["variables"] ?? {};
  if (typeof given !== "object" || Array.isArray(given)) return refuse("body");
  const variables = given as Json;
  const operations = document.definitions.filter((d): d is OperationDefinitionNode => d.kind === Kind.OPERATION_DEFINITION);
  // 読んだ文書から組み直す。ほかの欄（保存した問い合わせを指す extensions など）は送らない
  const forward: Forward = { service: "api", method: "POST", path: () => "/graphql", body: Buffer.from(JSON.stringify({ query: print(document), variables, ...(typeof json["operationName"] === "string" && json["operationName"] !== "" ? { operationName: json["operationName"] } : {}) })) };
  if (operations.length > 0 && operations.every((o) => o.operation === "query")) return { action: "read", forward };
  const [operation] = operations;
  if (operations.length !== 1 || operation?.operation !== "mutation") return refuse("operation");
  return mutationPlan(operation, variables, forward);
}

/** mutation 1 つだけの文書。変数の既定の値と、項目に付く指示は、入力の読み方が変わるので受けない */
function mutationPlan(operation: OperationDefinitionNode, variables: Json, forward: Forward): Plan {
  const [field] = operation.selectionSet.selections;
  if (operation.selectionSet.selections.length !== 1 || field?.kind !== Kind.FIELD || (field.directives ?? []).length > 0 || (operation.directives ?? []).length > 0) return refuse("operation");
  if ((operation.variableDefinitions ?? []).some((v) => v.defaultValue !== undefined)) return refuse("body");
  const found = MUTATIONS.get(field.name.value);
  if (found === undefined) return refuse("operation");
  const [argument] = field.arguments ?? [];
  if (field.arguments?.length !== 1 || argument?.name.value !== "input") return refuse("body");
  const input: unknown = valueFromASTUntyped(argument.value, variables);
  if (typeof input !== "object" || input === null || Array.isArray(input)) return refuse("body");
  const values = { ...(input as Json) };
  const node = values[found.target];
  if (typeof node !== "string" || node === "" || !hasOnly(values, [found.target, "clientMutationId", ...found.fields])) return refuse("body");
  return { action: "write", kind: found.kind, destination: { node }, forward, draft: found.draft?.(values) ?? null, refs: [] };
}

// ---- git ----

const GIT_PATH = new RegExp(`^/${NAME}/(info/refs|git-upload-pack|git-receive-pack)$`);

function gitPlan({ method, path, body }: GateRequest): Plan {
  const url = urlOf(path);
  const found = url === null ? null : GIT_PATH.exec(url.pathname);
  const name = (found?.[1] ?? "").replace(/\.git$/, "");
  const step = found?.[2];
  if (url === null || step === undefined || !isRepositoryName(name)) return refuse("path");
  const service = url.searchParams.get("service");
  const pathOf = (query: string) => (repository: string): string => `/${repository}.git/${step}${query}`;
  const read = (query: string, sent: Buffer | null): Plan => ({ action: "read", forward: { service: "git", method, path: () => pathOf(query)(name), body: sent } });
  const push = (query: string, sent: Buffer | null, refs: readonly RefUpdate[]): Plan => ({ action: "write", kind: "push", destination: { name }, forward: { service: "git", method, path: pathOf(query), body: sent }, draft: null, refs });
  if (step === "info/refs" && method === "GET") {
    if (service === "git-upload-pack") return read("?service=git-upload-pack", null);
    return service === "git-receive-pack" ? push("?service=git-receive-pack", null, []) : refuse("operation");
  }
  if (method !== "POST" || step === "info/refs") return refuse("operation");
  if (step === "git-upload-pack") return read("", body);
  const refs = refUpdatesOf(body);
  return refs === null ? refuse("body") : push("", body, refs);
}

const COMMAND = /^([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) ([^\0\n ]+)(?:\0([^\n]*))?\n?$/;

/** git-receive-pack の要求の頭の、参照の書き換えの並び。形が違うか、署名つきの push なら null。空の問い合わせ（0000 だけ）は空の並び */
function refUpdatesOf(body: Buffer): RefUpdate[] | null {
  const refs: RefUpdate[] = [];
  for (let at = 0; ; ) {
    const head = body.toString("latin1", at, at + 4);
    if (!/^[0-9a-f]{4}$/.test(head)) return null;
    const length = Number.parseInt(head, 16);
    if (length === 0) return refs;
    if (length <= 4 || at + length > body.length) return null;
    const line = body.toString("utf8", at + 4, at + length);
    at += length;
    if (/^shallow [0-9a-f]{40,64}\n?$/.test(line)) continue;
    const command = COMMAND.exec(line);
    const [, , next = "", ref = "", capabilities = ""] = command ?? [];
    if (command === null || capabilities.split(" ").some((c) => c === "push-options" || c.startsWith("push-cert"))) return null;
    refs.push({ ref, deletes: /^0+$/.test(next) });
  }
}

// ---- 判定 ----

/** 確かめた宛先のリポジトリ */
export type Repository = { readonly id: number; readonly name: string; readonly visibility: GithubVisibility; readonly defaultBranch: string };
export type Verdict = "allow" | "ask" | "publish" | { readonly refused: RefusalReason };

/**
 * 書く要求を通すか。既定のブランチへの push はどこでも拒み、マージは ndf-home だけに通す（I45）。ndf-home は private のときだけ規則なしに書ける（I38）。
 * ほかの private は許可があるときだけ、公開と internal は本人が読んで確定する文だけ（I39）
 */
export function judge(plan: WritePlan, repository: Repository, { isHome, granted }: { readonly isHome: boolean; readonly granted: boolean }): Verdict {
  for (const { ref, deletes } of plan.refs) {
    if (!ref.startsWith("refs/heads/")) return { refused: "branch" };
    if (deletes) return { refused: "delete" };
    if (ref === `refs/heads/${repository.defaultBranch}`) return { refused: "default_branch" };
  }
  if (isHome) return repository.visibility === "private" ? "allow" : { refused: "not_private" };
  if (plan.kind === "merge") return { refused: "merge" };
  if (repository.visibility !== "private") return plan.draft === null ? { refused: plan.kind === "issue" || plan.kind === "comment" ? "publication_body" : "public_repository" } : "publish";
  return granted ? "allow" : "ask";
}
