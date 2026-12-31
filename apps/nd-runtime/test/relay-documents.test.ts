import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RELAY_EXCERPT_LINES, RELAY_EXCERPT_MAX, RELAY_FILES_MAX, relayEvidence } from "@nd-factory/contracts/rows/decisions";
import { createClock } from "@nd-factory/core/clock";
import type { CommandRunner } from "../src/command.ts";
import { documentResolver, documentsOf } from "../src/relay-documents.ts";

// 取り次ぎの資料の読む資料を、セッションのクローンで確かめてリンクにする（docs/nd-factory/detail/decisions.md の「取り次ぎの資料の並び」、#1488）。
// クローンは一時の場所に git で作る。リポジトリの名前は作り物

let root: string;
let sha: string;
const REPOSITORIES = [
  { github_repo: "acme/web", primary: true },
  { github_repo: "acme/plugins", primary: false },
];
const git = (dir: string, ...args: string[]): string => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "nd-runtime-relay-documents-")));
  for (const name of ["web", "plugins"]) {
    const dir = join(root, name);
    await mkdir(join(dir, "docs"), { recursive: true });
    git(dir, "init", "--quiet");
    await writeFile(join(dir, "docs", "design.md"), "# 設計\n");
    git(dir, "add", ".");
    git(dir, "-c", "user.name=acme", "-c", "user.email=ops@example.com", "commit", "--quiet", "-m", "first");
  }
  sha = git(join(root, "plugins"), "rev-parse", "HEAD");
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const AS_OF = "2026-12-20T01:02:03.000Z";
/** gh の代わり。引数の先頭が当たる答えの JSON を返し、当たらなければ失敗する */
const ghOf =
  (answers: Readonly<Record<string, unknown>>): CommandRunner =>
  async (args) => {
    const found = Object.entries(answers).find(([start]) => args.join(" ").startsWith(start));
    return found === undefined ? { code: 1, stdout: "", stderr: "HTTP 404" } : { code: 0, stdout: JSON.stringify(found[1]), stderr: "" };
  };
const NO_MOCK = async () => ({ problem: "モックは使わない" });
const resolver = (gh: CommandRunner = ghOf({})) => documentResolver(REPOSITORIES, NO_MOCK, { cloneOf: (repo) => join(root, repo.slice(repo.indexOf("/") + 1)), gh, clock: createClock(() => Date.parse(AS_OF)) });
const doc = (kind: string, ref: string) => ({ kind, ref, title: "タイトル", note: "何が書いてあるか" });

describe("読む資料の指す先を確かめてリンクにする", () => {
  it("サブリポジトリのファイルは、クローンの既定のブランチのコミットの SHA で指すリンクにし、行も添える", async () => {
    expect(await documentsOf([doc("file", "acme/plugins:docs/design.md:1")], resolver())).toEqual({
      documents: [{ kind: "file", ref: "acme/plugins:docs/design.md:1", title: "タイトル", command: null, note: "何が書いてあるか", url: `https://github.com/acme/plugins/blob/${sha}/docs/design.md#L1`, excerpt: "# 設計", clipped: false, redacted: false, content: { kind: "file" } }],
    });
  });

  it("owner/name を省いた Issue とコミットは、メインリポジトリを指す", async () => {
    const webSha = git(join(root, "web"), "rev-parse", "HEAD");
    const found = await documentsOf([doc("issue", "#12"), doc("commit", webSha.slice(0, 7))], resolver());
    expect(found).toMatchObject({ documents: [{ url: "https://github.com/acme/web/issues/12" }, { url: `https://github.com/acme/web/commit/${webSha}` }] });
  });

  it("実在しないファイル・無いコミット・セッションに無いリポジトリのファイルは、場所と直し方を添えて断る", async () => {
    const found = await documentsOf([doc("file", "docs/generated.md"), doc("commit", "acme/web@abcdef1"), doc("file", "other/repo:docs/a.md")], resolver());
    expect(found).toEqual({
      problems: [
        `evidence[0].ref: docs/generated.md は acme/web の既定のブランチ（${git(join(root, "web"), "rev-parse", "HEAD").slice(0, 7)}）にありません。実在するファイルを指すか、そのファイルを持つ PR を指してください。元の依頼の資料で、開いている PR のどれにも無ければ、evidence から外してください（指せなかったことは仕組みが書き足します）`,
        "evidence[1].ref: コミット abcdef1 は acme/web にありません。push 済みのコミットを指してください。元の依頼の資料なら、evidence から外してください（見つからなかったことは仕組みが書き足します）",
        "evidence[2].ref: other/repo はこのセッションのリポジトリでないので、あるかを確かめられません。このセッションのリポジトリを指すか、Issue か PR を指してください。元の依頼の資料なら、evidence から外してください（確かめられなかったことは仕組みが書き足します）",
      ],
    });
  });

  it("プロジェクトの設定の写しが無く、メインリポジトリが分からなければ、owner/name を付けるよう断る", async () => {
    expect(await documentsOf([doc("issue", "#12")], documentResolver([], NO_MOCK))).toEqual({ problems: ["evidence[0].ref: メインリポジトリが分からないので、owner/name を付けてください"] });
  });
});

describe("読む資料の中身を実物から取る（#1506）", () => {
  const ISSUE = "api repos/acme/web/issues/12";
  const PULL = "pr view 12 --repo acme/web";
  const BODY = "## 背景\r\n\r\n遅い\r\n\r\n## 受け入れ条件\r\n\r\n- [ ] 月で絞れる\r\n\r\n### 細目\r\n\r\n- URL に残す\r\n\r\n## 順番\r\n\r\n後で\r\n";
  const SECRET = `ghp_${"A1b2".repeat(9)}`;
  const pull = { title: "月で絞る", changedFiles: 12, additions: 30, deletions: 4, files: Array.from({ length: 12 }, (_, i) => ({ path: `src/a${String(i)}.ts`, additions: i, deletions: 1 })), statusCheckRollup: [], latestReviews: [] };
  const first = async (ref: ReturnType<typeof doc>, gh?: CommandRunner) => {
    const found = await documentsOf([ref], resolver(gh));
    return "documents" in found ? found.documents[0] : found;
  };
  /** 一時のクローン（web）に 1 つ足してコミットし、その SHA を返す */
  const commit = async (files: Readonly<Record<string, string>>, message: string): Promise<string> => {
    const dir = join(root, "web");
    for (const [path, text] of Object.entries(files)) await writeFile(join(dir, path), text);
    git(dir, "add", ".");
    git(dir, "-c", "user.name=acme", "-c", "user.email=ops@example.com", "commit", "--quiet", "-m", message);
    return git(dir, "rev-parse", "HEAD");
  };

  it("Issue は題と、指した節の抜粋を持つ。下の見出しは含み、次の節は含まない", async () => {
    expect(await first(doc("issue", "#12:受け入れ条件"), ghOf({ [ISSUE]: { title: "絞り込み", body: BODY } }))).toMatchObject({
      url: "https://github.com/acme/web/issues/12",
      content: { kind: "issue", title: "絞り込み" },
      excerpt: "- [ ] 月で絞れる\n\n### 細目\n\n- URL に残す",
    });
  });

  it("節を指さない Issue は本文の初めから出し、長い本文は上限で切る", async () => {
    expect(await first(doc("issue", "#12"), ghOf({ [ISSUE]: { title: "t", body: "行\n".repeat(100) } }))).toMatchObject({ clipped: true, excerpt: Array(RELAY_EXCERPT_LINES).fill("行").join("\n") });
  });

  it("無い節を指した Issue は、ある見出しを添えて断る", async () => {
    expect(await first(doc("issue", "#12:条件"), ghOf({ [ISSUE]: { title: "t", body: BODY } }))).toEqual({
      problems: ["evidence[0].ref: acme/web#12 に、中身のある節「条件」がありません。ある見出しは 背景・受け入れ条件・細目・順番 です"],
    });
  });

  it("Pull Request は題・変わるファイルと行数・取った時点を添えた CI の数・レビューの数を持ち、再実行したチェックは後の結果だけを数える", async () => {
    const checks = [
      { name: "test", workflowName: "ci", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-12-20T00:00:00Z" },
      { name: "test", workflowName: "ci", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-20T00:30:00Z" },
      { name: "e2e", workflowName: "ci", status: "IN_PROGRESS", conclusion: "", startedAt: "2026-12-20T00:30:00Z" },
      { name: "docs", workflowName: "ci", status: "COMPLETED", conclusion: "SKIPPED" },
      { context: "leak", state: "FAILURE" },
      // nd-factory が付ける承認のチェックは、この承認を待っているだけなので数えない（#3671）
      { context: "nd-factory/approval", state: "PENDING" },
    ];
    const gh = ghOf({ [ISSUE]: { title: "t", body: null, pull_request: {} }, [PULL]: { ...pull, statusCheckRollup: checks, latestReviews: [{ state: "APPROVED" }, { state: "COMMENTED" }] } });
    const found = await first(doc("issue", "#12"), gh);
    expect(found).toMatchObject({
      excerpt: "",
      content: { kind: "pull", title: "月で絞る", changes: { total: 12, additions: 30, deletions: 4 }, ci: { passed: 2, failed: 1, running: 1, as_of: AS_OF }, reviews: { approved: 1, changes_requested: 0, commented: 1 } },
    });
    expect(found).toHaveProperty("content.changes.files.length", RELAY_FILES_MAX);
    expect(relayEvidence.safeParse(found).error).toBeUndefined();
  });

  it("チェックがまだ無い Pull Request は、数がどれも 0 で、取った時点だけを持つ", async () => {
    expect(await first(doc("issue", "#12"), ghOf({ [ISSUE]: { title: "t", body: "", pull_request: {} }, [PULL]: pull }))).toMatchObject({ content: { ci: { passed: 0, failed: 0, running: 0, as_of: AS_OF } } });
  });

  it("gh で読めない Issue と Pull Request は、取れなかった印とリンクを持ち、断らない", async () => {
    const unavailable = { url: "https://github.com/acme/web/issues/12", content: { kind: "unavailable" }, excerpt: "" };
    expect(await first(doc("issue", "#12:受け入れ条件"))).toMatchObject(unavailable);
    expect(await first(doc("issue", "#12"), ghOf({ [ISSUE]: { title: "t", body: "", pull_request: {} } }))).toMatchObject(unavailable);
    const missing: CommandRunner = async () => await Promise.reject(Object.assign(new Error("gh"), { code: "ENOENT" }));
    expect(await first(doc("issue", "#12"), missing)).toMatchObject(unavailable);
  });

  it("ファイルは指した行を字下げのまま抜き出し、行が無ければ全部の行数を添えて断り、文字でないファイルは取れなかった印を持つ", async () => {
    await commit({ "a.ts": "if (a) {\n  b();\n  c();\n}\n", "b.bin": "\0\0" }, "足す");
    expect(await first(doc("file", "a.ts:2-3"))).toMatchObject({ excerpt: "  b();\n  c();", content: { kind: "file" } });
    expect(await first(doc("file", "a.ts:9"))).toEqual({ problems: ["evidence[0].ref: a.ts の指した行に中身がありません（全部で 4 行）。読ませる行を指してください"] });
    expect(await first(doc("file", "b.bin"))).toMatchObject({ content: { kind: "unavailable" } });
  });

  it("コミットは題と、変わるファイルと行数を持つ", async () => {
    const made = await commit({ "設計.md": "一\n二\n" }, "設計を足す\n\n本文");
    expect(await first(doc("commit", made))).toMatchObject({ content: { kind: "commit", title: "設計を足す", changes: { files: [{ path: "設計.md", additions: 2, deletions: 0 }], total: 1, additions: 2, deletions: 0 } } });
  });

  it("抜粋と題は、上限で切る前に伏せ字を通す", async () => {
    const found = await first(doc("issue", "#12"), ghOf({ [ISSUE]: { title: `鍵 ${SECRET}`, body: `${"長".repeat(RELAY_EXCERPT_MAX - 6)}${SECRET}` } }));
    expect(found).toMatchObject({ redacted: true });
    expect(JSON.stringify(found)).not.toContain("ghp_");
  });
});

describe("チケットの管理先が Redmine のリポジトリ（#2358）", () => {
  const ISSUE = "api repos/acme/tickets/issues/12";
  const REDMINE = [{ github_repo: "acme/tickets", primary: true }, ...REPOSITORIES.map((r) => ({ ...r, primary: false }))];
  const PULL = { title: "月で絞る", changedFiles: 0, additions: 0, deletions: 0, files: [], statusCheckRollup: [], latestReviews: [] };
  const NOT_GITHUB = { kind: "issue", url: null, content: { kind: "unavailable" }, excerpt: "" };
  const read = async (ref: string, gh: CommandRunner, repositories = REDMINE) => {
    const found = await documentsOf([doc("issue", ref)], documentResolver(repositories, NO_MOCK, { cloneOf: (repo) => join(root, repo.slice(repo.indexOf("/") + 1)), gh }));
    return "documents" in found ? found.documents[0] : found;
  };

  beforeAll(async () => {
    await mkdir(join(root, "tickets", ".ndf"), { recursive: true });
    await writeFile(join(root, "tickets", ".ndf", "project.json"), JSON.stringify({ issues: { primary: "redmine", redmine: { url: "https://redmine.example.com" } } }));
  });

  it.each(["#12", "#12:無い節", "acme/tickets#12", "Acme/tickets#12"])("%s は、同じ番号の GitHub の Issue の題・本文・見出し・リンクを出さず、断らない", async (ref) => {
    const gh = ghOf({ [ISSUE]: { title: "無関係な題", body: "## 無関係な見出し\n\n無関係な本文" }, "api repos/Acme/tickets/issues/12": { title: "無関係な題", body: "無関係な本文" } });
    const found = await read(ref, gh);
    expect(found).toMatchObject(NOT_GITHUB);
    expect(JSON.stringify(found)).not.toContain("無関係");
    expect(relayEvidence.safeParse(found).error).toBeUndefined();
  });

  it("gh で読めず PR と確かめられない番号も、GitHub へリンクしない", async () => {
    expect(await read("#12", ghOf({}))).toMatchObject(NOT_GITHUB);
  });

  it("プロジェクトの設定の写しが無くても、クローンの設定から見分ける", async () => {
    expect(await read("acme/tickets#12", ghOf({ [ISSUE]: { title: "無関係な題", body: "" } }), [])).toMatchObject(NOT_GITHUB);
  });

  it("Pull Request は、題・リンク・指した節の抜粋を今のまま読む", async () => {
    const gh = ghOf({ [ISSUE]: { title: "t", body: "## 変更\n\n絞り込みを足す", pull_request: {} }, "pr view 12 --repo acme/tickets": PULL });
    expect(await read("#12:変更", gh)).toMatchObject({ url: "https://github.com/acme/tickets/issues/12", content: { kind: "pull", title: "月で絞る" }, excerpt: "絞り込みを足す" });
  });

  it("同じセッションの、管理先が GitHub のリポジトリと、セッションに無いリポジトリの Issue は今のまま読む", async () => {
    const issue = { title: "絞り込み", body: "本文" };
    const gh = ghOf({ "api repos/acme/web/issues/12": issue, "api repos/other/tickets/issues/12": issue });
    for (const repo of ["acme/web", "other/tickets"]) expect(await read(`${repo}#12`, gh)).toMatchObject({ url: `https://github.com/${repo}/issues/12`, content: { kind: "issue", title: "絞り込み" }, excerpt: "本文" });
  });
});
