import { createHash } from "node:crypto";
import { approvalCodec, openApprovalCodec } from "@nd-factory/contracts/rows/decisions";
import { destinationCodec, noticeCodec } from "@nd-factory/contracts/rows/notices";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { githubInstallationCodec } from "@nd-factory/contracts/rows/projects";
import { localSessionCodec } from "@nd-factory/contracts/rows/local";
import { invitationCodec } from "@nd-factory/contracts/rows/teams";
import { loginCodec } from "@nd-factory/contracts/rows/users";
import type { HandlerContext } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { handoverDigest } from "@nd-factory/core/handover-check";
import { describe, expect, it } from "vitest";
import { deliverNotice } from "../../src/modules/notices/deliver.ts";
import { type Message, noticeText } from "../../src/modules/notices/text.ts";
import { type GithubApp, GithubContentsError } from "../../src/modules/projects/github-app.ts";
import { usersGetHandler } from "../../src/modules/users/profile.ts";
import { consultationDiffsCreate } from "../../src/modules/local/consultation-diffs.ts";
import { settingsBackupGet, settingsBackupUpdate, settingsBackupWanted } from "../../src/modules/local/settings-backups.ts";
import { delegation, human, INC, MCH, MEMBER, OUTSIDER, OWNER, PRJ, refusal, SES, TEAM, uuid, world } from "./world.ts";

// ndf-home のリポジトリの登録とテーマの読み出し（docs/nd-factory/detail/work-repository.md）。振り分け・認可・本物のハンドラーを、偽の表と偽の GitHub の上で動かす

const COMMIT = "a".repeat(40);
const AT = "2026-12-01T00:00:00.000Z";
const NOTES = "acme/notes";
const oidOf = (text: string) => createHash("sha1").update(text).digest("hex");
const thm = (n: number) => `thm_${uuid(n)}`;

type Visibility = "private" | "internal" | "public" | undefined;
type Fake = { files: Record<string, string>; visibility: Visibility; dates: Record<string, string>; empty?: boolean; readers?: number; unreachable?: boolean };

const theme = (n: number, name: string, over = "") => `---\nid: ${thm(n)}\nstatus: active\n---\n# ${name}\n${over}`;

function fakeGithub(fake: Fake): GithubApp {
  const repositories = () => ["acme/Notes", "acme/web", "acme/open", "acme/plans"].map((name, k) => ({ repository_id: 2001 + k, name, private: (k === 0 ? fake.visibility : k === 2 ? "public" : "private") === "private" }));
  return {
    installation: async () => {
      if (fake.unreachable === true) throw new Error("GitHub に届かない");
      return { account: "acme", state: "active", repositories: repositories() };
    },
    contents: async () => ({
      query: async (selection: string, _params = "", variables: Record<string, string> = {}) => {
        if (selection === "visibility") return { visibility: fake.visibility?.toUpperCase() };
        if (selection.startsWith("head:")) return { head: fake.empty === true ? null : { name: "main", target: { oid: COMMIT, committedDate: AT, tree: { oid: "root" } } } };
        if (selection.startsWith("at:")) return { at: Object.fromEntries(Object.entries(variables).map(([k, folder]) => [k, { nodes: folder in fake.dates ? [{ committedDate: fake.dates[folder] }] : [] }])) };
        const texts = new Map(Object.values(fake.files).map((text) => [oidOf(text), text]));
        return Object.fromEntries([...selection.matchAll(/(b\d+): object\(oid: "([0-9a-f]+)"\)/g)].map(([, name, oid]) => [name, { text: texts.get(oid!), isTruncated: false }]));
      },
      get: async (path: string) => {
        if (path.startsWith("/collaborators")) {
          if (fake.readers === undefined) throw new GithubContentsError("access");
          return Array.from({ length: fake.readers }, () => ({})) as never;
        }
        return { truncated: false, tree: Object.entries(fake.files).map(([path, text]) => ({ path, type: "blob", sha: oidOf(text), size: text.length })) };
      },
    }),
  } as Partial<GithubApp> as GithubApp;
}

const FILES: Record<string, string> = {
  "support/theme.md": theme(1, "問い合わせを減らす", "\n## ねらい\n提案に時間を使う。\n\n## 決めたことと理由\n- 2026-12-02 返事の下書きは AI\n  - 理由: 影響が大きい\n- 2026-12-01 古い決定\n\n## メモ\n手で書いた節\n\n## 次に考えること\nどの種類から\n始めるか\n\n[調べたこと](../research/market%20size.md)\n"),
  "support/survey.md": "# 分け方\n",
  "support/data.csv": "a,b",
  "support/inner/theme.md": theme(2, "内側のテーマ"),
  "support/inner/plan.md": "# 内側の計画\n",
  "research/market size.md": "# 市場の大きさ\n",
  "research/README.md": "# 調べもの\n",
  "copy/theme.md": theme(2, "写したテーマ").replace("active", "done"),
  "broken/theme.md": "ただのメモ",
};

async function setup(over: Partial<Fake> = {}) {
  const fake: Fake = { files: FILES, visibility: "private", dates: { support: "2026-12-05T00:00:00Z", "support/inner": "2026-12-06T00:00:00Z", copy: "2026-12-04T00:00:00Z" }, ...over };
  const w = world({ github: fakeGithub(fake) });
  const me = human(OWNER);
  const link = (team_id: string, user_id: string) => w.table.seed("projects", writeRow(githubInstallationCodec, { schema_version: 1, version: 1, incarnation: INC, team_id, user_id, installation_id: 1001, repository_ids: [2001, 2002, 2003, 2004], linked_at: AT }));
  const created = await w.call(me, "teams.create", { name: "ndf-home", solo: true });
  const team = created.item["team_id"] as Id<"team">;
  link(team, OWNER);
  link(TEAM, OWNER);
  const register = (github_repo = NOTES, team_id = team) => w.call(me, "work_repositories.create", { team_id, github_repo });
  return { w, me, fake, team, link, register };
}

async function registered(over: Partial<Fake> = {}) {
  const s = await setup(over);
  const project = (await s.register()).item["project_id"] as Id<"prj">;
  return { ...s, project };
}

describe("ndf-home のリポジトリの登録", () => {
  it("1 人だけのチームへ、リポジトリの全部を文書の置き場にして登録する", async () => {
    const { w, me, team, project } = await registered();
    expect((await w.read(me, "projects.list", {})).items).toContainEqual({ project_id: project, team_id: team, name: "Notes", shared_document_repository: null });
    expect((await w.read(me, "repositories.list", { project_id: project })).items).toMatchObject([{ github_repo: "acme/Notes", primary: true, doc_paths: ["."] }]);
    // プロジェクトではないので、.ndf/ の用意は残さない
    expect(w.table.rows("local").filter((row) => row["prepare"] === true)).toEqual([]);
    expect((await w.read(me, "teams.list", {})).items).toContainEqual({ team_id: team, name: "ndf-home", my_role: "owner", solo: true });
  });

  it.each(["public", "internal", undefined] as const)("GitHub で %s のリポジトリは、理由を返して登録しない（I38）", async (visibility) => {
    const { w, me, register } = await setup({ visibility });
    expect(await register()).toEqual(refusal(409, "repository_not_private"));
    expect((await w.read(me, "projects.list", {})).items.map((p) => p["project_id"])).toEqual([PRJ]);
  });

  it("GitHub に確かめられなければ登録しない（I38）", async () => {
    const { w, me, register } = await setup({ unreachable: true });
    expect((await register()).ok).not.toBe(true);
    expect((await w.read(me, "projects.list", {})).items).toHaveLength(1);
  });

  it("ふつうのチームには登録できない", async () => {
    const { register } = await setup();
    expect(await register(NOTES, TEAM)).toEqual(refusal(409, "team_not_solo"));
  });

  it("結んでいないリポジトリと、チームのプロジェクトにあるリポジトリは登録できない", async () => {
    const { register } = await setup();
    expect(await register("acme/unknown")).toEqual(refusal(409, "repository_not_allowed"));
    expect(await register("acme/web")).toEqual(refusal(409, "repository_in_project"));
  });

  it("1 人に 1 つだけで、並んだ登録も片方だけが通る", async () => {
    const { w, me, team, register, link } = await setup();
    const second = (await w.call(me, "teams.create", { name: "ndf-home", solo: true })).item["team_id"] as Id<"team">;
    link(second, OWNER);
    const results = await Promise.all([register(NOTES, team), register(NOTES, second)]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect((await w.read(me, "projects.list", {})).items).toHaveLength(2);
    expect(await register()).toEqual(refusal(409, "work_repository_exists"));
  });

  it("アーカイブすると、同じチームへ登録し直せる", async () => {
    const { w, me, project, register } = await registered();
    expect((await w.read(me, "projects.archive", { project_id: project, version: 1 })).ok).toBe(true);
    expect((await w.read(me, "themes.list", { project_id: project })).ok).toBe(false);
    expect((await register()).ok).toBe(true);
  });

  it("GitHub で読める人の数を返し、数えられなければ null を返す", async () => {
    const { w, me, team, fake } = await setup({ readers: 3 });
    const list = async () => (await w.read(me, "github_installations.list", { team_id: team, readers_of: NOTES })).items[0];
    expect(await list()).toMatchObject({ private_repositories: ["acme/Notes", "acme/web", "acme/plans"], readers: 3 });
    delete fake.readers;
    expect(await list()).toMatchObject({ readers: null });
  });
});

const primaryOf = async (w: Awaited<ReturnType<typeof setup>>["w"], project_id: string) => (await w.read(human(OWNER), "repositories.list", { project_id })).items[0]!;

describe("ndf-home の登録の解除", () => {
  const removing = async (over: Partial<Fake> = {}) => {
    const s = await registered(over);
    const repo_id = String((await primaryOf(s.w, s.project))["repo_id"]);
    return { ...s, repo_id, remove: (who: Parameters<typeof s.w.read>[0] = s.me) => s.w.read(who, "work_repositories.delete", { project_id: s.project, repo_id }) };
  };
  const mission = { theme_id: thm(1), web: false, mission: true } as const;

  it.each([["同じ", NOTES], ["別の", "acme/plans"]])("解除すると登録の前に戻り、%sリポジトリを登録できる", async (_which, next) => {
    const { w, me, project, remove, register } = await removing();
    expect(await remove()).toEqual({ ok: true, item: { project_id: project } });
    expect((await w.read(me, "themes.list", { project_id: project })).ok).toBe(false);
    expect((await w.read(me, "projects.list", {})).items.map((p) => p["project_id"])).toEqual([PRJ]);
    expect((await register(next)).ok).toBe(true);
  });

  it("操作の記録に、解除したリポジトリの ID を残す", async () => {
    const { w, repo_id, project, remove } = await removing();
    await remove();
    const audits = w.table.rows("audit").filter((r) => r["operation"] === "work_repositories.delete");
    expect(audits.some((r) => [project, repo_id].every((id) => (r["target_ids"] as string[]).includes(id)))).toBe(true);
  });

  it.each([
    ["running", null, false],
    ["preparing", "image", false],
    ["stopping", "stop", false],
    ["failed", "stop", false],
    ["failed", "access", true],
    ["stopped", null, true],
  ] as const)("セッションが %s（段階 %s）なら、解除できるかは %s", async (state, step, ok) => {
    const { w, team, project, remove } = await removing();
    w.session({ project_id: project, team_id: team, repository: "acme/Notes", state, step, consultation: mission });
    const result = await remove();
    if (ok) expect(result.ok).toBe(true);
    else expect(result).toEqual(refusal(409, "sessions_not_stopped"));
  });

  it("本人のほかには、ndf-home の無いときと同じに答え、解除しない（I36）", async () => {
    const { w, me, project, remove } = await removing();
    for (const who of [human(MEMBER), human(OUTSIDER)]) expect(await remove(who)).toEqual(refusal(404, "not_found"));
    const named = { ...delegation(OWNER), scope: { projectIds: [project], operations: "manage" } } as ReturnType<typeof delegation>;
    for (const who of [delegation(OWNER), named]) expect((await remove(who)).ok).not.toBe(true);
    expect((await w.read(me, "themes.list", { project_id: project })).ok).toBe(true);
  });

  it("ndf-home でないプロジェクトと、今の登録と違うリポジトリの ID は断る", async () => {
    const { w, me, project, repo_id } = await removing();
    expect(await w.read(me, "work_repositories.delete", { project_id: PRJ, repo_id })).toEqual(refusal(404, "not_found"));
    expect(await w.read(me, "work_repositories.delete", { project_id: project, repo_id: `repo_${uuid(0x99)}` })).toEqual(refusal(404, "not_found"));
  });

  it("解除の後も、本人は前のセッションの会話を読め、再開は理由を返して断る。登録し直しても同じ", async () => {
    const { w, me, team, project, remove, register } = await removing();
    const session_id = `ses_${uuid(0x63)}` as const;
    w.session({ session_id, project_id: project, team_id: team, repository: "acme/Notes", state: "stopped", consultation: mission });
    w.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: session_id, session_id: "organizer-1", name: "main", role: "organizer", started_at: AT, files: {}, next_seq: 1, expire_at: 2_000_000_000 }));
    await remove();
    await register();
    expect((await w.read(me, "local_messages.list", { machine_id: MCH, container_id: session_id, session_id: "organizer-1" })).ok).toBe(true);
    expect(await w.read(me, "session_containers.resume", { machine_id: MCH, session_id })).toEqual(refusal(409, "work_repository_removed"));
  });

  it("解除の後も、ndf-home のセッションを委任に見せない（I36）", async () => {
    const { w, me, team, project, remove } = await removing();
    w.session({ session_id: `ses_${uuid(0x64)}`, project_id: project, team_id: team, repository: "acme/Notes", state: "stopped" });
    await remove();
    const agent = { ...delegation(OWNER), scope: { projectIds: [PRJ], operations: "read", localMachines: true } } as ReturnType<typeof delegation>;
    expect((await w.read(agent, "session_containers.list", {})).items).toEqual([]);
    expect((await w.read(me, "session_containers.list", {})).items).toHaveLength(1);
  });
});

describe("別のリポジトリへの変更", () => {
  const PLANS = "acme/plans";
  const changing = async (over: Partial<Fake> = {}) => {
    const s = await registered(over);
    const repo_id = String((await primaryOf(s.w, s.project))["repo_id"]);
    const change = (github_repo = PLANS, who: Parameters<typeof s.w.read>[0] = s.me) => s.w.read(who, "work_repositories.update", { project_id: s.project, repo_id, github_repo });
    const homeOf = async () => (await s.w.read(s.me, "projects.list", {})).items.map((p) => p["project_id"]).filter((id) => id !== PRJ);
    return { ...s, repo_id, change, homeOf };
  };
  const mission = { theme_id: thm(1), web: false, mission: true } as const;

  it("指す先が新しいリポジトリになり、前のリポジトリの行は変わらない。元のリポジトリにも戻せる", async () => {
    const { w, me, team, project, change, homeOf } = await changing();
    const before = w.table.rows("projects").filter((r) => r["pk"] === `PROJECT#${project}` && String(r["sk"]).startsWith("REPO#"));
    const result = await change();
    const next = String(result.item["project_id"]);
    expect(await homeOf()).toEqual([next]);
    expect(await primaryOf(w, next)).toMatchObject({ github_repo: PLANS, primary: true, doc_paths: ["."] });
    expect((await w.read(me, "themes.list", { project_id: next })).items[0]).toMatchObject({ project_id: next, repository: PLANS });
    expect((await w.read(me, "themes.list", { project_id: project })).ok).toBe(false);
    expect((await w.read(me, "teams.list", {})).items.filter((t) => t["solo"] === true)).toHaveLength(1);
    expect(w.table.rows("projects").filter((r) => r["pk"] === `PROJECT#${project}` && String(r["sk"]).startsWith("REPO#"))).toEqual(before);
    const back = await w.read(me, "work_repositories.update", { project_id: next, repo_id: result.item["new_repo_id"], github_repo: NOTES });
    expect(back.ok).toBe(true);
    expect((await w.read(me, "projects.list", {})).items).toContainEqual(expect.objectContaining({ project_id: back.item["project_id"], team_id: team, name: "Notes" }));
  });

  it("次に始めるミッションのセッションは、新しいリポジトリを使い、前の ndf-home では始められない", async () => {
    const { w, me, project, change } = await changing();
    const next = String((await change()).item["project_id"]);
    w.machine(MCH, OWNER, { containers: "ready", runtime_version: "0.20.0", runtime_features: ["consultation", "consultation_diff", "mission"] });
    const start = (project_id: string) => w.call(me, "consultations.create", { machine_id: MCH, project_id, web: false });
    expect(await start(project)).toEqual(refusal(404, "not_found"));
    const started = await start(next);
    expect(started.ok).toBe(true);
    expect(w.table.rows("local").filter((r) => r["consultation"] !== undefined).map((r) => [r["project_id"], r["repository"]])).toEqual([[next, PLANS]]);
  });

  it("設定の控えは、新しいリポジトリへまだ書いていないところからやり直し、前のリポジトリには書かせない", async () => {
    const { w, fake, change } = await changing();
    const github = fakeGithub(fake);
    const machine = { machine_id: MCH, user_id: OWNER };
    const repositoryToWrite = async () => {
      expect(await settingsBackupWanted(w.db, machine, w.now.ms)).toBe(true);
      return (await settingsBackupGet(github, w.db, machine, w.now.ms)).backup;
    };
    const before = await repositoryToWrite();
    await settingsBackupUpdate(w.db, machine, { digest: before!.digest, outcome: { state: "written", commit: COMMIT, pull_number: 7 } }, w.now.ms);
    await change();
    expect([before?.repository, await repositoryToWrite()]).toEqual(["acme/Notes", expect.objectContaining({ repository: PLANS, commit: null })]);
  });

  it("操作の記録に、前と後のリポジトリの ID を残す", async () => {
    const { w, repo_id, change } = await changing();
    const { item } = await change();
    const audits = w.table.rows("audit").filter((r) => r["operation"] === "work_repositories.update");
    expect(audits.some((r) => [repo_id, item["new_repo_id"]].every((id) => (r["target_ids"] as unknown[]).includes(id)))).toBe(true);
  });

  it.each([
    ["acme/unknown", "repository_not_allowed"],
    ["acme/open", "repository_not_private"],
    ["acme/web", "repository_in_project"],
    [NOTES, "repository_in_project"],
  ])("%s への変更は、登録と同じ理由 %s で断り、今の登録を残す", async (github_repo, reason) => {
    const { project, change, register, homeOf } = await changing();
    expect(await change(github_repo)).toEqual(refusal(409, reason));
    expect(await homeOf()).toEqual([project]);
    // 今の登録が無ければ、登録も同じ理由で断る（今の ndf-home は登録の側では断る理由が無い）
    if (github_repo !== NOTES) {
      const fresh = await setup();
      expect(await fresh.register(github_repo)).toEqual(refusal(409, reason));
    }
    expect(await register(github_repo)).toEqual(refusal(409, "work_repository_exists"));
  });

  it("共有文書の置き場にしているリポジトリへは、登録と同じ理由で変えない", async () => {
    const s = await changing();
    const place = (w: typeof s.w) => {
      const row = w.table.rows("projects").find((r) => r["pk"] === `PROJECT#${PRJ}` && r["sk"] === "PROJECT")!;
      w.table.seed("projects", { ...row, shared_documents: { github_repo: PLANS, installation_id: 1001 } });
    };
    place(s.w);
    expect(await s.change()).toEqual(refusal(409, "repository_is_document_place"));
    const fresh = await setup();
    place(fresh.w);
    expect(await fresh.register(PLANS)).toEqual(refusal(409, "repository_is_document_place"));
  });

  it("GitHub に確かめられなければ変えない（I38）", async () => {
    const { fake, project, change, homeOf } = await changing();
    fake.unreachable = true;
    expect((await change()).ok).not.toBe(true);
    expect(await homeOf()).toEqual([project]);
  });

  it("GitHub で名前を変えた今のリポジトリも、登録されているものとして断る", async () => {
    const { w, project, change, homeOf } = await changing();
    const row = w.table.rows("projects").find((r) => r["pk"] === `PROJECT#${project}` && String(r["sk"]).startsWith("REPO#"))!;
    w.table.seed("projects", { ...row, github_repo: "acme/old-name" });
    expect(await change(NOTES)).toEqual(refusal(409, "repository_in_project"));
    expect(await homeOf()).toEqual([project]);
  });

  it.each([
    ["running", null, false],
    ["preparing", "image", false],
    ["stopping", "stop", false],
    ["failed", "stop", false],
    ["stopped", null, true],
  ] as const)("セッションが %s（段階 %s）なら、変えられるかは %s", async (state, step, ok) => {
    const { w, team, project, change, homeOf } = await changing();
    w.session({ project_id: project, team_id: team, repository: "acme/Notes", state, step, consultation: mission });
    const result = await change();
    if (ok) expect(result.ok).toBe(true);
    else {
      expect(result).toEqual(refusal(409, "sessions_not_stopped"));
      expect(await homeOf()).toEqual([project]);
    }
  });

  it("本人のほかには、ndf-home の無いときと同じに答え、変えない（I36）", async () => {
    const { project, change, homeOf } = await changing();
    for (const who of [human(MEMBER), human(OUTSIDER)]) expect(await change(PLANS, who)).toEqual(refusal(404, "not_found"));
    const named = { ...delegation(OWNER), scope: { projectIds: [project], operations: "manage" } } as ReturnType<typeof delegation>;
    for (const who of [delegation(OWNER), named]) expect((await change(PLANS, who)).ok).not.toBe(true);
    expect(await homeOf()).toEqual([project]);
  });

  it("ndf-home でないプロジェクトと、今の登録と違うリポジトリの ID は断る", async () => {
    const { w, me, project, repo_id } = await changing();
    for (const target of [{ project_id: PRJ, repo_id }, { project_id: project, repo_id: `repo_${uuid(0x99)}` }]) expect(await w.read(me, "work_repositories.update", { ...target, github_repo: PLANS })).toEqual(refusal(404, "not_found"));
  });

  it("並んだ変更は片方だけが通り、ndf-home は 1 つのまま", async () => {
    const { change, homeOf } = await changing();
    const results = await Promise.all([change(), change()]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(await homeOf()).toHaveLength(1);
  });

  it("前のセッションの会話は読め、再開は理由を返して断る", async () => {
    const { w, me, team, project, change } = await changing();
    const session_id = `ses_${uuid(0x65)}` as const;
    w.session({ session_id, project_id: project, team_id: team, repository: "acme/Notes", state: "stopped", consultation: mission });
    w.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: session_id, session_id: "organizer-1", name: "main", role: "organizer", started_at: AT, files: {}, next_seq: 1, expire_at: 2_000_000_000 }));
    await change();
    expect((await w.read(me, "local_messages.list", { machine_id: MCH, container_id: session_id, session_id: "organizer-1" })).ok).toBe(true);
    expect(await w.read(me, "session_containers.resume", { machine_id: MCH, session_id })).toEqual(refusal(409, "work_repository_removed"));
  });
});

describe("1 人だけのチーム（I37）", () => {
  it("招待を作れず、招待の行があっても受けられない", async () => {
    const { w, me, team } = await setup();
    expect(await w.call(me, "invitations.create", { team_id: team, email: "ops@example.com", role: "member" })).toEqual(refusal(409, "team_solo"));
    const invitation_id = `inv_${uuid(0x70)}`;
    w.table.seed("teams", writeRow(invitationCodec, { schema_version: 1, version: 1, incarnation: INC, invitation_id, team_id: team, email: "ops@example.com", role: "member", created_by: OWNER, created_at: AT, expires_at: "2027-01-01T00:00:00.000Z" }));
    w.table.seed("users", writeRow(loginCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: MEMBER, idp: "google", subject: "acme", cognito_sub: `sub-${MEMBER}`, bound_auth_time: AT, linked_at: AT, account_label: "ops@example.com", email_verified: true }));
    expect(await w.call(human(MEMBER), "invitations.accept", { team_id: team, invitation_id })).toEqual(refusal(404, "not_found"));
    expect((await w.read(me, "seats.list", { team_id: team })).items).toHaveLength(1);
  });

  it("プロジェクトを出すことも、受け入れることもできない", async () => {
    const { w, me, team, project } = await registered();
    expect(await w.call(me, "project_transfers.create", { project_id: project, to_team_id: TEAM, version: 1 })).toEqual(refusal(409, "team_solo"));
    expect(await w.call(me, "project_transfers.create", { project_id: PRJ, to_team_id: team, version: 1 })).toEqual(refusal(409, "team_solo"));
    expect(await w.read(me, "project_transfers.accept", { transfer_id: `trf_${uuid(1)}`, team_id: team, version: 1 })).toEqual(refusal(409, "team_solo"));
  });

  it("印は、名前を変えても残る", async () => {
    const { w, me, team } = await setup();
    await w.read(me, "teams.update", { team_id: team, name: "考えごと", version: 1 });
    expect((await w.read(me, "teams.get", { team_id: team })).item).toMatchObject({ name: "考えごと", solo: true });
  });
});

describe("本人のほかに見せない（I36）", () => {
  const strangers = [
    ["同じ別のチームのメンバー", human(MEMBER)],
    ["席の無い人", human(OUTSIDER)],
    // 登録の前に選べたプロジェクトの全部を選んだ委任。ndf-home のリポジトリのプロジェクトは、名指しで選ばなければ入らない
    ["このプロジェクトを選んでいない、本人の委任", delegation(OWNER)],
  ] as const;

  it.each(strangers)("%s には、どの出口でも 404 か、載らない一覧だけを返す", async (_who, who) => {
    const { w, team, project } = await registered();
    const opened = { project_id: project, repository: NOTES, commit: COMMIT };
    const refused: [string, object][] = [
      ["themes.list", { project_id: project }],
      ["themes.get", { project_id: project, theme_id: thm(1) }],
      ["documents.list", { project_id: project, repository: NOTES }],
      ["documents.get", { ...opened, path: "support/survey.md" }],
      ["documents.search", { ...opened, query: "分け方" }],
      ["projects.get", { project_id: project }],
      ["repositories.list", { project_id: project }],
      ["issue_candidates.list", { project_id: project }],
      ["github_installations.list", { team_id: team, readers_of: NOTES }],
      ...(who.kind === "human" ? ([["teams.get", { team_id: team }], ["seats.list", { team_id: team }]] as [string, object][]) : []),
    ];
    for (const [operation, item] of refused) expect([operation, await w.read(who, operation, item)]).toEqual([operation, refusal(404, "not_found")]);
    for (const operation of ["projects.list", "approvals.list", ...(who.kind === "human" ? ["teams.list"] : [])]) {
      expect(JSON.stringify(await w.read(who, operation, {}))).not.toMatch(new RegExp(`${project}|${team}|notes|ndf-home`, "i"));
    }
  });

  // 手元のマシンの出口。委任は「自分の手元のマシン」も選んだもの
  const local = strangers.map(([name, who]) => [name, who.kind === "delegation" ? { ...who, scope: { ...who.scope, localMachines: true } } : who] as const);
  it.each(local)("%s には、相談と、ndf-home のリポジトリのほかのセッションを見せず、始めさせない", async (_who, who) => {
    const { w, me, team, project } = await registered();
    const consulting = `ses_${uuid(0x61)}` as const;
    const plain = `ses_${uuid(0x62)}` as const;
    for (const session_id of [consulting, plain]) {
      w.session({ session_id, project_id: project, team_id: team, repository: "acme/Notes", ...(session_id === consulting ? { consultation: { theme_id: thm(1), web: true, materials: [PRJ] } } : {}) });
      w.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: session_id, session_id: "organizer-1", name: "main", role: "organizer", started_at: AT, files: {}, next_seq: 1, expire_at: 2_000_000_000 }));
      const at = { machine_id: MCH, container_id: session_id, session_id: "organizer-1" };
      for (const operation of ["local_messages.list", "local_inputs.list"]) expect([operation, await w.read(who, operation, at)]).toEqual([operation, refusal(404, "not_found")]);
      expect((await w.read(who, "session_queues.list", { machine_id: MCH, session_id })).items).toEqual([]);
      // 書く前の差分（#819）。本人には見える差分があっても、ほかには空を返す
      if (session_id === consulting) {
        await consultationDiffsCreate(w.db, { machine_id: MCH }, { session_id, diff: { commit: COMMIT, base: null, behind: false, complete: true, files: [{ path: "support/theme.md", change: "added", patch: "@@ -0,0 +1 @@\n+# 問い合わせ\n" }] } }, w.now.ms);
        expect((await w.read(me, "consultation_diffs.list", { machine_id: MCH, session_id })).items).toHaveLength(1);
      }
      expect((await w.read(who, "consultation_diffs.list", { machine_id: MCH, session_id })).items).toEqual([]);
      expect((await w.read(who, "consultations.push", { machine_id: MCH, session_id, commit: COMMIT })).ok).not.toBe(true);
      // 説明の資料にする（#823）。資料の案を頼む文は相談の会話へ送るので、ほかの人も委任も、本人の相談の会話へ頼めない
      const askBrief = { ...at, question_id: null, answers: ["お客様に向けた説明の資料の案を作成してください"] };
      expect((await w.call(who, "local_inputs.create", askBrief)).ok).not.toBe(true);
      expect((await w.call(me, "local_inputs.create", askBrief)).ok).toBe(true);
      // 既存のプロジェクトへ伝える（#821）。ほかの人も委任も、本人の相談から渡せない
      const texts = { issues: [{ title: "請求の問い合わせ", body: "返事の下書きを AI が作る。" }], mvv: null };
      expect((await w.call(who, "consultations.hand", { machine_id: MCH, session_id, project_id: PRJ, repository: "acme/Web", private: true, texts, read: handoverDigest({ repository: "acme/Web", private: true, texts }) })).ok).not.toBe(true);
    }
    for (const operation of ["session_containers.list", "local_sessions.list"]) {
      expect((await w.read(who, operation, {})).items).toEqual([]);
      expect((await w.read(me, operation, {})).items).toHaveLength(2);
    }
    // 相談に選んだ材料（#820）は本人にだけ見え、材料のプロジェクトのチームの人にも、選ばれたことを出さない
    expect(JSON.stringify((await w.read(me, "session_containers.list", {})).items)).toContain(PRJ);
    expect(JSON.stringify(await w.read(who, "session_containers.list", {}))).not.toContain(PRJ);
    expect((await w.call(who, "consultations.create", { project_id: project, theme_id: thm(1), machine_id: MCH, web: true })).ok).not.toBe(true);
  });

  it("本人がこのプロジェクトを名指しで選んだ委任には見せる", async () => {
    const { w, project } = await registered();
    const named = { ...delegation(OWNER), scope: { projectIds: [project], operations: "read" } } as ReturnType<typeof delegation>;
    expect((await w.read(named, "themes.list", { project_id: project })).ok).toBe(true);
  });

  it("本人も、ndf-home のリポジトリでないプロジェクトをテーマとして読めない", async () => {
    const { w, me } = await registered();
    expect(await w.read(me, "themes.list", { project_id: PRJ })).toEqual(refusal(404, "not_found"));
  });

  it("本人が、ほかのプロジェクトへ足すのを断る", async () => {
    const { w, me } = await registered();
    expect(await w.call(me, "repositories.add", { project_id: PRJ, github_repo: NOTES })).toEqual(refusal(409, "repository_is_work"));
    expect(await w.call(me, "projects.create", { team_id: TEAM, name: "acme", primary_repository: "acme/open", sub_repositories: [NOTES] })).toEqual(refusal(409, "repository_is_work"));
  });

  it("自分の利用者の読み出しは、人にだけプロジェクトを返す", async () => {
    const { w, me, project } = await registered();
    w.table.seed("users", writeRow(loginCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, idp: "google", subject: "acme", cognito_sub: `sub-${OWNER}`, bound_auth_time: AT, linked_at: AT, email_verified: true }));
    const self = async (principal: typeof me) => (await usersGetHandler({} as never)({}, { db: w.db, principal } as HandlerContext)).result;
    expect(await self(me)).toMatchObject({ item: { work_project_id: project } });
    expect(await self(delegation(OWNER))).not.toHaveProperty("item.work_project_id");
  });

  it.each([true, false])("詳しい内容を出すかが %s の通知先でも、依頼の題と名前と Issue の題を載せない", async (show_details) => {
    const { w, project } = await registered();
    const notice = writeRow(noticeCodec, { schema_version: 1, version: 1, incarnation: INC, notice_id: `ntc_${uuid(1)}`, user_id: OWNER, project_id: project, kind: "approval", target_id: `apr_${uuid(1)}`, occurred_at: w.clock.iso(), issue_numbers: [12], issue_title: "秘密の題", deliveries: {}, expire_at: 2_000_000_000 } as never);
    w.table.seed("notices", notice);
    w.table.seed("notices", writeRow(destinationCodec, { schema_version: 1, version: 1, incarnation: INC, destination_id: `dst_${uuid(1)}`, user_id: OWNER, kind: "slack", secret_name: "acme/notify/1", fingerprint: "f".repeat(64), last4: "abcd", state: "active", show_details, created_at: AT } as never));
    // 今も待っている依頼（PR の無い質問）
    const origin = { owner_id: OWNER, machine_id: MCH, container_id: SES, repository: NOTES };
    w.table.seed("decisions", writeRow(approvalCodec, { schema_version: 1, version: 1, incarnation: INC, approval_id: `apr_${uuid(1)}`, project_id: project, gate: "requirement", title: "秘密の依頼の題", headline: "秘密の要約", material_digest: "a".repeat(64), state: "waiting", waiting_since: w.clock.iso(), origin } as never));
    w.table.seed("decisions", writeRow(openApprovalCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: SES, digest: "a".repeat(64), approval_id: `apr_${uuid(1)}`, project_id: project } as never));
    const sent: string[] = [];
    const send = async (to: { show_details?: boolean }, message: Message) => (sent.push(Object.values(noticeText(message, "ja", to as never)).join("\n")), "sent" as const);
    await deliverNotice({ db: w.db, github: null, clock: w.clock, log: w.log, send: send as never, flags: { isOn: async () => true }, webOrigin: "https://app.example.com" }, { pk: String(notice["pk"]), sk: String(notice["sk"]) });
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toMatch(/Notes|秘密の/);
    expect(sent[0]).toContain("開くと、内容を読んで答えられます。");
    // 詳しい内容を出す通知先があれば、番号も除く
    expect(sent[0]?.includes("#12")).toBe(!show_details);
  });
});

describe("テーマの一覧", () => {
  it("theme.md のあるフォルダを、最後のコミットの新しい順に並べ、一番上の決定と次に考えることを返す", async () => {
    const { w, me, project } = await registered();
    const [set] = (await w.read(me, "themes.list", { project_id: project })).items;
    expect(set).toMatchObject({ project_id: project, repository: "acme/Notes", private: true, commit: COMMIT, themes_omitted: 0, folders_omitted: 0 });
    expect(set!["themes"]).toEqual([
      { theme_id: thm(2), name: "内側のテーマ", status: "active", path: "support/inner/theme.md", latest_decision: null, next: null, updated_at: "2026-12-06T00:00:00.000Z", problem: "id_duplicated" },
      { theme_id: thm(1), name: "問い合わせを減らす", status: "active", path: "support/theme.md", latest_decision: "2026-12-02 返事の下書きは AI", next: "どの種類から 始めるか", updated_at: "2026-12-05T00:00:00.000Z", problem: null },
      { theme_id: thm(2), name: "写したテーマ", status: "done", path: "copy/theme.md", latest_decision: null, next: null, updated_at: "2026-12-04T00:00:00.000Z", problem: null },
      { theme_id: null, name: "broken", status: "active", path: "broken/theme.md", latest_decision: null, next: null, updated_at: null, problem: "id_missing" },
    ]);
  });

  it("theme.md の無いフォルダは、テーマにしていないフォルダに出し、README を最初に開く", async () => {
    const { w, me, project } = await registered();
    expect((await w.read(me, "themes.list", { project_id: project })).items[0]!["folders"]).toEqual([{ path: "research", documents: 2, first: "research/README.md" }]);
  });

  it("開発への移行の記録のフォルダは、Markdown があっても、テーマにしていないフォルダに出さない", async () => {
    const files = { "developments/2026-01-02-sample/withheld.md": "# 渡さないもの\n", "developments/2026-01-02-sample/files/docs/requirements.md": "# 要求\n", "developments-notes/memo.md": "# メモ\n" };
    const { w, me, project } = await registered({ files });
    expect((await w.read(me, "themes.list", { project_id: project })).items[0]!["folders"]).toEqual([{ path: "developments-notes", documents: 1, first: "developments-notes/memo.md" }]);
  });

  it("100 件を超えたテーマは、出していない件数を返す", async () => {
    const files = Object.fromEntries(Array.from({ length: 103 }, (_, n) => [`t${String(n).padStart(3, "0")}/theme.md`, theme(n + 1, `テーマ ${n}`)]));
    const { w, me, project } = await registered({ files });
    const [set] = (await w.read(me, "themes.list", { project_id: project })).items;
    expect(set!["themes"]).toHaveLength(100);
    expect(set).toMatchObject({ themes_omitted: 3, folders: [] });
  });

  it("コミットの無いリポジトリは空の一覧を返し、登録の後に公開したことも返す", async () => {
    const { w, me, project, fake } = await registered({ empty: true });
    fake.visibility = "public";
    expect((await w.read(me, "themes.list", { project_id: project })).items).toEqual([{ project_id: project, repository: "acme/Notes", private: false, commit: null, themes: [], themes_omitted: 0, folders: [], folders_omitted: 0, truncated: false }]);
  });
});

describe("テーマ 1 件", () => {
  it("決まった節と知らない節を書いた順に返し、文書は、下の別のテーマの中を除き、リンクの先を含める", async () => {
    const { w, me, project } = await registered();
    const { item } = await w.read(me, "themes.get", { project_id: project, theme_id: thm(1) });
    expect((item["sections"] as { kind: string | null; heading: string }[]).map((s) => [s.kind, s.heading])).toEqual([["aim", "ねらい"], ["decisions", "決めたことと理由"], [null, "メモ"], ["next", "次に考えること"]]);
    expect(item["sections"]).toContainEqual({ kind: null, heading: "メモ", body: "手で書いた節" });
    expect(item["documents"]).toEqual([
      { path: "research/market size.md", title: "市場の大きさ", format: "markdown" },
      { path: "support/survey.md", title: "分け方", format: "markdown" },
    ]);
  });

  it("ID が重なれば、パスの順で先のものを開く", async () => {
    const { w, me, project } = await registered();
    expect((await w.read(me, "themes.get", { project_id: project, theme_id: thm(2) })).item).toMatchObject({ name: "写したテーマ", path: "copy/theme.md" });
  });

  it("無い ID は 404", async () => {
    const { w, me, project } = await registered();
    expect(await w.read(me, "themes.get", { project_id: project, theme_id: thm(99) })).toEqual(refusal(404, "not_found"));
  });
});
