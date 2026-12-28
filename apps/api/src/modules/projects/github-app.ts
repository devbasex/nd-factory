import { sign } from "node:crypto";
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- GitHub App の秘密は Secrets Manager の SDK で直に読む（横断の部品に Secrets Manager の呼び出しは無い）
import { GetSecretValueCommand, type SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { API_ENV_NAMES } from "@nd-factory/contracts/api-env";
import { githubRepo } from "@nd-factory/contracts/values";
import type { Clock } from "@nd-factory/core/clock";
import { callHttp, type HttpPolicyName, type OutboundDeps, type OutboundResult } from "@nd-factory/core/outbound";

// リポジトリの GitHub App への呼び出し。結ぶ人の確かめは利用者の token、導入の今の状態は App の token で読む。
// GitHub に届かない・形の違う応答は投げる（要求全体の 503）。ログは callHttp の要約だけで、URL・本文・token を出さない

const API_URL = "https://api.github.com";
// GitHub は User-Agent の無い要求を拒む
const USER_AGENT = "nd-factory-github-app";
const PER_PAGE = 100;
// 秘密を控える時間。器の値を入れ替えたら、この時間の後に新しい値を使う
const SECRET_CACHE_MS = 300_000;
// App の JWT の寿命（GitHub の上限は 10 分）と、時計のずれを見込んで前にずらす分
const JWT_TTL_S = 540;
const JWT_SKEW_S = 60;

type GithubRepository = { readonly repository_id: number; readonly name: string };
// private は、GitHub で private と確かめられたか。公開・組織の内部への公開・分からないものは偽
type InstalledRepository = GithubRepository & { readonly private: boolean };
// selection は、GitHub で App に許したリポジトリの範囲。分からなければ all とみなす（選ぶ欄を出す方に倒す）
type UserInstallation = { readonly installation_id: number; readonly account: string; readonly selection: "all" | "selected"; readonly repositories: readonly GithubRepository[] };
export type Installation = { readonly account: string; readonly state: "active" | "suspended"; readonly repositories: readonly InstalledRepository[] };

export type GithubIssue = { readonly number: number; readonly title: string; readonly url: string; readonly author: string | null; readonly milestone: string | null; readonly updated_at: string };
// 先頭のコミットの検査をまとめた値。検査が 1 つも無ければ none
type GithubPullRequest = { readonly head_sha: string; readonly changed_files: number; readonly changed_lines: number; readonly ci: "success" | "failure" | "pending" | "none" };
// App がリポジトリの課題か Pull Request を読めない（権限が無い・導入の範囲に無い・導入が無いか止められた）
type Unreadable = "unreadable";

// リポジトリの中身を読めない。rate は GitHub の呼び出しの上限に当たった、access は App から読めない（権限・導入の範囲・止められた導入）
export class GithubContentsError extends Error {
  override name = "GithubContentsError";
  readonly cause: "rate" | "access";
  // GitHub が断った応答の状態コード。応答の状態でなく中身から決めたときは無い
  readonly status: number | undefined;
  constructor(cause: "rate" | "access", status?: number) {
    super(`GitHub のリポジトリの中身を読めない（${cause}）`);
    this.cause = cause;
    this.status = status;
  }
}

// リポジトリ 1 つと、読む中身に要る権限だけに絞った token の読み手。読めなければ GithubContentsError を投げる
export type GithubContents = {
  // GraphQL の repository の下の値。selection は repository { … } の中身で、$owner と $name のほかの変数を params で宣言する
  query(selection: string, params?: string, variables?: Readonly<Record<string, unknown>>): Promise<Readonly<Record<string, unknown>>>;
  // REST の /repos/<リポジトリ> の下の値
  get(path: string): Promise<Readonly<Record<string, unknown>>>;
};

// 中身だけを読むか、Pull Request の変えたファイルも読むか
export type ContentsScope = "contents" | "contents_and_pulls";
const CONTENTS_PERMISSIONS: Readonly<Record<ContentsScope, object>> = { contents: { contents: "read" }, contents_and_pulls: { contents: "read", pull_requests: "read" } };

// 承認のチェック（docs/nd-factory/detail/decisions.md の「承認のないマージを GitHub で止める」）の名前。利用者は、この名前をブランチの必須のチェックにする
export const MERGE_CHECK_CONTEXT = "nd-factory/approval";
// コミットに付けるチェックの状態と、GitHub に出す 1 行の説明（GitHub の上限は 140 字）
export type CommitStatus = { readonly state: "success" | "pending"; readonly description: string };

// GitHub がチェックを断った呼び出し（token はリポジトリ 1 つに絞った導入の token の発行、status はチェックの書き込み）と、その状態コード
export type CommitStatusRefusal = { readonly call: "token" | "status"; readonly status: number };
// リポジトリを含む、この App の導入。can_write_statuses は、その導入に Commit statuses の書き込みが承認されているか
export type RepositoryInstallation = { readonly installation_id: number; readonly can_write_statuses: boolean };

export type GithubApp = {
  readonly clientId: string;
  readonly slug: string;
  // 認可コードを利用者の token に替える。GitHub が拒めば null
  exchangeCode(code: string): Promise<string | null>;
  // 利用者から見える、止められていない導入と、その中で利用者が読めるリポジトリ。only があればその導入だけ。
  // リポジトリの合計が max を超えれば "too_many"
  installationsOfUser(userToken: string, only: number | undefined, max: number): Promise<readonly UserInstallation[] | "too_many">;
  // 導入の今の状態。消えていれば null
  installation(installationId: number): Promise<Installation | null>;
  // 開いている課題の 1 ページ（更新の新しい順に 100 件まで）。Pull Request は入らない。after は前のページの next。
  // assignee は担当者の GitHub の名前で、null なら担当者のいない課題、省けば絞らない
  openIssues(installationId: number, repository: string, after: string | null, assignee?: string | null): Promise<{ readonly issues: readonly GithubIssue[]; readonly next: string | null } | Unreadable>;
  // 開いている課題の 1 件。無い番号・閉じた課題・Pull Request の番号なら null
  openIssue(installationId: number, repository: string, number: number): Promise<GithubIssue | null | Unreadable>;
  // Pull Request の変更の量と検査の結果。無い番号なら null
  pullRequest(installationId: number, repository: string, number: number): Promise<GithubPullRequest | null | Unreadable>;
  // Pull Request のタイトル。1 回の問い合わせで読み、無い番号は入らない
  pullTitles(installationId: number, repository: string, numbers: readonly number[]): Promise<ReadonlyMap<number, string> | Unreadable>;
  // コミットに承認のチェック（MERGE_CHECK_CONTEXT）を付ける。token は、そのリポジトリの Commit statuses の書き込みだけに絞る。
  // App に権限が無い・導入の範囲に無いリポジトリなどで GitHub が断れば、断られた呼び出しと状態コード
  commitStatus(installationId: number, repository: string, sha: string, status: CommitStatus): Promise<"set" | CommitStatusRefusal>;
  // リポジトリを含む導入。App がどの導入でもこのリポジトリを含まなければ null
  installationOfRepository(repository: string): Promise<RepositoryInstallation | null>;
  // リポジトリの中身の読み手。呼ぶたびに、App が今そのリポジトリを読めるかを token の発行で確かめる（発行した token は控える）
  contents(installationId: number, repository: string, scope: ContentsScope): Promise<GithubContents>;
  // 公開のリポジトリの読み手。公開と確かめられなければ、無いリポジトリと同じ GithubContentsError（access）を投げる。
  // App の導入に無いリポジトリの token は発行できないので、carrier（呼び出した人が読めるリポジトリ）の、中身を読む権限を持たない token で読む。
  // その token で見えるのは、公開のものと carrier があることだけである。carrier が無いか使えなければ、token を付けずに読む（呼び出しの上限が低い）
  publicContents(repository: string, carrier: { readonly installationId: number; readonly name: string } | null): Promise<Pick<GithubContents, "get">>;
};

export type GithubAppConfig = { readonly appId: string; readonly clientId: string; readonly slug: string; readonly clientSecretId: string; readonly privateKeyId: string };

// 5 つの値がそろわなければ null（GitHub App を設定していない設置）
export function githubAppConfigOf(env: Readonly<Record<string, string | undefined>>): GithubAppConfig | null {
  const appId = env[API_ENV_NAMES.githubAppId];
  const clientId = env[API_ENV_NAMES.githubAppClientId];
  const slug = env[API_ENV_NAMES.githubAppSlug];
  const clientSecretId = env[API_ENV_NAMES.githubAppClientSecretId];
  const privateKeyId = env[API_ENV_NAMES.githubAppPrivateKeyId];
  return appId && clientId && slug && clientSecretId && privateKeyId ? { appId, clientId, slug, clientSecretId, privateKeyId } : null;
}

// 秘密の器の今の値の読み手
export function secretReader(client: SecretsManagerClient, clock: Clock): (secretId: string) => Promise<string> {
  const cache = new Map<string, { readonly value: string; readonly until: number }>();
  return async (secretId) => {
    const hit = cache.get(secretId);
    if (hit !== undefined && clock.epochMs() < hit.until) return hit.value;
    const { SecretString } = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
    // ファイルから入れた値の、終わりの改行を落とす
    const value = SecretString?.trim() ?? "";
    if (value === "") throw new Error("秘密の器に値が無い");
    cache.set(secretId, { value, until: clock.epochMs() + SECRET_CACHE_MS });
    return value;
  };
}

const fieldsOf = (value: unknown): Readonly<Record<string, unknown>> => (value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {});
const isGithubId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const base64url = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");

function appJwt(appId: string, privateKey: string, nowMs: number): string {
  const now = Math.floor(nowMs / 1000);
  const input = `${base64url({ alg: "RS256", typ: "JWT" })}.${base64url({ iat: now - JWT_SKEW_S, exp: now + JWT_TTL_S, iss: appId })}`;
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url")}`;
}

function okBody({ status, body }: OutboundResult): Readonly<Record<string, unknown>> {
  if (status < 200 || status >= 300) throw new Error(`GitHub の応答を読めない（状態 ${status}）`);
  return fieldsOf(body);
}

function repositoriesOf(entries: readonly unknown[]): GithubRepository[] {
  return entries.map((entry) => {
    const { id, full_name: name } = fieldsOf(entry);
    if (!isGithubId(id) || !githubRepo.safeParse(name).success) throw new Error("GitHub のリポジトリの形が違う");
    return { repository_id: id, name: name as string };
  });
}

// 課題の本文は要らないので、要る項目だけを GraphQL で読む（REST の一覧は本文と Pull Request を含む）
const ISSUE_FIELDS = "number title url updatedAt state author { login } milestone { title }";
// GitHub は、担当者の絞りに null を渡すと担当者のいない課題だけを返すので、絞らないときは項目ごと渡さない
const ISSUES_QUERY = `query($owner: String!, $name: String!, $after: String, $filter: IssueFilters) { repository(owner: $owner, name: $name) { issues(first: ${PER_PAGE}, after: $after, states: OPEN, filterBy: $filter, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { ${ISSUE_FIELDS} } pageInfo { hasNextPage endCursor } } } }`;
const ISSUE_QUERY = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { issue(number: $number) { ${ISSUE_FIELDS} } } }`;
const PULL_REQUEST_QUERY =
  "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { headRefOid changedFiles additions deletions commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } } } }";
const CI_STATES: Readonly<Record<string, GithubPullRequest["ci"]>> = { SUCCESS: "success", FAILURE: "failure", ERROR: "failure", PENDING: "pending", EXPECTED: "pending" };
// 導入の token を控える時間（GitHub の寿命は 1 時間）。App の権限を変えたら、この時間の後に効く
const INSTALLATION_TOKEN_CACHE_MS = 300_000;

const textOrNull = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

function issueOf(value: unknown): GithubIssue {
  const { number, title, url, updatedAt, author, milestone } = fieldsOf(value);
  if (!isGithubId(number) || typeof title !== "string" || typeof url !== "string" || typeof updatedAt !== "string") throw new Error("GitHub の課題の形が違う");
  return { number, title, url, author: textOrNull(fieldsOf(author)["login"]), milestone: textOrNull(fieldsOf(milestone)["title"]), updated_at: updatedAt };
}

function pullRequestOf(value: unknown): GithubPullRequest {
  const { headRefOid: head, changedFiles, additions, deletions, commits } = fieldsOf(value);
  if (typeof head !== "string" || typeof changedFiles !== "number" || typeof additions !== "number" || typeof deletions !== "number") throw new Error("GitHub の Pull Request の形が違う");
  const nodes = fieldsOf(commits)["nodes"];
  const rollup = fieldsOf(fieldsOf(Array.isArray(nodes) ? nodes[0] : null)["commit"])["statusCheckRollup"];
  return { head_sha: head, changed_files: changedFiles, changed_lines: additions + deletions, ci: CI_STATES[String(fieldsOf(rollup)["state"])] ?? "none" };
}

type SecretOf = (secretId: string) => Promise<string>;

// GitHub の REST と GraphQL へ送る口。jwt は App としての呼び出しに付ける JWT で、呼ぶたびに作る
function githubClient(config: GithubAppConfig, secretOf: SecretOf, deps: OutboundDeps) {
  const call = (method: "get" | "post", path: string, token: string | null, body?: unknown, policy: HttpPolicyName = "http-notify"): Promise<OutboundResult> =>
    callHttp(
      {
        method,
        url: `${API_URL}${path}`,
        ...(body === undefined ? {} : { body }),
        headers: { ...(token === null ? {} : { authorization: `Bearer ${token}` }), accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": USER_AGENT },
        // post は導入の token の発行と GraphQL の読み出しだけで、繰り返しても困らない
        idempotent: true,
        peer: "github",
      },
      policy,
      deps,
    );

  return { call, jwt: async () => appJwt(config.appId, await secretOf(config.privateKeyId), deps.clock.epochMs()) };
}

type GithubClient = ReturnType<typeof githubClient>;

// 一覧を最後のページまで読む。1 ページ目の total_count で残りのページを決め、並べて読む
async function listAll({ call }: GithubClient, path: string, key: "installations" | "repositories", token: string, max = Infinity): Promise<readonly unknown[] | "too_many"> {
  const page = async (n: number) => {
    const body = okBody(await call("get", `${path}?per_page=${PER_PAGE}&page=${n}`, token));
    if (!Array.isArray(body[key]) || typeof body["total_count"] !== "number") throw new Error("GitHub の一覧の形が違う");
    return { total: body["total_count"], entries: body[key] as unknown[] };
  };
  const first = await page(1);
  if (first.total > max) return "too_many";
  const rest = Array.from({ length: Math.max(Math.ceil(first.total / PER_PAGE) - 1, 0) }, (_, k) => page(k + 2));
  return [first, ...(await Promise.all(rest))].flatMap((p) => p.entries);
}

// 課題と Pull Request の読み手。導入の token を控える
function issueReads({ call, jwt }: GithubClient, clock: Clock): Pick<GithubApp, "openIssues" | "openIssue" | "pullRequest" | "pullTitles"> {
  const tokens = new Map<number, { readonly token: string; readonly until: number }>();

  // 導入の token。導入が無いか止められていれば null
  async function installationToken(installationId: number): Promise<string | null> {
    const hit = tokens.get(installationId);
    if (hit !== undefined && clock.epochMs() < hit.until) return hit.token;
    const appToken = await jwt();
    const result = await call("post", `/app/installations/${installationId}/access_tokens`, appToken);
    if (result.status === 404 || result.status === 403) return null;
    const { token } = okBody(result);
    if (typeof token !== "string") throw new Error("GitHub の導入の token の形が違う");
    tokens.set(installationId, { token, until: clock.epochMs() + INSTALLATION_TOKEN_CACHE_MS });
    return token;
  }

  // リポジトリの項目 1 つを読む。権限の不足と、App から見えないリポジトリは "unreadable"。項目だけが無ければ null
  async function repositoryField(installationId: number, repository: string, query: string, variables: Readonly<Record<string, unknown>>, field: "issues" | "issue" | "pullRequest"): Promise<unknown> {
    const found = await repositoryFields(installationId, repository, query, variables);
    if (found === "unreadable") return found;
    return found.missing ? null : (found.repository[field] ?? null);
  }

  // リポジトリの下の項目を読む。権限の不足と、App から見えないリポジトリは "unreadable"。項目が無いだけ（NOT_FOUND）なら、その項目は null で missing が真
  async function repositoryFields(installationId: number, repository: string, query: string, variables: Readonly<Record<string, unknown>>): Promise<{ readonly repository: Readonly<Record<string, unknown>>; readonly missing: boolean } | Unreadable> {
    const token = await installationToken(installationId);
    if (token === null) return "unreadable";
    const [owner, name] = repository.split("/");
    const result = await call("post", "/graphql", token, { query, variables: { ...variables, owner, name } });
    if (result.status === 401 || result.status === 403) {
      tokens.delete(installationId);
      return "unreadable";
    }
    const { data, errors } = okBody(result);
    const found = fieldsOf(fieldsOf(data)["repository"]);
    if (!Array.isArray(errors) || errors.length === 0) return { repository: found, missing: false };
    const kinds = errors.map(fieldsOf);
    if (kinds.some((e) => e["type"] === "FORBIDDEN" || (e["type"] === "NOT_FOUND" && Array.isArray(e["path"]) && e["path"].length === 1))) return "unreadable";
    if (kinds.every((e) => e["type"] === "NOT_FOUND")) return { repository: found, missing: true };
    throw new Error("GitHub の課題か Pull Request を読めない");
  }

  return {
    async openIssues(installationId, repository, after, assignee) {
      const found = await repositoryField(installationId, repository, ISSUES_QUERY, { after, ...(assignee === undefined ? {} : { filter: { assignee } }) }, "issues");
      if (found === "unreadable") return found;
      const { nodes, pageInfo } = fieldsOf(found);
      const { hasNextPage, endCursor } = fieldsOf(pageInfo);
      if (!Array.isArray(nodes)) throw new Error("GitHub の課題の一覧の形が違う");
      return { issues: nodes.map(issueOf), next: hasNextPage === true && typeof endCursor === "string" ? endCursor : null };
    },

    async openIssue(installationId, repository, number) {
      const found = await repositoryField(installationId, repository, ISSUE_QUERY, { number }, "issue");
      if (found === "unreadable" || found === null) return found;
      return fieldsOf(found)["state"] === "OPEN" ? issueOf(found) : null;
    },

    async pullRequest(installationId, repository, number) {
      const found = await repositoryField(installationId, repository, PULL_REQUEST_QUERY, { number }, "pullRequest");
      return found === "unreadable" || found === null ? found : pullRequestOf(found);
    },

    async pullTitles(installationId, repository, numbers) {
      const wanted = [...new Set(numbers)].filter(isGithubId);
      if (wanted.length === 0) return new Map();
      // 番号ごとに別名を付けて、1 回の問い合わせで読む
      const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${wanted.map((n) => `p${n}: pullRequest(number: ${n}) { title }`).join(" ")} } }`;
      const found = await repositoryFields(installationId, repository, query, {});
      if (found === "unreadable") return found;
      return new Map(wanted.flatMap((n) => {
        const title = fieldsOf(found.repository[`p${n}`])["title"];
        return typeof title === "string" ? [[n, title] as const] : [];
      }));
    },
  };
}

// 読めた本文。上限に当たった 403・429 は、権限の不足と応答のヘッダーで見分ける
function contentsBody(result: OutboundResult, refused: () => void): Readonly<Record<string, unknown>> {
  const { status, headers } = result;
  if (status === 429 || (status === 403 && (headers["x-ratelimit-remaining"] === "0" || headers["retry-after"] !== undefined))) throw new GithubContentsError("rate");
  if (status === 401 || status === 403 || status === 404 || status === 422) {
    refused();
    throw new GithubContentsError("access", status);
  }
  return okBody(result);
}

// リポジトリ 1 つに絞った token での、中身の読み出しとチェックの書き込み。token は、リポジトリと権限の範囲ごとに控える
function repositoryAccess({ call, jwt }: GithubClient, clock: Clock): Pick<GithubApp, "contents" | "publicContents" | "commitStatus"> {
  const contentsTokens = new Map<string, { readonly token: string; readonly until: number }>();

  async function contentsToken(key: string, installationId: number, repository: string, permissions: object): Promise<string> {
    const hit = contentsTokens.get(key);
    if (hit !== undefined && clock.epochMs() < hit.until) return hit.token;
    const appToken = await jwt();
    const narrowed = { repositories: [repository.split("/")[1]], permissions };
    // 導入の範囲に無いリポジトリと、App に無い権限を、GitHub は 422 で拒む
    const { token } = contentsBody(await call("post", `/app/installations/${installationId}/access_tokens`, appToken, narrowed, "http-github-read"), () => contentsTokens.delete(key));
    if (typeof token !== "string") throw new Error("GitHub の導入の token の形が違う");
    contentsTokens.set(key, { token, until: clock.epochMs() + INSTALLATION_TOKEN_CACHE_MS });
    return token;
  }

  return {
    async contents(installationId, repository, scope) {
      const key = `${installationId}/${repository}/${scope}`;
      const token = await contentsToken(key, installationId, repository, CONTENTS_PERMISSIONS[scope]);
      const forget = () => void contentsTokens.delete(key);
      const [owner, name] = repository.split("/");
      return {
        async query(selection, params = "", variables = {}) {
          const query = `query($owner: String!, $name: String!${params}) { repository(owner: $owner, name: $name) { ${selection} } }`;
          const { data, errors } = contentsBody(await call("post", "/graphql", token, { query, variables: { ...variables, owner, name } }, "http-github-read"), forget);
          const kinds = Array.isArray(errors) ? errors.map(fieldsOf) : [];
          if (kinds.some((e) => e["type"] === "RATE_LIMITED")) throw new GithubContentsError("rate");
          const found = fieldsOf(data)["repository"];
          if (found === null || kinds.some((e) => e["type"] === "FORBIDDEN")) {
            forget();
            throw new GithubContentsError("access");
          }
          // 版に無いパスは NOT_FOUND の誤りが付き、値は null になる
          if (found === undefined || kinds.some((e) => e["type"] !== "NOT_FOUND")) throw new Error("GitHub のリポジトリの中身を読めない");
          return fieldsOf(found);
        },
        get: async (path) => contentsBody(await call("get", `/repos/${repository}${path}`, token, undefined, "http-github-read"), forget),
      };
    },

    async publicContents(repository, carrier) {
      const key = carrier === null ? "" : `${carrier.installationId}/${carrier.name}/public`;
      const token = carrier === null ? null : await contentsToken(key, carrier.installationId, carrier.name, { metadata: "read" }).catch((error: unknown) => {
        if (error instanceof GithubContentsError && error.cause === "access") return null;
        throw error;
      });
      const get = async (path: string) => {
        const result = await call("get", `/repos/${repository}${path}`, token, undefined, "http-github-read");
        // 名前の変わったリポジトリは転送で返る。転送には従わず、無いものとして扱う
        if (result.status >= 300 && result.status < 400) throw new GithubContentsError("access");
        return contentsBody(result, () => void contentsTokens.delete(key));
      };
      const found = await get("");
      if (found["private"] !== false || found["visibility"] !== "public") throw new GithubContentsError("access");
      return { get };
    },

    async commitStatus(installationId, repository, sha, { state, description }) {
      const key = `${installationId}/${repository}/statuses`;
      const forget = () => void contentsTokens.delete(key);
      let calling: CommitStatusRefusal["call"] = "token";
      try {
        const token = await contentsToken(key, installationId, repository, { statuses: "write" });
        calling = "status";
        // 同じ先頭に同じ名前で付け直すと、GitHub は最後の状態を使うので、繰り返しても困らない
        contentsBody(await call("post", `/repos/${repository}/statuses/${sha}`, token, { state, context: MERGE_CHECK_CONTEXT, description }), forget);
        return "set";
      } catch (error) {
        if (error instanceof GithubContentsError && error.cause === "access" && error.status !== undefined) return { call: calling, status: error.status };
        throw error;
      }
    },
  };
}

// 利用者のサインインと、App の導入の読み手
function installationReads(client: GithubClient, config: GithubAppConfig, secretOf: SecretOf, deps: OutboundDeps): Pick<GithubApp, "installationOfRepository" | "exchangeCode" | "installationsOfUser" | "installation"> {
  const { call, jwt } = client;
  return {
    async installationOfRepository(repository) {
      const appToken = await jwt();
      const found = await call("get", `/repos/${repository}/installation`, appToken, undefined, "http-github-read");
      if (found.status === 404) return null;
      const { id, permissions } = okBody(found);
      if (!isGithubId(id)) throw new Error("GitHub の導入の形が違う");
      return { installation_id: id, can_write_statuses: fieldsOf(permissions)["statuses"] === "write" };
    },

    async exchangeCode(code) {
      const form = new URLSearchParams({ client_id: config.clientId, client_secret: await secretOf(config.clientSecretId), code });
      const result = await callHttp(
        {
          method: "post",
          url: "https://github.com/login/oauth/access_token",
          headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", "user-agent": USER_AGENT },
          body: form.toString(),
          // 認可コードは 1 回だけ使える
          idempotent: false,
          peer: "github",
        },
        "http-notify",
        deps,
      );
      const { access_token: token, error } = okBody(result);
      // GitHub は拒否を 200 と本文の error で返す。client secret の誤りは設置の誤りなので、利用者のやり直しにしない
      if (error === "incorrect_client_credentials") throw new Error("GitHub App の client secret が合わない");
      if (error !== undefined) return null;
      if (typeof token !== "string" || token === "") throw new Error("GitHub の token の応答の形が違う");
      return token;
    },

    async installationsOfUser(userToken, only, max) {
      const visible = (await listAll(client, "/user/installations", "installations", userToken)) as readonly unknown[];
      const found: UserInstallation[] = [];
      let left = max;
      for (const entry of visible) {
        const { id, account, suspended_at: suspendedAt, repository_selection: selection } = fieldsOf(entry);
        const { login } = fieldsOf(account);
        if (!isGithubId(id) || typeof login !== "string") throw new Error("GitHub の導入の形が違う");
        if (suspendedAt != null || (only !== undefined && id !== only)) continue;
        const repositories = await listAll(client, `/user/installations/${id}/repositories`, "repositories", userToken, left);
        if (repositories === "too_many") return "too_many";
        left -= repositories.length;
        if (repositories.length > 0) found.push({ installation_id: id, account: login, selection: selection === "selected" ? "selected" : "all", repositories: repositoriesOf(repositories) });
      }
      return found;
    },

    async installation(installationId) {
      const appToken = await jwt();
      const found = await call("get", `/app/installations/${installationId}`, appToken);
      if (found.status === 404) return null;
      const { account, suspended_at: suspendedAt } = okBody(found);
      const { login } = fieldsOf(account);
      if (typeof login !== "string") throw new Error("GitHub の導入の形が違う");
      if (suspendedAt != null) return { account: login, state: "suspended", repositories: [] };
      const { token } = okBody(await call("post", `/app/installations/${installationId}/access_tokens`, appToken));
      if (typeof token !== "string") throw new Error("GitHub の導入の token の形が違う");
      const entries = (await listAll(client, "/installation/repositories", "repositories", token)) as readonly unknown[];
      return { account: login, state: "active", repositories: repositoriesOf(entries).map((r, k) => ({ ...r, private: fieldsOf(entries[k])["visibility"] === "private" })) };
    },
  };
}

export function createGithubApp(config: GithubAppConfig, secretOf: SecretOf, deps: OutboundDeps): GithubApp {
  const client = githubClient(config, secretOf, deps);
  return {
    clientId: config.clientId,
    slug: config.slug,
    ...installationReads(client, config, secretOf, deps),
    ...issueReads(client, deps.clock),
    ...repositoryAccess(client, deps.clock),
  };
}
