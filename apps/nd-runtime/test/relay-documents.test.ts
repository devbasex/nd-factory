import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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

const resolver = () => documentResolver(REPOSITORIES, { cloneOf: (repo) => join(root, repo.slice(repo.indexOf("/") + 1)) });
const doc = (kind: string, ref: string) => ({ kind, ref, title: "タイトル", note: "何が書いてあるか" });

describe("読む資料の指す先を確かめてリンクにする", () => {
  it("サブリポジトリのファイルは、クローンの既定のブランチのコミットの SHA で指すリンクにし、行も添える", async () => {
    expect(await documentsOf([doc("file", "acme/plugins:docs/design.md:3")], resolver())).toEqual({
      documents: [{ kind: "file", ref: "acme/plugins:docs/design.md:3", title: "タイトル", command: null, note: "何が書いてあるか", url: `https://github.com/acme/plugins/blob/${sha}/docs/design.md#L3`, excerpt: "", clipped: false, redacted: false }],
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
        `evidence[0].ref: docs/generated.md は acme/web の既定のブランチ（${git(join(root, "web"), "rev-parse", "HEAD").slice(0, 7)}）にありません。実在するファイルを指すか、そのファイルを持つ PR を指してください`,
        "evidence[1].ref: コミット abcdef1 は acme/web にありません。push 済みのコミットを指してください",
        "evidence[2].ref: other/repo はこのセッションのリポジトリでないので、あるかを確かめられません。このセッションのリポジトリを指すか、Issue か PR を指してください",
      ],
    });
  });

  it("プロジェクトの設定の写しが無く、メインリポジトリが分からなければ、owner/name を付けるよう断る", async () => {
    expect(await documentsOf([doc("issue", "#12")], documentResolver([]))).toEqual({ problems: ["evidence[0].ref: メインリポジトリが分からないので、owner/name を付けてください"] });
  });
});
