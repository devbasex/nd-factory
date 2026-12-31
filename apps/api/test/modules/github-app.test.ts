import { generateKeyPairSync } from "node:crypto";
import { createClock } from "@nd-factory/core/clock";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { createGithubApp, type GithubApp } from "../../src/modules/projects/github-app.ts";

// 現状固定（#3234）: ハンドラーを通すほかのテストが通らない、GitHub の形の違う応答と上限の扱い。期待値の根拠は今の出力である

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs1", format: "pem" } });
const REPO = "acme/Web";
const CARRIER = { installationId: 1001, name: "acme/tools" };
const TOKEN = "/app/installations/1001/access_tokens";

type Reply = { status?: number; body?: unknown };

// 偽の GitHub。パスごとの応答を返し、挙げないパスは、token の発行なら成功、ほかは空の object を返す
function app(replies: Readonly<Record<string, Reply>> = {}) {
  const requests: string[] = [];
  const fetch = async (input: Request): Promise<Response> => {
    const { pathname } = new URL(input.url);
    requests.push(pathname);
    const { status = 200, body = pathname === TOKEN ? { token: "example-token" } : {} } = replies[pathname] ?? {};
    return Response.json(body, { status });
  };
  const github = createGithubApp({ appId: "77", clientId: "acme-client", slug: "acme-app", clientSecretId: "secret", privateKeyId: "key" }, async () => privateKey, {
    clock: createClock(() => Date.parse("2026-12-10T03:04:05.000Z")),
    log: createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, () => {}),
    fetch,
  });
  return { github, requests };
}

const graphql = (body: unknown): Record<string, Reply> => ({ "/graphql": { body } });
const query = async (github: GithubApp) => (await github.contents(1001, REPO, "contents")).query("id");

describe("GitHub の応答を読めないとき", () => {
  it.each<[string, Record<string, Reply>, (github: GithubApp) => Promise<unknown>, string]>([
    ["一覧に件数が無い", { "/user/installations": { body: { installations: [] } } }, (g) => g.installationsOfUser("user-token", undefined, 10), "GitHub の一覧の形が違う"],
    ["利用者の導入に名前が無い", { "/user/installations": { body: { total_count: 1, installations: [{ id: 1001 }] } } }, (g) => g.installationsOfUser("user-token", undefined, 10), "GitHub の導入の形が違う"],
    ["導入に名前が無い", {}, (g) => g.installation(1001), "GitHub の導入の形が違う"],
    ["導入のリポジトリを読む token が無い", { "/app/installations/1001": { body: { account: { login: "acme" } } }, [TOKEN]: { body: {} } }, (g) => g.installation(1001), "GitHub の導入の token の形が違う"],
    ["課題を読む token が無い", { [TOKEN]: { body: {} } }, (g) => g.openIssue(1001, REPO, 1), "GitHub の導入の token の形が違う"],
    ["中身を読む token が無い", { [TOKEN]: { body: {} } }, (g) => g.contents(1001, REPO, "contents"), "GitHub の導入の token の形が違う"],
    ["公開のリポジトリを読む carrier の token が無い", { [TOKEN]: { body: {} } }, (g) => g.publicContents(REPO, CARRIER), "GitHub の導入の token の形が違う"],
    ["リポジトリを含む導入に番号が無い", {}, (g) => g.installationOfRepository(REPO), "GitHub の導入の形が違う"],
    ["client secret が合わない", { "/login/oauth/access_token": { body: { error: "incorrect_client_credentials" } } }, (g) => g.exchangeCode("code"), "GitHub App の client secret が合わない"],
    ["認可コードの応答に token が無い", {}, (g) => g.exchangeCode("code"), "GitHub の token の応答の形が違う"],
    ["課題の一覧が無い", graphql({ data: { repository: { issues: {} } } }), (g) => g.openIssues(1001, REPO, null), "GitHub の課題の一覧の形が違う"],
    ["課題の形が違う", graphql({ data: { repository: { issue: { state: "OPEN" } } } }), (g) => g.openIssue(1001, REPO, 1), "GitHub の課題の形が違う"],
    ["Pull Request の形が違う", graphql({ data: { repository: { pullRequest: {} } } }), (g) => g.pullRequest(1001, REPO, 1), "GitHub の Pull Request の形が違う"],
    ["Pull Request のチェックの形が違う", graphql({ data: { repository: { pullRequest: { headRefOid: "abc", changedFiles: 1, additions: 1, deletions: 1, commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] } } } } }), (g) => g.pullRequest(1001, REPO, 1), "GitHub の Pull Request の形が違う"],
    ["GraphQL のほかの誤り", graphql({ errors: [{ type: "INTERNAL" }] }), (g) => g.openIssue(1001, REPO, 1), "GitHub の課題か Pull Request を読めない"],
    ["中身の GraphQL のほかの誤り", graphql({ data: { repository: {} }, errors: [{ type: "INTERNAL" }] }), query, "GitHub のリポジトリの中身を読めない"],
    ["チェックの書き込みの失敗が拒否でない", { [`/repos/${REPO}/statuses/abc`]: { status: 410 } }, (g) => g.commitStatus(1001, REPO, "abc", { state: "pending", description: "待ち" }), "GitHub の応答を読めない（状態 410）"],
  ])("%s なら投げる", async (_name, replies, act, message) => {
    await expect(act(app(replies).github)).rejects.toThrow(new Error(message));
  });
});

describe("GitHub が読ませないとき", () => {
  it.each<[string, Record<string, Reply>, (github: GithubApp) => Promise<unknown>, "rate" | "access"]>([
    ["GraphQL の上限", graphql({ errors: [{ type: "RATE_LIMITED" }] }), query, "rate"],
    ["GraphQL の権限の不足", graphql({ data: { repository: {} }, errors: [{ type: "FORBIDDEN" }] }), query, "access"],
    ["リポジトリが無い", graphql({ data: { repository: null } }), query, "access"],
    ["名前の変わった公開のリポジトリ", { [`/repos/${REPO}`]: { status: 301 } }, (g) => g.publicContents(REPO, null), "access"],
    ["公開と確かめられないリポジトリ", { [`/repos/${REPO}`]: { body: { private: false, visibility: "internal" } } }, (g) => g.publicContents(REPO, CARRIER), "access"],
  ])("%s は GithubContentsError を投げる", async (_name, replies, act, cause) => {
    await expect(act(app(replies).github)).rejects.toMatchObject({ name: "GithubContentsError", cause });
  });

  it("carrier の token を発行できなければ、token を付けずに公開のリポジトリを読む", async () => {
    const { github, requests } = app({ [TOKEN]: { status: 422 }, [`/repos/${REPO}`]: { body: { private: false, visibility: "public" } }, [`/repos/${REPO}/readme`]: { body: { name: "README.md" } } });
    const { get } = await github.publicContents(REPO, CARRIER);
    expect(await get("/readme")).toEqual({ name: "README.md" });
    expect(requests).toEqual([TOKEN, `/repos/${REPO}`, `/repos/${REPO}/readme`]);
  });

  it("利用者の読めるリポジトリが上限を超えれば、前の導入の分も足して、数えた所までの合計だけを返す", async () => {
    const { github } = app({
      "/user/installations": { body: { total_count: 2, installations: [{ id: 1001, account: { login: "acme" } }, { id: 1002, account: { login: "acme-two" } }] } },
      "/user/installations/1001/repositories": { body: { total_count: 1, repositories: [{ id: 2001, full_name: "acme/web" }] } },
      "/user/installations/1002/repositories": { body: { total_count: 5, repositories: [] } },
    });
    expect(await github.installationsOfUser("user-token", undefined, 3)).toEqual({ atLeast: 6 });
  });
});

describe("発行した導入の token", () => {
  it("課題の読み出しは控えた token を使い回し、断られたら捨てて発行し直す", async () => {
    const replies = graphql({ data: { repository: { issue: null } } });
    const { github, requests } = app(replies);
    const read = () => github.openIssue(1001, REPO, 1);
    expect([await read(), await read()]).toEqual([null, null]);
    replies["/graphql"] = { status: 401 };
    expect([await read(), await read()]).toEqual(["unreadable", "unreadable"]);
    expect(requests).toEqual([TOKEN, "/graphql", "/graphql", "/graphql", TOKEN, "/graphql"]);
  });

  it("中身の読み出しは権限の範囲ごとに token を控え、断られたら捨てる", async () => {
    const { github, requests } = app({ [`/repos/${REPO}/gone`]: { status: 404 } });
    const { get } = await github.contents(1001, REPO, "contents");
    await github.contents(1001, REPO, "contents");
    await github.contents(1001, REPO, "contents_and_pulls");
    expect(requests).toEqual([TOKEN, TOKEN]);
    await expect(get("/gone")).rejects.toMatchObject({ cause: "access", status: 404 });
    await github.contents(1001, REPO, "contents_and_pulls");
    expect(requests).toHaveLength(3);
    await github.contents(1001, REPO, "contents");
    expect(requests.slice(3)).toEqual([TOKEN]);
  });
});
