import { writeRow } from "@nd-factory/contracts/row-codec";
import { githubInstallationCodec } from "@nd-factory/contracts/rows/projects";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { isWorkRepositoryPrivate } from "../../src/modules/local/consultations.ts";
import { type GithubApp, GithubContentsError } from "../../src/modules/projects/github-app.ts";
import { human, INC, OWNER, refusal, TEAM, world } from "./world.ts";

// ndf-home を作る・つなぐ（docs/nd-factory/mission-work.md の「専用のリポジトリ」、#1595）。印のある ndf-home は新しく作らずにつなぎ、
// 印の無い同じ名前のリポジトリには書き込まない。GitHub で名前を変えても、数の ID から今の名前を引いて使い続ける。偽の表と偽の GitHub の上で動かす

const AT = "2026-12-20T00:00:00.000Z";
const MARK = JSON.stringify({ kind: "ndf-home", version: 1, id: "01935b4e-7c2a-7d10-8f3e-00000000c001", created: "2026-12-20" });

// リポジトリ 1 つ。files は根のファイルの名前と中身（コミットが無ければ null）
type Repo = { id: number; name: string; visibility: "private" | "public"; files: Record<string, string> | null; unreadable?: boolean };

function fakeGithub(repos: Repo[], asked: string[] = []): GithubApp {
  const byName = (name: string) => repos.find((r) => r.name.toLowerCase() === name.toLowerCase());
  return {
    installation: async () => ({ account: "example-user", state: "active", repositories: repos.map((r) => ({ repository_id: r.id, name: r.name, private: r.visibility === "private" })) }),
    contents: async (_installation: number, name: string) => {
      asked.push(name);
      const repo = byName(name);
      if (repo === undefined || repo.unreadable === true) throw new GithubContentsError("access");
      return {
        query: async (selection: string) => {
          if (selection === "visibility") return { visibility: repo.visibility.toUpperCase() };
          if (selection.startsWith("head:")) return { head: null };
          // ndf_homes.list の 1 回の読み出し（根のファイルの名前と印と公開の範囲）
          const files = repo.files;
          const marker = files?.["ndf-home.json"];
          return {
            visibility: repo.visibility.toUpperCase(),
            home: files === null ? null : { target: { tree: { entries: Object.keys(files).map((n) => ({ name: n })) }, marker: marker === undefined ? null : { object: { text: marker } } } },
          };
        },
        get: async () => ({ truncated: false, tree: [] }),
      };
    },
  } as Partial<GithubApp> as GithubApp;
}

async function setup(repos: Repo[]) {
  const asked: string[] = [];
  const w = world({ github: fakeGithub(repos, asked) });
  const me = human(OWNER);
  const team = (await w.call(me, "teams.create", { name: "ndf-home", solo: true })).item["team_id"] as Id<"team">;
  w.table.seed("projects", writeRow(githubInstallationCodec, { schema_version: 1, version: 1, incarnation: INC, team_id: team, user_id: OWNER, installation_id: 1001, repository_ids: repos.map((r) => r.id), linked_at: AT }));
  const list = async () => await w.read(me, "ndf_homes.list", { team_id: team });
  return { w, me, team, list, asked };
}

describe("ndf_homes.list", () => {
  it("ndf-home の名前のリポジトリだけを、印・中身の有無・公開の範囲とともに返す", async () => {
    const { list } = await setup([
      { id: 2001, name: "example-user/ndf-home", visibility: "private", files: { "ndf-home.json": MARK, themes: "" } },
      { id: 2002, name: "example-user/ndf-home-2", visibility: "private", files: { "README.md": "# x", ".gitignore": "" } },
      { id: 2003, name: "example-user/ndf-home-3", visibility: "private", files: null },
      { id: 2004, name: "example-user/ndf-home-4", visibility: "public", files: { "ndf-home.json": JSON.stringify({ kind: "ndf-home", version: 9, id: "01935b4e-7c2a-7d10-8f3e-00000000c002", created: "2026-12-20" }) } },
      { id: 2005, name: "example-user/web", visibility: "private", files: { "ndf-home.json": MARK } },
    ]);
    expect((await list()).items).toEqual([
      { github_repo: "example-user/ndf-home", mark: "current", empty: false, private: true },
      { github_repo: "example-user/ndf-home-2", mark: "none", empty: true, private: true },
      { github_repo: "example-user/ndf-home-3", mark: "none", empty: true, private: true },
      { github_repo: "example-user/ndf-home-4", mark: "newer", empty: false, private: false },
    ]);
  });

  it("印の無い、中身のある同じ名前のリポジトリは、印の無い中身のあるものとして返す。形の違う印も印と認めない", async () => {
    const { list } = await setup([
      { id: 2001, name: "example-user/ndf-home", visibility: "private", files: { "notes.md": "# メモ" } },
      { id: 2002, name: "example-user/ndf-home-2", visibility: "private", files: { "ndf-home.json": '{"kind":"ndf-home","version":1,"token":"example-secret-value"}' } },
    ]);
    expect((await list()).items).toEqual([
      { github_repo: "example-user/ndf-home", mark: "none", empty: false, private: true },
      { github_repo: "example-user/ndf-home-2", mark: "invalid", empty: false, private: true },
    ]);
  });

  it("App から読めないリポジトリは、つながない側（印の無い、中身のある、private と分からないもの）として返す", async () => {
    const { list } = await setup([{ id: 2001, name: "example-user/ndf-home", visibility: "private", files: {}, unreadable: true }]);
    expect((await list()).items).toEqual([{ github_repo: "example-user/ndf-home", mark: "none", empty: false, private: false }]);
  });

  it("ふつうのチームには答えない", async () => {
    const { w, me } = await setup([{ id: 2001, name: "example-user/ndf-home", visibility: "private", files: null }]);
    expect(await w.read(me, "ndf_homes.list", { team_id: TEAM })).toEqual(refusal(409, "team_not_solo"));
  });

  it("答えに印の ID も中身のファイルの名前も載せない", async () => {
    const { list } = await setup([{ id: 2001, name: "example-user/ndf-home", visibility: "private", files: { "ndf-home.json": MARK, "secret-plan.md": "" } }]);
    const text = JSON.stringify(await list());
    expect(text).not.toContain("00000000c001");
    expect(text).not.toContain("secret-plan");
  });
});

describe("GitHub で名前を変えても使い続ける", () => {
  it("登録で数の ID を控え、名前を変えた後も、テーマの一覧と公開の範囲の確かめを今の名前で行う", async () => {
    const repos: Repo[] = [{ id: 2001, name: "example-user/ndf-home", visibility: "private", files: { "ndf-home.json": MARK } }];
    const { w, me, team, asked } = await setup(repos);
    const project = (await w.call(me, "work_repositories.create", { team_id: team, github_repo: "example-user/ndf-home" })).item["project_id"] as Id<"prj">;
    expect(w.table.rows("projects").find((row) => row["project_id"] === project && String(row["sk"]).startsWith("REPO#"))).toMatchObject({ github_repo: "example-user/ndf-home", github_id: 2001 });

    repos[0]!.name = "example-user/ideas";
    asked.length = 0;
    expect((await w.read(me, "themes.list", { project_id: project })).items).toMatchObject([{ repository: "example-user/ideas", private: true }]);
    expect(await isWorkRepositoryPrivate(fakeGithub(repos), w.db, OWNER, project)).toBe(true);
    expect(asked).toEqual(["example-user/ideas"]);

    // 名前を変えた後に private でなくなれば、今の名前で確かめて、設定の控えを渡さない（I38）
    repos[0]!.visibility = "public";
    expect(await isWorkRepositoryPrivate(fakeGithub(repos), w.db, OWNER, project)).toBe(false);
  });
});
