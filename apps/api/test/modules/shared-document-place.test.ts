import { writeRow } from "@nd-factory/contracts/row-codec";
import { githubInstallationCodec } from "@nd-factory/contracts/rows/projects";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { delegation, human, INC, issue, MCH, MEMBER, OTHER_PRJ, OTHER_TEAM, OUTSIDER, OWNER, PRJ, refusal, TEAM, world } from "./world.ts";

// 共有文書の置き場を決める（docs/nd-factory/detail/users-and-teams.md の「共有文書の置き場」）。振り分け・認可・本物のハンドラーを、偽の表と偽の GitHub の上で動かす

const AT = "2026-12-01T00:00:00.000Z";
const SHARED = "acme/Shared";
const PROJECT_KEY = { pk: `PROJECT#${PRJ}`, sk: "PROJECT" };

function setup() {
  const repositories = [SHARED, "acme/open", "acme/Notes", "acme/Web"].map((name, k) => ({ repository_id: 2001 + k, name, private: name !== "acme/open" }));
  const github = {
    installation: async () => ({ account: "acme", state: "active", repositories }),
    openIssues: async (_id: number, repository: string) => ({ issues: repository === "acme/Web" || repository === SHARED ? [issue(1)] : [], next: null }),
  } as Partial<GithubApp> as GithubApp;
  const w = world({ github });
  const link = (team_id: string, user_id: string) =>
    w.table.seed("projects", writeRow(githubInstallationCodec, { schema_version: 1, version: 1, incarnation: INC, team_id, user_id, installation_id: 1001, repository_ids: repositories.map((r) => r.repository_id), linked_at: AT }));
  link(TEAM, OWNER);
  const version = () => Number(w.table.row("projects", PROJECT_KEY)?.["version"]);
  const place = (github_repo: string | null, who = human(OWNER), over: object = {}) => w.read(who, "shared_document_places.update", { project_id: PRJ, github_repo, version: version(), ...over });
  const placed = async (who = human(OWNER), project_id: string = PRJ) => (await w.read(who, "projects.get", { project_id })).item["shared_document_repository"];
  // OWNER が、ndf-home のリポジトリ（acme/Notes）を登録する
  const registerWork = async (github_repo = "acme/Notes") => {
    const team = (await w.call(human(OWNER), "teams.create", { name: "ndf-home", solo: true })).item["team_id"] as Id<"team">;
    link(team, OWNER);
    return w.call(human(OWNER), "work_repositories.create", { team_id: team, github_repo });
  };
  return { ...w, link, version, place, placed, registerWork };
}

describe("共有文書の置き場（#860）", () => {
  it("持ち主が private のリポジトリを決め、外せる。メンバーは読めるだけ", async () => {
    const w = setup();
    expect(await w.placed()).toBeNull();
    expect(await w.place("ACME/shared")).toMatchObject({ ok: true, item: { project_id: PRJ, version: 2 } });
    expect(await w.placed(human(MEMBER))).toBe(SHARED);
    expect(await w.place(null)).toMatchObject({ ok: true });
    expect(await w.placed()).toBeNull();
    expect(w.table.row("projects", PROJECT_KEY)).not.toHaveProperty("shared_documents");
  });

  it("private と確かめられないもの・許していないもの・プロジェクトに登録したものは、理由を返して決めない", async () => {
    const w = setup();
    expect(await w.place("acme/open")).toEqual(refusal(409, "repository_not_private"));
    expect(await w.place("acme/unknown")).toEqual(refusal(409, "repository_not_allowed"));
    expect(await w.place("acme/web")).toEqual(refusal(409, "repository_in_project"));
    expect(await w.placed()).toBeNull();
  });

  it("ndf-home のリポジトリは置き場にできず、置き場は ndf-home のリポジトリにできない", async () => {
    const w = setup();
    expect(await w.registerWork()).toMatchObject({ ok: true });
    expect(await w.place("acme/notes")).toEqual(refusal(409, "repository_is_work"));

    const other = setup();
    expect(await other.place(SHARED)).toMatchObject({ ok: true });
    expect(await other.registerWork(SHARED)).toEqual(refusal(409, "repository_is_document_place"));
  });

  it("委任は、プロジェクトを変えられるものでも、決めることも外すこともできない。メンバーと席の無い人もできない", async () => {
    const w = setup();
    await w.place(SHARED);
    for (const github_repo of [SHARED, null]) {
      expect(await w.place(github_repo, delegation(OWNER))).toMatchObject({ status: 403, reason: "human_only" });
      expect(await w.place(github_repo, human(MEMBER))).toEqual(refusal(403, "role_insufficient"));
      expect(await w.place(github_repo, human(OUTSIDER))).toEqual(refusal(404, "not_found"));
    }
    expect(await w.placed()).toBe(SHARED);
  });

  it("古い版の要求は断る", async () => {
    const w = setup();
    await w.place(SHARED);
    expect(await w.place(null, human(OWNER), { version: 1 })).toEqual(refusal(409, "version_mismatch"));
  });

  it("プロジェクトを別のチームへ移すと、空に戻る。移しを始めただけでは変わらない", async () => {
    const w = setup();
    w.seat(OTHER_TEAM, OWNER, "member");
    await w.place(SHARED);
    const transfer = await w.call(human(OWNER), "project_transfers.create", { project_id: PRJ, to_team_id: OTHER_TEAM, version: w.version() });
    expect(await w.placed()).toBe(SHARED);
    expect(await w.read(human(OUTSIDER), "project_transfers.accept", { transfer_id: transfer.item["transfer_id"], team_id: OTHER_TEAM, version: w.version() })).toMatchObject({ ok: true });
    expect(await w.placed(human(OUTSIDER))).toBeNull();
    expect(w.table.row("projects", PROJECT_KEY)).not.toHaveProperty("shared_documents");
  });

  it("置き場は、Issue の候補にも、セッションを始めるリポジトリにも出ず、プロジェクトへ登録もできない", async () => {
    const w = setup();
    await w.place(SHARED);
    const names = async (operation: string, field: string) => (await w.read(human(OWNER), operation, { project_id: PRJ })).items.map((r) => r[field]);
    expect(await names("issue_candidates.list", "repository")).toEqual(["acme/Web"]);
    expect(await w.read(human(OWNER), "issue_candidates.list", { project_id: PRJ, repository: SHARED })).toEqual(refusal(409, "repo_not_in_project"));
    // 新しいセッションのダイアログは、登録したリポジトリの一覧だけを候補にする
    expect(await names("repositories.list", "github_repo")).not.toContain(SHARED);
    w.machine(MCH, OWNER, { containers: "ready" });
    const start = (repository: string) => w.call(human(OWNER), "session_containers.create", { project_id: PRJ, machine_id: MCH, repository });
    expect(await start(SHARED)).toEqual(refusal(409, "repo_not_in_project"));
    expect(await start("acme/Web")).toMatchObject({ ok: true });

    expect(await w.call(human(OWNER), "repositories.add", { project_id: PRJ, github_repo: SHARED })).toEqual(refusal(409, "repository_is_document_place"));
    expect(await w.call(human(OWNER), "projects.create", { team_id: TEAM, name: "acme", primary_repository: "acme/open", sub_repositories: [SHARED] })).toEqual(refusal(409, "repository_is_document_place"));
  });

  it("プロジェクトの一覧は、見えるプロジェクトの置き場を返す（#1064）", async () => {
    const w = setup();
    await w.place(SHARED);
    expect((await w.read(human(OWNER), "projects.list", {})).items).toMatchObject([{ project_id: PRJ, shared_document_repository: SHARED }]);
  });

  it("見えないチームの置き場と同じリポジトリも登録でき、その有無を知らせない", async () => {
    const w = setup();
    w.project(OTHER_PRJ, OTHER_TEAM, { shared_documents: { github_repo: SHARED, installation_id: 1001 } });
    expect((await w.read(human(OWNER), "projects.list", {})).items.map((p) => p["shared_document_repository"])).toEqual([null]);
    expect(await w.call(human(OWNER), "repositories.add", { project_id: PRJ, github_repo: SHARED })).toMatchObject({ ok: true });
  });
});
