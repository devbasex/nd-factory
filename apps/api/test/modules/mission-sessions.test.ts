import { type SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { type MachineRow } from "@nd-factory/contracts/rows/local";
import { repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { userCodec } from "@nd-factory/contracts/rows/users";
import { describe, expect, it } from "vitest";
import { sessionInstructions, sessionReportsCreate } from "../../src/modules/local/containers.ts";
import { consultationDiffsCreate } from "../../src/modules/local/consultation-diffs.ts";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { human, id, INC, MCH, OWNER, refusal, TEAM, uuid, world } from "./world.ts";

// ミッションのセッション（#1596。docs/nd-factory/mission-work.md の「セッションとしてのミッションモード」）。「新しいセッション」でテーマを指さずに始め、
// 1 人がいくつでも持てる。セッションごとのブランチ mission/<セッションの ID> で進め、区切りのコミットは人の確定を待たずに push とマージを指示する

const WORK = id("prj", 0x20);
const ME = human(OWNER);
const COMMIT = "a".repeat(40);
const NEXT = "b".repeat(40);
const BASE = "c".repeat(40);
// 作り物の秘密の形の値。指示・行・記録のどこにも出ないことを見る
const SECRET = "ghp_" + "Z".repeat(36);

const setup = () => {
  const app = { contents: async () => ({ query: async () => ({ visibility: "PRIVATE" }) }) } as unknown as GithubApp;
  const w = world({ github: app, encrypt: async (value) => ({ ciphertext: new Uint8Array(Buffer.from(value)) }) });
  w.project(WORK, TEAM);
  w.table.seed("projects", writeRow(repositoryCodec, { schema_version: 1, version: 1, incarnation: INC, repo_id: id("repo", 0x20), project_id: WORK, github_repo: "acme/ndf-home", installation_id: 1001, primary: true, added_at: "2026-12-01T00:00:00.000Z", doc_branch: "notes" }));
  w.table.seed("users", writeRow(userCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, login_count: 1, display_name: "acme-dev", created_at: "2026-12-01T00:00:00.000Z", work_project_id: WORK }));
  const machine = (over: Partial<MachineRow> = {}) => w.machine(MCH, OWNER, { containers: "ready", runtime_version: "0.20.0", runtime_features: ["consultation", "consultation_diff", "mission"], ...over });
  machine();
  const start = (over: object = {}) => w.call(ME, "consultations.create", { project_id: WORK, machine_id: MCH, web: false, ...over });
  const machineRow = () => w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` }) as unknown as MachineRow;
  const instructions = async () => (await sessionInstructions(w.db, machineRow(), { withTeams: false, withSecrets: true, withConsultations: true, withRuns: true, withClis: false, withMaterials: false, nowMs: w.now.ms })).instructions;
  const report = async (session_id: string, over: object) => {
    const { generation } = (await instructions()).find((i) => i.session_id === session_id)!;
    return sessionReportsCreate(w.db, MCH, [{ session_id, generation, ...over } as SessionReport], w.now.ms);
  };
  const running = async (): Promise<string> => {
    const session = (await start()).item["session_id"] as string;
    await report(session, { kind: "running" });
    return session;
  };
  const diff = (session_id: string, commit = COMMIT) => consultationDiffsCreate(w.db, machineRow(), { session_id, diff: { commit, base: BASE, behind: false, complete: true, files: [{ path: "themes/a/theme.md", change: "modified", patch: "@@ -1 +1,2 @@\n # a\n+- 決めた\n" }] } }, w.now.ms);
  const list = async () => (await w.read(ME, "session_containers.list", {})).items;
  return { ...w, machine, start, instructions, report, running, diff, list };
};

describe("ミッションのセッションを始める", () => {
  it("テーマを指さずに始めると、いつも新しいセッションを作り、セッションごとのブランチで始める指示を渡す", async () => {
    const at = setup();
    const first = (await at.start()).item["session_id"] as string;
    const second = (await at.start()).item["session_id"] as string;
    expect(first).not.toBe(second);
    const sessions = await at.list();
    expect(sessions).toHaveLength(2);
    // 文書を読むブランチ（notes）でなく、セッションのブランチ
    expect(await at.instructions()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ session_id: first, kind: "start", repository: "acme/ndf-home", branch: `mission/${first}`, consultation: { theme_id: expect.stringMatching(/^thm_/), web: false, mission: true } }),
        expect.objectContaining({ session_id: second, kind: "start", branch: `mission/${second}`, consultation: expect.objectContaining({ mission: true }) }),
      ]),
    );
    // セッションごとに別のテーマの ID を付ける（テーマの相談を、ほかのセッションが再開しない）
    const themes = sessions.map((s) => (s["consultation"] as { theme_id: string }).theme_id);
    expect(new Set(themes).size).toBe(2);
  });

  it("決めた名前で始める。決めなければ、リポジトリの名前と始めた時刻", async () => {
    const at = setup();
    await at.start({ name: "来期の方針" });
    await at.start();
    const names = (await at.list()).map((s) => s["name"] as string);
    expect(names).toContain("来期の方針");
    expect(names.find((n) => n !== "来期の方針")).toMatch(/^ndf-home /);
  });

  it("ミッションのセッションを扱えない版のマシンでは始めない", async () => {
    const at = setup();
    at.machine({ runtime_features: ["consultation", "consultation_diff"] });
    expect(await at.start()).toEqual(refusal(409, "runtime_outdated"));
    expect(await at.list()).toEqual([]);
  });

  it("ndf-home のリポジトリでないプロジェクトは、無いときと同じに断る", async () => {
    expect(await setup().start({ project_id: id("prj", 0x21) })).toEqual(refusal(404, "not_found"));
  });
});

describe("区切りのコミットのマージ", () => {
  it("AI が直に push する版の nd ランタイムには、差分が届いても push を指示しない（#2420）", async () => {
    const at = setup();
    at.machine({ runtime_features: ["consultation", "consultation_diff", "mission", "direct_github"] });
    const session = await at.running();
    expect(await at.diff(session)).toBe("recorded");
    expect(await at.instructions()).toEqual([]);
  });

  it("前の版の nd ランタイムには、新しいコミットの差分が届くと、人の確定を待たずに push とマージを指示する。同じコミットは 2 回出さない", async () => {
    const at = setup();
    const session = await at.running();
    expect(await at.diff(session)).toBe("recorded");
    expect((await at.instructions()).find((i) => i.session_id === session)).toMatchObject({ kind: "push", branch: `mission/${session}`, consultation: { mission: true }, commit: COMMIT, base: BASE });
    await at.report(session, { kind: "pushed" });
    expect((await at.list())[0]).toMatchObject({ consultation: { push: { commit: COMMIT, state: "pushed" } } });
    // 同じコミットの差分がまた届いても、指示しない
    await at.diff(session);
    expect((await at.instructions()).filter((i) => i.session_id === session)).toEqual([]);
    // 次の区切りのコミットで、また指示する
    await at.diff(session, NEXT);
    expect((await at.instructions()).find((i) => i.session_id === session)).toMatchObject({ kind: "push", commit: NEXT });
  });

  it("ぶつかって止まったコミットは、もう一度出さず、既定のブランチを取り込んだ次のコミットで出す", async () => {
    const at = setup();
    const session = await at.running();
    await at.diff(session);
    await at.report(session, { kind: "failed", problem: { code: "push_conflict", text: "" } });
    expect((await at.list())[0]).toMatchObject({ consultation: { push: { commit: COMMIT, state: "failed", problem: { code: "push_conflict" } } } });
    await at.diff(session);
    expect((await at.instructions()).filter((i) => i.session_id === session)).toEqual([]);
    await at.diff(session, NEXT);
    expect((await at.instructions()).find((i) => i.session_id === session)).toMatchObject({ kind: "push", commit: NEXT });
  });

  it("テーマの相談では、差分が届いても push を指示しない（人が差分を読んで確かめる）", async () => {
    const at = setup();
    const session = (await at.start({ theme_id: `thm_${uuid(0xc1)}` })).item["session_id"] as string;
    await at.report(session, { kind: "running" });
    await at.diff(session);
    expect((await at.instructions()).filter((i) => i.session_id === session)).toEqual([]);
  });

  it("ndf-home のプロジェクトにいつも渡すシークレットがあっても、ミッションのセッションには渡さず、値は指示・行・操作の記録に出ない", async () => {
    const at = setup();
    const made = await at.call(ME, "secrets.create", { holder: "project", project_id: WORK, name: "ACME_TOKEN", kind: "env", delivery: "always", description: "見本", value: SECRET });
    expect(made).toMatchObject({ ok: true });
    const session = (await at.start()).item["session_id"] as string;
    const [instruction] = await at.instructions();
    expect(instruction).not.toHaveProperty("secrets");
    await at.report(session, { kind: "running" });
    await at.diff(session);
    expect((await at.instructions())[0]).not.toHaveProperty("secrets");
    // 値は暗号化して秘密の行にだけ置く（作り物の暗号化は、文字列でなくバイトの並びにする）。ほかの行・指示・応答には文字として現れない
    expect(at.table.rows("audit").length).toBeGreaterThan(0);
    const everything = JSON.stringify([at.table.rows("local"), at.table.rows("projects"), at.table.rows("users"), at.table.rows("audit"), at.table.rows("idempotency"), await at.instructions(), await at.list()]);
    expect(everything).not.toContain(SECRET);
  });
});
