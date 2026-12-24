import { GITHUB_ASK_BATCH_MAX, GITHUB_WRITE_BATCH_MAX, type GithubAsk, type GithubCheck, type GithubRequestsRequest, type GithubRequestsResponse, type GithubSend, type GithubSendResult, githubWrite, type GithubWrite } from "@nd-factory/contracts/machine-endpoint";
import { githubVisibility, issueUrl } from "@nd-factory/contracts/rows/local";
import { githubLogin, githubRepo } from "@nd-factory/contracts/values";
import { createClock } from "@nd-factory/core/clock";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { z } from "zod";
import { type Destination, type Draft, type Forward, type GateRequest, judge, planOf, type RefusalReason, type Repository, type WritePlan } from "./github-rules.ts";

// GitHub の仲立ち（docs/nd-factory/detail/work-repository.md の「GitHub の仲立ち」）。コンテナの git と gh の要求を 1 つずつ規則で読み分け、書く要求は宛先を GitHub で確かめてから、
// PC の GitHub のログインで送る。token はこのファイルの変数と GitHub への要求にだけ載せ、応答・ログ・記録に出さない（I44）

/** ミッションのセッション 1 つ。home は ndf-home のリポジトリの名前で、コンテナが変えられないラベルから読む */
export type GateSession = { readonly sessionId: string; readonly home: string };
export type GateAnswer = { readonly status: number; readonly headers: Readonly<Record<string, string>>; readonly body: ReadableStream<Uint8Array> | string | null };
/** コンテナからの要求。headers の名前は小文字 */
export type GateCall = GateRequest & { readonly headers: Readonly<Record<string, string | undefined>> };

export type GithubGateDeps = {
  readonly fetch?: typeof globalThis.fetch;
  /** PC の GitHub のログイン。無いか読めなければ null */
  readonly readToken: () => Promise<string | null>;
  readonly now: () => number;
  /** まだ送っていない記録の置き場。止まっても失わないように、応答を返す前に書く */
  readonly store: { load(): Promise<unknown>; save(writes: readonly GithubWrite[]): Promise<void> };
  /** 送るものができた */
  readonly onDue: () => void;
  readonly log: (kind: string, fields?: Record<string, unknown>) => void;
};

/** まだ送っていない、扱った書き込みの記録（状態ディレクトリの中）。宛先の ID・種類・結果だけを持つ */
export const GITHUB_WRITES_FILE = "github-writes.json";
/** GitHub のログインを持っておく長さ（ミリ秒）。過ぎたら読み直す */
const TOKEN_TTL_MS = 10 * 60_000;
/** 送り終えていない記録の上限。超えたら、記録に残せない書き込みを止める */
export const GATE_WRITES_MAX = 400;
/** 送り終えていない依頼の上限 */
const ASKS_MAX = 32;
const REPOSITORY_TIMEOUT_MS = 30_000;
/** 大きなリポジトリの取得と push を待つ上限 */
const FORWARD_TIMEOUT_MS = 30 * 60_000;

/** GitHub へ渡すヘッダー。ほかは落とす（Authorization はこちらで付け、方法の上書きなどを通さない） */
const REQUEST_HEADERS = ["accept", "content-type", "user-agent", "git-protocol", "x-github-api-version", "graphql-features", "if-none-match", "if-modified-since"];
/** コンテナへ返すヘッダー。範囲・Cookie など、ログインの手掛かりは返さない */
const RESPONSE_HEADERS = ["content-type", "etag", "last-modified", "link", "cache-control", "retry-after", "x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset", "x-ratelimit-resource", "x-ratelimit-used"];

const REFUSALS: Readonly<Record<RefusalReason, string>> = {
  host: "仲立ちは github.com のほかへ送りません。",
  path: "仲立ちが通さない読み先です。読めるのは、リポジトリ・検索・利用者と Organization の公開の情報です。",
  operation: "仲立ちが通さない操作です。書けるのは、ブランチの push・Pull Request・Issue・コメントです。",
  body: "仲立ちが読めない形の要求です。ふつうの git push と gh の操作に分けて実行してください。",
  publication_body: "公開か internal のリポジトリへ出せるのは、新しい Issue の題と本文か、コメントの本文だけです。題と本文を空にせず、本文は 2 万字までにしてください。",
  public_repository: "公開か internal のリポジトリへは、ブランチと Pull Request を出せません。直したいことは Issue にしてください。文は持ち主が読んでから出します。",
  default_branch: "既定のブランチへは push できません。別のブランチへ push し、Pull Request を作ってください。",
  branch: "ブランチのほか（タグなど）へは push できません。",
  delete: "ブランチは削除できません。",
  merge: "ndf-home の外の Pull Request はマージできません。対象のプロジェクトのレビューに任せてください。",
  not_private: "ndf-home のリポジトリが private ではないので、書き込みを止めています。持ち主に知らせてください。",
};
const ASKED = (repository: string): string => `${repository} への書き込みには持ち主の許可が要ります。フロントの会話に「許可する」を出しました。許可されたら会話に知らせが届くので、それから同じ操作をもう一度実行してください。`;
const PUBLISHING = (repository: string): string => `${repository} はほかの人も読めるので、まだ出していません。フロントの会話に文を出しました。持ち主が読んで確定した文だけが出ます。結果は会話に届くので、同じ操作を繰り返さないでください。`;
const NO_LOGIN = "PC の GitHub のログインを読めません。持ち主に、設定の「NDF の認証」で GitHub のログインを確かめるよう頼んでください。";
const NO_REPOSITORY = "リポジトリが無いか、持ち主がアクセスできません。";
const BUSY = "仲立ちが操作の記録を送れていないので、書き込みを止めています。しばらく待ってから実行してください。";
const UNREACHABLE = "GitHub に届きませんでした。";

/** 断る応答。git には文字だけ、gh には GitHub の失敗と同じ形で返す */
const answerOf = (git: boolean, status: number, text: string): GateAnswer => ({ status, headers: { "content-type": git ? "text/plain; charset=utf-8" : "application/json; charset=utf-8" }, body: git ? `${text}\n` : JSON.stringify({ message: text }) });

const repositoryShape = z.object({ id: z.int().min(1), full_name: githubRepo, private: z.boolean(), visibility: githubVisibility.optional(), default_branch: z.string().min(1) });
const nodeShape = z.object({ data: z.object({ node: z.object({ number: z.int().min(1).optional(), nameWithOwner: z.string().optional(), repository: z.object({ nameWithOwner: z.string() }).optional(), issue: z.object({ number: z.int().min(1) }).optional() }).nullable() }) });
const NODE_QUERY = "query($id:ID!){node(id:$id){... on Repository{nameWithOwner} ... on Issue{number repository{nameWithOwner}} ... on PullRequest{number repository{nameWithOwner}} ... on IssueComment{repository{nameWithOwner}}}}";
const viewerShape = z.object({ login: githubLogin });
const createdShape = z.object({ html_url: issueUrl });
/** 出ているかを探すときに、GitHub の一覧から 1 回に読む件数 */
const POSTED_PAGE = 100;
const postedShape = z.array(z.object({ html_url: issueUrl, title: z.string().optional(), body: z.string().nullish(), created_at: z.string(), pull_request: z.unknown().optional() }));
/** 改行の形と前後の空白の違いを除いた本文 */
const plain = (body: string): string => body.replaceAll("\r\n", "\n").trim();

export type GithubGate = {
  /** 要求 1 つに答える */
  handle(session: GateSession, call: GateCall): Promise<GateAnswer>;
  /** 次にサーバーへ送るもの。無ければ null */
  next(): GithubRequestsRequest | null;
  /** next の値を送り終えた。サーバーの答えの許可に置き換え、渡された公開の文を出し、結果の届かない文を GitHub で探す */
  settle(sent: GithubRequestsRequest, answer: Pick<GithubRequestsResponse, "grants" | "publications" | "checks">): Promise<void>;
};

export async function createGithubGate(deps: GithubGateDeps): Promise<GithubGate> {
  // eslint-disable-next-line no-restricted-globals -- 応答を溜めずに流し、書き込みを決して送り直さないので、横断の部品の外部の呼び出し（本文を文字列で読む）を使わない
  const fetching = deps.fetch ?? globalThis.fetch;
  const restored = z.array(githubWrite).safeParse(await deps.store.load().catch(() => null));
  let writes: GithubWrite[] = restored.success ? restored.data : [];
  let inflight = 0;
  let asks: GithubAsk[] = [];
  let results: GithubSendResult[] = [];
  let grants: ReadonlySet<string> = new Set();
  /** 出しているか探している途中の文。出し終える前に探して「無い」と答えたり、重ねて出したりしない */
  const handling = new Set<string>();
  let token: { readonly value: string; readonly atMs: number } | null = null;

  const grantKey = (sessionId: string, repositoryId: number): string => `${sessionId}#${repositoryId}`;

  const login = async (): Promise<string | null> => {
    if (token !== null && deps.now() - token.atMs < TOKEN_TTL_MS) return token.value;
    const value = await deps.readToken().catch(() => null);
    token = value === null ? null : { value, atMs: deps.now() };
    return value;
  };

  /** 記録を 1 件残す。拒んだ要求の記録は、上限に達していれば捨てて数だけをログに残す */
  const record = async (write: GithubWrite): Promise<void> => {
    if (writes.length >= GATE_WRITES_MAX) return deps.log("github_gate_record_dropped", { outcome: write.outcome });
    writes = [...writes, write];
    await deps.store.save(writes);
    deps.onDue();
  };

  const send = async ({ service, method, path, body }: Forward, repository: string, headers: GateCall["headers"], timeoutMs: number, redirect: "follow" | "manual"): Promise<Response | null> => {
    const value = await login();
    if (value === null) return null;
    const own = Object.fromEntries(REQUEST_HEADERS.flatMap((name) => (headers[name] === undefined ? [] : [[name, headers[name]]])));
    // 詰めたまま送るのは git の取得だけ。push の本文は、判定した中身そのものを送る
    const encoding = service === "git" && headers["content-encoding"] !== undefined && path(repository).endsWith("/git-upload-pack") ? { "content-encoding": headers["content-encoding"] } : {};
    const authorization = service === "git" ? `Basic ${Buffer.from(`x-access-token:${value}`).toString("base64")}` : `Bearer ${value}`;
    const response = await fetching(`https://${service === "git" ? "github.com" : "api.github.com"}${path(repository)}`, { method, headers: { ...own, ...encoding, authorization }, body: body === null ? null : new Uint8Array(body), redirect, signal: AbortSignal.timeout(timeoutMs) });
    if (response.status === 401) token = null;
    return response;
  };

  const readJson = async (forward: Forward): Promise<unknown> => {
    const response = await send(forward, "", { accept: "application/vnd.github+json", "content-type": "application/json", "user-agent": "nd-runtime" }, REPOSITORY_TIMEOUT_MS, "follow");
    return response?.ok === true ? await response.json() : null;
  };
  const get = (path: string): Forward => ({ service: "api", method: "GET", path: () => path, body: null });

  /** 宛先のリポジトリの今の ID・名前・公開の範囲・既定のブランチ。無いか、持ち主に見えなければ null */
  const repositoryAt = async (path: string): Promise<Repository | null> => {
    const parsed = repositoryShape.safeParse(await readJson(get(path)));
    if (!parsed.success) return null;
    const { id, full_name, private: isPrivate, visibility, default_branch } = parsed.data;
    // private と確かめられたものだけを private にする
    return { id, name: full_name, visibility: isPrivate ? (visibility === "internal" ? "internal" : "private") : visibility === "internal" ? "internal" : "public", defaultBranch: default_branch };
  };

  /** 書く宛先。node の ID なら、GitHub に聞いてリポジトリと番号にする */
  const resolve = async (destination: Destination): Promise<{ readonly repository: Repository; readonly number: number | null } | null> => {
    if ("name" in destination) {
      const repository = await repositoryAt(`/repos/${destination.name}`);
      return repository === null ? null : { repository, number: null };
    }
    const parsed = nodeShape.safeParse(await readJson({ service: "api", method: "POST", path: () => "/graphql", body: Buffer.from(JSON.stringify({ query: NODE_QUERY, variables: { id: destination.node } })) }));
    const node = parsed.success ? parsed.data.data.node : null;
    const name = node?.nameWithOwner ?? node?.repository?.nameWithOwner;
    if (name === undefined || !githubRepo.safeParse(name).success) return null;
    const repository = await repositoryAt(`/repos/${name}`);
    return repository === null ? null : { repository, number: node?.number ?? null };
  };

  const pass = (response: Response): GateAnswer => ({
    status: response.status,
    headers: Object.fromEntries(RESPONSE_HEADERS.flatMap((name) => { const value = response.headers.get(name); return value === null ? [] : [[name, value]]; })),
    body: response.body,
  });

  const ask = (session: GateSession, repository: Repository, publication: GithubAsk["publication"]): void => {
    const next: GithubAsk = { session_id: session.sessionId as GithubAsk["session_id"], request_id: newIdempotencyKey(createClock()), repository: repository.name, repository_id: repository.id, visibility: repository.visibility, publication };
    const isSame = (a: GithubAsk): boolean => JSON.stringify({ ...a, request_id: "" }) === JSON.stringify({ ...next, request_id: "" });
    if (asks.length < ASKS_MAX && !asks.some(isSame)) asks = [...asks, next];
    deps.onDue();
  };

  const write = async (session: GateSession, plan: WritePlan, headers: GateCall["headers"], git: boolean): Promise<GateAnswer> => {
    if (writes.length + inflight >= GATE_WRITES_MAX) return answerOf(git, 503, BUSY);
    inflight += 1;
    try {
      if ((await login()) === null) return answerOf(git, 401, NO_LOGIN);
      const base = { session_id: session.sessionId as GithubWrite["session_id"], kind: plan.kind };
      const found = await resolve(plan.destination);
      if (found === null) {
        await record({ ...base, repository_id: null, outcome: "refused" });
        return answerOf(git, 404, NO_REPOSITORY);
      }
      const { repository, number } = found;
      const home = await repositoryAt(`/repos/${session.home}`);
      const verdict = judge(plan, repository, { isHome: home?.id === repository.id, granted: grants.has(grantKey(session.sessionId, repository.id)) });
      const noted = { ...base, repository_id: repository.id };
      if (typeof verdict === "object") {
        await record({ ...noted, outcome: "refused" });
        return answerOf(git, 403, REFUSALS[verdict.refused]);
      }
      if (verdict === "ask") {
        ask(session, repository, null);
        await record({ ...noted, outcome: "asked" });
        return answerOf(git, 403, ASKED(repository.name));
      }
      if (verdict === "publish") {
        const publication = numbered(plan.draft, number);
        if (publication !== null) ask(session, repository, publication);
        await record({ ...noted, kind: "publication", outcome: publication === null ? "refused" : "asked" });
        return answerOf(git, 403, publication === null ? REFUSALS.publication_body : PUBLISHING(repository.name));
      }
      // push の前の問い合わせは、まだ何も書かないので記録しない
      const isProbe = plan.kind === "push" && plan.refs.length === 0;
      const response = await send(plan.forward, repository.name, headers, FORWARD_TIMEOUT_MS, "manual").catch(() => null);
      if (!isProbe) await record({ ...noted, outcome: response?.ok === true ? "done" : "failed" });
      return response === null ? answerOf(git, 502, UNREACHABLE) : pass(response);
    } finally {
      inflight -= 1;
    }
  };

  /** 公開の文の結果を残す */
  const finish = async ({ session_id, request_id, repository_id }: GithubSend, outcome: "done" | "failed" | "refused", result: Pick<GithubSendResult, "url" | "problem">): Promise<void> => {
    results = [...results, { session_id, request_id, ...result }];
    await record({ session_id, repository_id, kind: "publication", outcome });
    deps.onDue();
  };

  /** 作る Issue の担当者にする本人（#2235）。計画の対象は本人が担当者の Issue である。読めなければ、付けずに作る */
  const assignMe = async (): Promise<{ assignees?: string[] }> => {
    const viewer = viewerShape.safeParse(await readJson(get("/user")).catch(() => null));
    return viewer.success ? { assignees: [viewer.data.login] } : {};
  };

  /** 本人が確定した文を出す。出す直前に、宛先と公開の範囲が読んだときのままかを確かめる。送ったか分からなければ結果を送らず、送り直さない（API が check に回す） */
  const publish = async (one: GithubSend): Promise<void> => {
    const { session_id, repository, repository_id, visibility, publication } = one;
    const now = await repositoryAt(`/repositories/${repository_id}`).catch(() => null);
    if (now === null) return await finish(one, "failed", { url: null, problem: "failed" });
    if (now.id !== repository_id || now.visibility !== visibility || now.name.toLowerCase() !== repository.toLowerCase()) return await finish(one, "refused", { url: null, problem: "repository_changed" });
    const { path, body } = publication.action === "issue" ? { path: "issues", body: { title: publication.title, body: publication.body, ...(await assignMe()) } } : { path: `issues/${publication.number}/comments`, body: { body: publication.body } };
    const forward: Forward = { service: "api", method: "POST", path: (name) => `/repos/${name}/${path}`, body: Buffer.from(JSON.stringify(body)) };
    const response = await send(forward, now.name, { accept: "application/vnd.github+json", "content-type": "application/json", "user-agent": "nd-runtime" }, REPOSITORY_TIMEOUT_MS, "manual").catch(() => undefined);
    // 送った後に答えが無いか、GitHub の側の失敗なら、出ているかもしれない
    if (response === undefined || (response !== null && response.status >= 500)) return await record({ session_id, repository_id, kind: "publication", outcome: "failed" });
    if (response?.ok !== true) return await finish(one, "failed", { url: null, problem: "failed" });
    const created = createdShape.safeParse(await response.json().catch(() => null));
    await finish(one, "done", { url: created.success ? created.data.html_url : null, problem: null });
  };

  /** 渡した後に、同じ題と本文で出たものの URL。1 件に決まらないか、読めなければ null。ほかの Issue とコメントの中身は、ここで照らすだけで残さない */
  const find = async ({ repository_id, publication, since }: GithubCheck): Promise<string | null> => {
    const now = await repositoryAt(`/repositories/${repository_id}`);
    if (now === null) return null;
    const path = publication.action === "issue" ? "issues?state=all&sort=created&direction=desc&" : `issues/${publication.number}/comments?`;
    const read = postedShape.safeParse(await readJson(get(`/repos/${now.name}/${path}per_page=${POSTED_PAGE}&since=${encodeURIComponent(since)}`)));
    // 1 ページに収まらなければ、ほかにもあるかもしれないので決めない
    if (!read.success || read.data.length >= POSTED_PAGE) return null;
    // GitHub の時刻は秒まで
    const fromMs = Math.floor(Date.parse(since) / 1000) * 1000;
    const found = read.data.filter((one) => one.pull_request === undefined && Date.parse(one.created_at) >= fromMs && (publication.action !== "issue" || one.title === publication.title) && plain(one.body ?? "") === plain(publication.body));
    return found.length === 1 ? (found[0]?.html_url ?? null) : null;
  };

  /** 結果の届かない文を GitHub で探す。見つからなければ unknown を返し、本人に確かめてもらう */
  const check = async (one: GithubCheck): Promise<void> => {
    const url = await find(one).catch(() => null);
    if (url !== null) return await finish(one, "done", { url, problem: null });
    results = [...results, { session_id: one.session_id, request_id: one.request_id, url: null, problem: "unknown" }];
    deps.onDue();
  };

  return {
    handle: async (session, call) => {
      const git = !/^api\./i.test(call.host);
      const plan = planOf(call);
      if (plan.action === "refuse") {
        if (call.method !== "GET" && call.method !== "HEAD") await record({ session_id: session.sessionId as GithubWrite["session_id"], repository_id: null, kind: "other", outcome: "refused" });
        return answerOf(git, 403, REFUSALS[plan.reason]);
      }
      try {
        if (plan.action === "write") return await write(session, plan, call.headers, git);
        if ((await login()) === null) return answerOf(git, 401, NO_LOGIN);
        const response = await send(plan.forward, "", call.headers, FORWARD_TIMEOUT_MS, "follow");
        return response === null ? answerOf(git, 401, NO_LOGIN) : pass(response);
      } catch (error) {
        // 宛先と中身は書かない
        deps.log("github_gate_failed", { reason: error instanceof Error ? error.name : "error" });
        return answerOf(git, 502, UNREACHABLE);
      }
    },
    next: () => {
      if (asks.length + results.length + writes.length === 0) return null;
      return { asks: asks.slice(0, GITHUB_ASK_BATCH_MAX), results: results.slice(0, GITHUB_ASK_BATCH_MAX), writes: writes.slice(0, GITHUB_WRITE_BATCH_MAX) };
    },
    settle: async (sent, answer) => {
      const isFresh = ({ request_id }: GithubSend): boolean => !handling.has(request_id) && !results.some((one) => one.request_id === request_id);
      const publications = answer.publications.filter(isFresh);
      const checks = (answer.checks ?? []).filter(isFresh);
      const taken = [...publications, ...checks].map((one) => one.request_id);
      for (const id of taken) handling.add(id);
      try {
        asks = asks.filter((one) => !sent.asks.includes(one));
        results = results.filter((one) => !sent.results.includes(one));
        if (sent.writes.length > 0) {
          writes = writes.filter((one) => !sent.writes.includes(one));
          await deps.store.save(writes);
        }
        grants = new Set(answer.grants.map((grant) => grantKey(grant.session_id, grant.repository_id)));
        for (const one of publications) await publish(one);
        for (const one of checks) await check(one);
      } finally {
        for (const id of taken) handling.delete(id);
      }
    },
  };
}

/** 本人に見せる文。コメントの番号が分からなければ null */
function numbered(draft: Draft | null, number: number | null): GithubAsk["publication"] {
  if (draft === null) return null;
  if (draft.action === "issue") return draft;
  const at = draft.number ?? number;
  return at === null ? null : { action: "comment", number: at, body: draft.body };
}
