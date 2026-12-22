import { describe, expect, it } from "vitest";
import { judge, type Plan, planOf, type RefusalReason, type Repository, type WritePlan } from "../src/github-rules.ts";

// GitHub の仲立ちの規則（docs/nd-factory/detail/work-repository.md の「GitHub の仲立ち」）。通すもの・拒むものを、要求の形ごとに確かめる

const API = "api.github.com";
const call = (method: string, path: string, body: unknown = "", host = API): Plan => planOf({ method, host, path, body: Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body)) });
const git = (method: string, path: string, body: Buffer = Buffer.alloc(0)): Plan => planOf({ method, host: "github.localhost:8418", path, body });
const graphql = (query: string, variables: object = {}, more: object = {}): Plan => call("POST", "/graphql", { query, variables, ...more });
const refused = (reason: RefusalReason) => ({ action: "refuse", reason });
const ZERO = "0".repeat(40);
const A = "a".repeat(40);
const pkt = (line: string): string => `${(Buffer.byteLength(line) + 4).toString(16).padStart(4, "0")}${line}`;
const push = (...commands: string[]): Buffer => Buffer.concat([Buffer.from(`${commands.map(pkt).join("")}0000`), Buffer.from("PACK\0\u0001")]);
const writeOf = (plan: Plan): WritePlan => {
  if (plan.action !== "write") throw new Error(JSON.stringify(plan));
  return plan;
};
const bodyOf = (plan: Plan): unknown => (plan.action === "refuse" || plan.forward.body === null ? null : JSON.parse(plan.forward.body.toString("utf8")));

describe("宛先と読み出し", () => {
  it("github.com の API と git だけを受け、ほかのホストへは送らない", () => {
    expect(call("GET", "/repos/acme/api")).toMatchObject({ action: "read" });
    for (const host of ["example.com", "api.github.com.example.com", "gist.github.com", "169.254.169.254", ""]) expect(call("GET", "/repos/acme/api", "", host)).toEqual(refused("host"));
  });

  it("アカウントの鍵・メールアドレスなどの読み出しは通さず、畳むと外へ出るパスも通さない", () => {
    for (const path of ["/user/emails", "/user/keys", "/authorizations", "/repos/../user/emails", "/repos/%2e%2e/user/keys", "//example.com/x"]) expect(call("GET", path)).toEqual(refused("path"));
  });

  it("GraphQL の問い合わせは通し、subscription と読めない文書は拒む", () => {
    expect(graphql("query($o:String!){repository(owner:$o,name:\"api\"){id}}", { o: "acme" })).toMatchObject({ action: "read" });
    expect(graphql("subscription{x}")).toEqual(refused("operation"));
    expect(graphql("mutation {")).toEqual(refused("body"));
    expect(graphql("type A { b: Int }")).toEqual(refused("body"));
  });
});

describe("GraphQL の書き込み", () => {
  const CREATE = "mutation I($input: CreateIssueInput!){createIssue(input:$input){issue{id url}}}";

  it("gh の Issue の作成から、宛先と本人に見せる文を取り出す。本文は 1 文字も変えない", () => {
    const body = "手順\r\n\t`run` \u3000 末尾 \n";
    const plan = writeOf(graphql(CREATE, { input: { repositoryId: "R_1", title: "古い", body } }));
    expect(plan).toMatchObject({ kind: "issue", destination: { node: "R_1" }, draft: { action: "issue", title: "古い", body } });
    expect(bodyOf(plan)).toMatchObject({ variables: { input: { repositoryId: "R_1", title: "古い", body } } });
  });

  it("文の中に直に書いた入力と、別の名前を付けた項目も同じに読む", () => {
    expect(graphql('mutation{x:addComment(input:{subjectId:"I_1",body:"はい"}){clientMutationId}}')).toMatchObject({ kind: "comment", destination: { node: "I_1" }, draft: { action: "comment", number: null, body: "はい" } });
  });

  it.each([
    ["載っていない操作", 'mutation{deleteRepository(input:{repositoryId:"R_1"}){clientMutationId}}', "operation"],
    ["自動のマージ", 'mutation{enablePullRequestAutoMerge(input:{pullRequestId:"P_1"}){clientMutationId}}', "operation"],
    ["承認のレビュー", 'mutation{addPullRequestReview(input:{pullRequestId:"P_1",event:APPROVE}){clientMutationId}}', "operation"],
    ["参照の書き換え", 'mutation{updateRef(input:{refId:"F_1",oid:"a"}){clientMutationId}}', "operation"],
    ["2 つの書き込み", 'mutation{a:closeIssue(input:{issueId:"I_1"}){clientMutationId} b:closeIssue(input:{issueId:"I_2"}){clientMutationId}}', "operation"],
    ["項目を断片に隠した書き込み", "mutation{...F} fragment F on Mutation{closeIssue(input:{issueId:\"I_1\"}){clientMutationId}}", "operation"],
    ["問い合わせに混ぜた書き込み", 'query Q{viewer{login}} mutation M{closeIssue(input:{issueId:"I_1"}){clientMutationId}}', "operation"],
    ["知らない入力の欄", 'mutation{createPullRequest(input:{repositoryId:"R_1",headRepositoryId:"R_2",title:"a",baseRefName:"main",headRefName:"b"}){clientMutationId}}', "body"],
    ["変数の既定の値", 'mutation($i:CloseIssueInput!={issueId:"I_1"}){closeIssue(input:$i){clientMutationId}}', "body"],
    ["宛先の無い入力", "mutation{closeIssue(input:{}){clientMutationId}}", "body"],
  ] as const)("拒む: %s", (_name, query, reason) => {
    expect(graphql(query)).toEqual(refused(reason));
  });

  it("保存した問い合わせを指す欄と、重ねた鍵は送らない", () => {
    expect(call("POST", "/graphql", { extensions: { persistedQuery: { sha256Hash: "x" } } })).toEqual(refused("body"));
    const doubled = '{"query":"mutation{deleteRef(input:{refId:\\"F\\"}){clientMutationId}}","query":"{viewer{login}}","extensions":{"a":1}}';
    expect(Object.keys(bodyOf(call("POST", "/graphql", doubled)) as object)).toEqual(["query", "variables"]);
    expect(JSON.stringify(bodyOf(call("POST", "/graphql", doubled)))).not.toContain("deleteRef");
  });
});

describe("REST の書き込み", () => {
  it("Issue・コメント・Pull Request・ndf-home のマージの要求を読み分ける", () => {
    expect(call("POST", "/repos/acme/api/issues", { title: "a", body: "b" })).toMatchObject({ kind: "issue", destination: { name: "acme/api" }, draft: { action: "issue", title: "a", body: "b" } });
    expect(call("POST", "/repos/acme/api/issues/3/comments", { body: "b" })).toMatchObject({ kind: "comment", draft: { action: "comment", number: 3, body: "b" } });
    expect(call("PUT", "/repos/acme/api/pulls/3/merge")).toMatchObject({ kind: "merge" });
    expect(writeOf(call("PATCH", "/repos/acme/old/pulls/3", { title: "a" })).forward.path("acme/new")).toBe("/repos/acme/new/pulls/3");
  });

  it.each([
    ["ファイルの書き換え", "PUT", "/repos/acme/api/contents/README.md", {}],
    ["参照の作成", "POST", "/repos/acme/api/git/refs", { ref: "refs/heads/main", sha: A }],
    ["ブランチのマージ", "POST", "/repos/acme/api/merges", { base: "main", head: "x" }],
    ["承認のレビュー", "POST", "/repos/acme/api/pulls/3/reviews", { event: "APPROVE" }],
    ["公開への変更", "PATCH", "/repos/acme/api", { private: false }],
    ["リポジトリの削除", "DELETE", "/repos/acme/api", {}],
    ["コメントの削除", "DELETE", "/repos/acme/api/issues/comments/3", {}],
    ["workflow の起動", "POST", "/repos/acme/api/dispatches", { event_type: "x" }],
    ["リポジトリの作成", "POST", "/user/repos", { name: "x" }],
    ["鍵の登録", "POST", "/user/keys", { key: "x" }],
    ["畳むと別の宛先になるパス", "POST", "/repos/acme/api/issues/../../other/issues", { title: "a" }],
  ])("拒む: %s", (_name, method, path, body) => {
    const plan = call(method, path, body);
    // 畳んだ後のパスで判定するので、別の宛先の書き込みとして読まれても、元の宛先にはならない
    if (plan.action === "write") expect(plan.destination).not.toEqual({ name: "acme/api" });
    else expect(plan.action).toBe("refuse");
  });

  it("知らない欄を持つ本文は拒む", () => {
    expect(call("POST", "/repos/acme/api/issues", { title: "a", secret: "x" })).toEqual(refused("body"));
    expect(call("POST", "/repos/acme/api/issues", "[]")).toEqual(refused("body"));
  });
});

describe("git", () => {
  it("取得は通し、push は変える参照を読む", () => {
    expect(git("GET", "/acme/api.git/info/refs?service=git-upload-pack")).toMatchObject({ action: "read" });
    expect(git("POST", "/acme/api.git/git-upload-pack")).toMatchObject({ action: "read" });
    expect(git("GET", "/acme/api/info/refs?service=git-receive-pack")).toMatchObject({ kind: "push", destination: { name: "acme/api" }, refs: [] });
    const plan = git("POST", "/acme/api.git/git-receive-pack", push(`${ZERO} ${A} refs/heads/fix\0 report-status side-band-64k`, `${A} ${ZERO} refs/heads/old`));
    expect(plan).toMatchObject({ kind: "push", refs: [{ ref: "refs/heads/fix", deletes: false }, { ref: "refs/heads/old", deletes: true }] });
  });

  it("署名つきの push・push の選択肢・途中で切れた要求・知らないパスは拒む", () => {
    for (const body of [push(`${ZERO} ${A} refs/heads/x\0 push-cert=1`), push(`${ZERO} ${A} refs/heads/x\0 push-options`), push("push-cert\0x"), Buffer.from("00ff"), Buffer.from("zzzz")]) expect(git("POST", "/acme/api.git/git-receive-pack", body)).toEqual(refused("body"));
    for (const path of ["/acme/api.git/info/lfs/objects/batch", "/acme/../x.git/git-receive-pack", "/acme/api.git/config"]) expect(git("POST", path)).toEqual(refused("path"));
  });
});

describe("判定（I38・I39・I45）", () => {
  const repo = (visibility: Repository["visibility"]): Repository => ({ id: 7, name: "acme/api", visibility, defaultBranch: "main" });
  const branch = writeOf(git("POST", "/acme/api.git/git-receive-pack", push(`${ZERO} ${A} refs/heads/fix\0`)));
  const issue = writeOf(call("POST", "/repos/acme/api/issues", { title: "a", body: "b" }));
  const pull = writeOf(call("POST", "/repos/acme/api/pulls", { title: "a", head: "fix", base: "main" }));
  const merge = writeOf(call("PUT", "/repos/acme/api/pulls/3/merge"));
  const HOME = { isHome: true, granted: false };
  const OTHER = { isHome: false, granted: false };
  const GRANTED = { isHome: false, granted: true };

  it("ndf-home は許可なしに書けてマージでき、private でなければ何も書けない", () => {
    for (const plan of [branch, issue, pull, merge]) {
      expect(judge(plan, repo("private"), HOME)).toBe("allow");
      expect(judge(plan, repo("public"), HOME)).toEqual({ refused: "not_private" });
    }
  });

  it("ほかの private は許可があるときだけ書け、マージは許可があっても拒む", () => {
    for (const plan of [branch, issue, pull]) {
      expect(judge(plan, repo("private"), OTHER)).toBe("ask");
      expect(judge(plan, repo("private"), GRANTED)).toBe("allow");
    }
    expect(judge(merge, repo("private"), GRANTED)).toEqual({ refused: "merge" });
  });

  it("公開と internal は、許可があっても、本人が読む文だけにする", () => {
    for (const visibility of ["public", "internal"] as const) {
      expect(judge(issue, repo(visibility), GRANTED)).toBe("publish");
      expect(judge(branch, repo(visibility), GRANTED)).toEqual({ refused: "public_repository" });
      expect(judge(pull, repo(visibility), GRANTED)).toEqual({ refused: "public_repository" });
    }
  });

  it("既定のブランチへの push・ブランチの削除・タグは、どのリポジトリでも拒む", () => {
    const to = (command: string): WritePlan => writeOf(git("POST", "/acme/api.git/git-receive-pack", push(`${command}\0`)));
    for (const who of [HOME, GRANTED]) {
      expect(judge(to(`${A} ${A} refs/heads/main`), repo("private"), who)).toEqual({ refused: "default_branch" });
      expect(judge(to(`${A} ${ZERO} refs/heads/fix`), repo("private"), who)).toEqual({ refused: "delete" });
      expect(judge(to(`${ZERO} ${A} refs/tags/v1`), repo("private"), who)).toEqual({ refused: "branch" });
    }
  });
});
