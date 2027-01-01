import { createHash } from "node:crypto";
import { type SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { localSessionCodec, type MachineRow, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { KMS_DIRECT_MAX_BYTES, SECRET_VALUE_MAX_BYTES, SESSION_SECRET_VALUES_MAX_BYTES } from "@nd-factory/contracts/rows/secrets";
import { userCodec } from "@nd-factory/contracts/rows/users";
import { readSecretsNotice } from "@nd-factory/contracts/secrets-notice";
import type { Id } from "@nd-factory/core/ids";
import { createOpeningKey } from "@nd-factory/core/sealed-code";
import { describe, expect, it } from "vitest";
import { queuesHeartbeat, sessionDocumentPlaces, sessionInstructions, sessionProjects, sessionReportsCreate, sessionSecretsWanted } from "../../src/modules/local/containers.ts";
import { readInputs } from "../../src/modules/local/inputs.ts";
import { sessionHandoffsCreate } from "../../src/modules/local/session-handoffs.ts";
import { deliverSecrets } from "../../src/modules/local/session-secrets.ts";
import { machineAuditItem } from "../../src/modules/machines/machine-auth.ts";
import { consultationDiffsCreate } from "../../src/modules/local/consultation-diffs.ts";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { human, id, INC, MCH, MCH2, MEMBER, OWNER, refusal, TEAM, uuid, world } from "./world.ts";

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
  const w = world({ github: app, encrypt: async (value) => ({ ciphertext: new Uint8Array(Buffer.from(value)), ...(Buffer.byteLength(value) > KMS_DIRECT_MAX_BYTES ? { envelope: "esdk" as const } : {}) }) });
  w.project(WORK, TEAM);
  w.table.seed("projects", writeRow(repositoryCodec, { schema_version: 1, version: 1, incarnation: INC, repo_id: id("repo", 0x20), project_id: WORK, github_repo: "acme/ndf-home", installation_id: 1001, primary: true, added_at: "2026-12-01T00:00:00.000Z", doc_branch: "notes" }));
  w.table.seed("users", writeRow(userCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, login_count: 1, display_name: "acme-dev", created_at: "2026-12-01T00:00:00.000Z", work_project_id: WORK }));
  const machine = (over: Partial<MachineRow> = {}) => w.machine(MCH, OWNER, { containers: "ready", runtime_version: "0.20.0", runtime_features: ["consultation", "consultation_diff", "mission"], ...over });
  machine();
  const start = (over: object = {}) => w.call(ME, "consultations.create", { project_id: WORK, machine_id: MCH, ...over });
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
  const machineOf = (machineId: typeof MCH, userId: typeof OWNER) => w.machine(machineId, userId, { containers: "ready" });
  return { ...w, machine, machineOf, start, instructions, report, running, diff, list };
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
        expect.objectContaining({ session_id: first, kind: "start", repository: "acme/ndf-home", branch: `mission/${first}`, consultation: { theme_id: expect.stringMatching(/^thm_/), web: true, mission: true } }),
        expect.objectContaining({ session_id: second, kind: "start", branch: `mission/${second}`, consultation: expect.objectContaining({ mission: true }) }),
      ]),
    );
    // セッションごとに別のテーマの ID を付ける（テーマの相談を、ほかのセッションが再開しない）
    const themes = sessions.map((s) => (s["consultation"] as { theme_id: string }).theme_id);
    expect(new Set(themes).size).toBe(2);
  });

  it("Web を使わない値の残る前のセッションも、再開すると Web を使える指示を渡す（#2415）", async () => {
    const at = setup();
    const session_id = `ses_${uuid(0x61)}` as Id<"ses">;
    at.session({ session_id, project_id: WORK, team_id: TEAM, repository: "acme/ndf-home", branch: `mission/${session_id}`, state: "stopped", consultation: { theme_id: `thm_${uuid(0x71)}`, web: false, mission: true } } as Partial<SessionContainerRow>);
    expect(await at.list()).toMatchObject([{ session_id, consultation: { web: false } }]);
    expect(await at.read(ME, "session_containers.resume", { machine_id: MCH, session_id })).toMatchObject({ ok: true });
    expect(await at.instructions()).toMatchObject([{ session_id, kind: "start", consultation: { web: true, mission: true } }]);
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
});

// アカウントのシークレットをすべて渡す（#2413。docs/nd-factory/detail/secrets.md の「ミッションのセッションへ渡す」）
describe("アカウントのシークレットをすべて渡す", () => {
  const FEATURES = ["consultation", "consultation_diff", "mission", "account_secrets"];
  const decrypt = async ({ ciphertext }: { ciphertext: Uint8Array }) => Buffer.from(ciphertext).toString("utf8");
  type Given = { name: string; value: string };

  const secretsSetup = () => {
    const at = setup();
    at.machine({ runtime_features: FEATURES });
    const machineRow = (machineId: string = MCH, userId: string = OWNER) => at.table.row("local", { pk: `USER#${userId}`, sk: `MACHINE#${machineId}` }) as unknown as MachineRow;
    const register = async (name: string, value: string, over: object = {}, who = ME) => {
      const made = await at.call(who, "secrets.create", { holder: "user", project_ids: [], name, kind: "env", delivery: "ask", description: "見本の用途", value, ...over });
      expect(made).toMatchObject({ ok: true });
      return made.item["secret_id"] as string;
    };
    const page = async (session: string, after: string | undefined, machine = machineRow()) => {
      const key = await createOpeningKey("session-secrets");
      const generation = at.table.rows("local").find((r) => r["session_id"] === session && r["generation"] !== undefined)!["generation"] as number;
      const delivered = await deliverSecrets(at.db, machine, { session_id: session as never, generation, public_key: key.publicKey, ...(after === undefined ? {} : { after: after as never }) }, at.now.ms, decrypt);
      return delivered.ok ? { ...delivered, secrets: JSON.parse(await key.open(delivered.sealed)) as Given[] } : { refusal: delivered.refusal };
    };
    // nd ランタイムと同じく、続きが無くなるまで受け取る
    const receive = async (session: string) => {
      const pages: Given[][] = [];
      let after: string | undefined;
      do {
        const got = await page(session, after);
        if ("refusal" in got) throw new Error(got.refusal);
        pages.push(got.secrets);
        after = got.nextAfter;
      } while (after !== undefined);
      return pages;
    };
    const names = async (session: string) => (await receive(session)).flat().map(({ name }) => name);
    const wanted = () => sessionSecretsWanted(at.db, { row: machineRow() }, at.now.ms);
    const start = async () => (await at.start()).item["session_id"] as string;
    const live = async () => {
      const session = await start();
      await at.report(session, { kind: "running", live_secrets: true });
      at.now.ms += 1000;
      return session;
    };
    const audit = (targetIds: Readonly<Record<string, unknown>>) => machineAuditItem(at, { userId: OWNER, machineId: MCH, requestId: "req-1", operation: "local_inputs.create", status: 200, reasons: [], outcome: "ok", targetIds });
    const placed = async (session: string, revision: number) => sessionReportsCreate(at.db, MCH, [{ session_id: session as never, generation: 1, kind: "secrets_placed", revision }], at.now.ms, undefined, { userId: OWNER, clock: at.clock, audit });
    const notices = async () => (await readInputs(at.db, MCH, at.now.ms)).map(({ answers }) => readSecretsNotice(answers[0] ?? "")?.names);
    const conversation = (session: string) =>
      at.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: session, session_id: "organizer-1", name: "", role: "organizer", started_at: new Date(at.now.ms).toISOString(), files: {}, next_seq: 1, expire_at: Math.floor(at.now.ms / 1000) + 86_400 }));
    return { ...at, machineRow, register, page, receive, names, wanted, begin: start, live, placed, notices, conversation };
  };

  it("65 件を登録して始めると、渡し方と渡すプロジェクトの設定に関わらず、分けて全部が渡る", async () => {
    const at = secretsSetup();
    const all = Array.from({ length: 65 }, (_, k) => `ACME_KEY_${k}`);
    for (const [k, name] of all.entries()) await at.register(name, `value-${k}`, { delivery: k % 2 === 0 ? "always" : "ask" });
    const session = await at.begin();
    expect((await at.instructions())[0]).toMatchObject({ session_id: session, secrets: true });
    const pages = await at.receive(session);
    expect(pages.map((given) => given.length)).toEqual([64, 1]);
    expect(new Map(pages.flat().map(({ name, value }) => [name, value]))).toEqual(new Map(all.map((name, k) => [name, `value-${k}`])));
    // 会話の始まりに AI が読む写しにも、全部の名前が載る
    const [project] = await sessionProjects(at.db, { machineId: MCH, userId: OWNER });
    expect(project?.project.secrets.map(({ name }) => name).sort()).toEqual([...all].sort());
    expect(project?.project).not.toHaveProperty("secrets_remaining");
  });

  it("写しに載る数（200 件）を超えたシークレットは、載せなかった残りの数を写しに付ける（#4026）", async () => {
    const at = secretsSetup();
    for (let k = 0; k < 202; k += 1) await at.register(`ACME_KEY_${k}`, `value-${k}`);
    await at.begin();
    const [project] = await sessionProjects(at.db, { machineId: MCH, userId: OWNER });
    expect(project?.project.secrets).toHaveLength(200);
    expect(project?.project.secrets_remaining).toBe(2);
  });

  it("1 回に届ける量（256 KiB）を超えても、どの回も上限に収めて分け、重なりも抜けも無く全部が渡る", async () => {
    const at = secretsSetup();
    const value = "x".repeat(SECRET_VALUE_MAX_BYTES);
    const all = Array.from({ length: 20 }, (_, k) => `ACME_BIG_${k}`);
    for (const name of all) await at.register(name, value);
    const pages = await at.receive(await at.begin());
    expect(pages.length).toBeGreaterThan(1);
    for (const given of pages) expect(given.reduce((sum, { value: v }) => sum + Buffer.byteLength(v), 0)).toBeLessThanOrEqual(SESSION_SECRET_VALUES_MAX_BYTES);
    expect(pages.flat().map(({ name }) => name).sort()).toEqual([...all].sort());
  });

  it("チームとプロジェクトのシークレットと、ほかの人のアカウントのものは現れない。ほかの人のマシンからは受け取れない", async () => {
    const at = secretsSetup();
    await at.register("ACME_MINE", "my-value-123");
    expect(await at.call(ME, "secrets.create", { holder: "project", project_id: WORK, name: "ACME_PROJECT", kind: "env", delivery: "always", description: "見本", value: "project-value-1" })).toMatchObject({ ok: true });
    await at.register("ACME_TEAM", "team-value-1", { holder: "team", team_id: TEAM, project_ids: [WORK], delivery: "always" });
    await at.register("ACME_HIS", "his-value-123", {}, human(MEMBER));
    const session = await at.begin();
    expect(await at.names(session)).toEqual(["ACME_MINE"]);
    at.machineOf(MCH2, MEMBER);
    expect(await at.page(session, undefined, at.machineRow(MCH2, MEMBER))).toEqual({ refusal: "not_starting" });
  });

  it("動いている間に足すと版を上げて届け、足した名前だけを会話へ知らせる。値の変更と削除も届け、会話には知らせない", async () => {
    const at = secretsSetup();
    const first = await at.register("ACME_FIRST", "first-value-1");
    const session = await at.live();
    at.conversation(session);
    // 始めたときの組と同じなら、届け直さない
    expect(await at.wanted()).toEqual([]);
    const added = await at.register("ACME_ADDED", "added-value-1");
    at.now.ms += 1000;
    expect(await at.wanted()).toEqual([{ session_id: session, generation: 1, revision: 1 }]);
    // 置くまでは同じ版を待たせる
    expect(await at.wanted()).toEqual([{ session_id: session, generation: 1, revision: 1 }]);
    expect(await at.names(session)).toEqual(["ACME_FIRST", "ACME_ADDED"]);
    expect(await at.placed(session, 1)).toEqual(["recorded"]);
    expect(await at.notices()).toEqual([["ACME_ADDED"]]);
    expect(await at.wanted()).toEqual([]);

    expect(await at.read(ME, "secrets.update", { holder: "user", secret_id: added, version: 1, value: "added-value-2" })).toMatchObject({ ok: true });
    at.now.ms += 1000;
    expect(await at.wanted()).toMatchObject([{ revision: 2 }]);
    expect((await at.receive(session)).flat()).toContainEqual({ name: "ACME_ADDED", kind: "env", value: "added-value-2" });
    await at.placed(session, 2);

    for (const [secret_id, version] of [[first, 1], [added, 2]] as const) expect(await at.read(ME, "secrets.delete", { holder: "user", secret_id, version })).toMatchObject({ ok: true });
    at.now.ms += 1000;
    expect(await at.wanted()).toMatchObject([{ revision: 3 }]);
    // すべて消えたら、空の組を届けて前の値を消す
    expect(await at.receive(session)).toEqual([[]]);
    await at.placed(session, 3);
    expect(await at.wanted()).toEqual([]);
    expect(await at.notices()).toEqual([["ACME_ADDED"]]);
    expect(JSON.stringify([at.table.rows("local"), at.table.rows("audit")])).not.toMatch(/(?:first|added)-value/);
  });

  it("動いている間に 64 件を超えて足すと、知らせに載せる名前は 64 件で切り、残りの数と全部を見る方法を文に添える（#3922）", async () => {
    const at = secretsSetup();
    const session = await at.live();
    at.conversation(session);
    const names = Array.from({ length: 67 }, (_, k) => `ACME_KEY_${k}`);
    for (const name of names) await at.register(name, "example-value");
    at.now.ms += 1000;
    expect(await at.wanted()).toHaveLength(1);
    expect(await at.placed(session, 1)).toEqual(["recorded"]);
    const [text] = (await readInputs(at.db, MCH, at.now.ms)).map(({ answers }) => answers[0]!);
    expect(text).toContain("ほかに 3 件のシークレットも追加されました。");
    expect(text).toContain("`nd-settings show`");
    expect((await at.notices())[0]).toHaveLength(64);
  });

  it("アカウントに 1 件も無くても始められる。席を外れたら、始める途中でも渡さない", async () => {
    const at = secretsSetup();
    const session = await at.begin();
    expect(await at.receive(session)).toEqual([[]]);
    await at.register("ACME_MINE", "my-value-123");
    await at.unseat(TEAM, OWNER);
    expect(await at.page(session, undefined)).toEqual({ refusal: "no_seat" });
  });

  it("再開で、チームのシークレットとクラウドの連携を選んで送ると断る。アカウントのものは、選ばなくても渡る", async () => {
    const at = secretsSetup();
    const mine = await at.register("ACME_MINE", "my-value-123");
    const team = await at.register("ACME_TEAM", "team-value-1", { holder: "team", team_id: TEAM, project_ids: [WORK] });
    const session = await at.live();
    await at.read(ME, "session_containers.stop", { machine_id: MCH, session_id: session });
    await at.report(session, { kind: "stopped" });
    const resume = (over: object) => at.read(ME, "session_containers.resume", { machine_id: MCH, session_id: session, ...over });
    expect(await resume({ secret_ids: [team] })).toEqual(refusal(409, "state_mismatch"));
    expect(await resume({ clouds: ["aws"] })).toEqual(refusal(409, "state_mismatch"));
    expect(await resume({ secret_ids: [mine] })).toMatchObject({ ok: true });
    expect(await at.names(session)).toEqual(["ACME_MINE"]);
  });

  it("受け取れない版の nd ランタイムでは、これまでの形で渡さずに始める。テーマの相談にも渡さない", async () => {
    const at = secretsSetup();
    await at.register("ACME_MINE", "my-value-123");
    const theme = (await at.start({ theme_id: `thm_${uuid(0xc1)}` })).item["session_id"] as string;
    expect((await at.instructions()).find((i) => i.session_id === theme)).not.toHaveProperty("secrets");
    at.machine({ runtime_features: FEATURES.filter((name) => name !== "account_secrets") });
    const session = await at.begin();
    expect((await at.instructions()).find((i) => i.session_id === session)).not.toHaveProperty("secrets");
    expect((await sessionProjects(at.db, { machineId: MCH, userId: OWNER })).map(({ project }) => project.secrets)).toEqual([[], []]);
    expect(await at.page(session, undefined)).toEqual({ refusal: "nothing_chosen" });
  });

  it("値は指示・行・操作の記録に出ない", async () => {
    const at = secretsSetup();
    await at.register("ACME_TOKEN", SECRET);
    const session = await at.live();
    await at.diff(session);
    // 値は暗号化して秘密の行にだけ置く（作り物の暗号化は、文字列でなくバイトの並びにする）。ほかの行・指示・応答には文字として現れない
    expect(at.table.rows("audit").length).toBeGreaterThan(0);
    const everything = JSON.stringify([at.table.rows("local"), at.table.rows("projects"), at.table.rows("users"), at.table.rows("audit"), at.table.rows("idempotency"), await at.instructions(), await at.list()]);
    expect(everything).not.toContain(SECRET);
  });
});

describe("開発のセッションと同じ操作（#2422）", () => {
  const AT = "2026-01-01T00:00:00.000Z";
  const FEATURES = ["consultation", "consultation_diff", "mission", "account_secrets", "continue_run", "repository_settings", "own_issues"];
  const queuedOf = (name: string, position: number) => ({ kind: "issue", repo: "ndf-home", github: "acme/ndf-home", name, result: "queued", reason: null, title: null, position, waits: [{ kind: "slot", issues: [] }] });
  const lostRun = { repo: "-", issue: 567, result: "lost", step: "merge", reason: null, pr: 9, usd: 1, started_at: null, updated_at: AT, steps: null };
  /** 動いているセッション 1 つと、届いたキュー。`theme` ならテーマの相談 */
  const begun = async ({ features = [...FEATURES, "mission_development"], theme = false }: { features?: string[]; theme?: boolean } = {}) => {
    const at = setup();
    at.machine({ runtime_features: features, runtime_version: "1.0.0" });
    const session = (await at.start(theme ? { theme_id: `thm_${uuid(0xc1)}` } : {})).item["session_id"] as Id<"ses">;
    await at.report(session, { kind: "running" });
    await queuesHeartbeat(at.db, MCH, [{ session_id: session, queue: { status_version: "1", state: "running", concurrency: 1, running: 0, items: [queuedOf("#11", 1), queuedOf("#12", 2)], runs: [lostRun], order: true } as never }], at.now.ms);
    const of = { machine_id: MCH, session_id: session };
    const refusals = async () => ({
      continueRun: await at.call(ME, "session_runs.continue", { ...of, issue: 567, updated_at: AT }, false),
      orderQueue: await at.call(ME, "session_queue_order.update", { ...of, repo: "ndf-home", names: ["#12", "#11"] }, false),
      pullSettings: await at.call(ME, "ndf_setting_pulls.create", { project_id: WORK, machine_id: MCH, place: session, changes: [{ key: "sample.limit", value: "1", expected: null }] }),
    });
    const owned = { machineId: MCH, userId: OWNER } as const;
    const isConsultation = async () => (await sessionProjects(at.db, owned))[0]?.project.consultation;
    const places = async () => (await sessionDocumentPlaces(at.db, owned, "https://nd.example.com")).map(({ session_id }) => session_id as string);
    const ownIssues = async () => await at.read(ME, "session_own_issues.get", of);
    return { ...at, session, refusals, isConsultation, places, ownIssues };
  };

  it("止まった実行の続き・順番待ちの並び順・計画に無い Issue を受け、共有文書の置き場と、計画に加えてよい写しを渡す", async () => {
    const at = await begun();
    expect(await at.isConsultation()).toBe(false);
    expect(await at.places()).toEqual([at.session]);
    // GitHub のアカウントをつないでいないだけで、無いセッションとしては断らない
    expect((await at.ownIssues()).item).toMatchObject({ problem: "not_linked" });
    const { continueRun, orderQueue, pullSettings } = await at.refusals();
    expect(continueRun).toMatchObject({ ok: true, item: { state: "running" } });
    expect(orderQueue).toMatchObject({ ok: true });
    // 設定の取り込みは、相談だからでなく、設定の一覧がまだ届いていないから断る
    expect(pullSettings).toMatchObject(refusal(409, "ndf_setting_not_read"));
    expect(await at.instructions()).toEqual([expect.objectContaining({ session_id: at.session, kind: "run", issue: 567 })]);
  });

  it("前の版の nd ランタイムのミッションのセッションでは、これまでの形のまま、更新が要ると断る", async () => {
    const at = await begun({ features: FEATURES });
    expect(await at.isConsultation()).toBe(true);
    expect(await at.places()).toEqual([]);
    for (const refused of Object.values(await at.refusals())) expect(refused).toMatchObject(refusal(409, "runtime_outdated"));
  });

  it("テーマの相談では、無いときと同じに断る", async () => {
    const at = await begun({ theme: true });
    expect(await at.isConsultation()).toBe(true);
    expect(await at.places()).toEqual([]);
    for (const refused of Object.values(await at.refusals())) expect(refused).toMatchObject(refusal(404, "not_found"));
  });

  it("引継ぎ文書の写しを受け、持ち主だけに一覧で返す。テーマの相談のものは受けない", async () => {
    const body = "# 引継ぎ\n\n続き\n";
    const send = async (at: Awaited<ReturnType<typeof begun>>) =>
      await sessionHandoffsCreate(at.db, MCH, { session_id: at.session, handoffs: [{ repository: "acme/ndf-home", name: "ndf-home", purpose: null, written_at: AT, body, sha256: createHash("sha256").update(body, "utf8").digest("hex") }], too_large: 0 } as never, at.now.ms);
    const at = await begun();
    expect(await send(at)).toEqual({ result: "recorded" });
    const listed = async (who: typeof ME) => (await at.read(who, "session_handoffs.list", { project_id: WORK, repository: "acme/ndf-home" })).items.map((item) => item["session_id"]);
    expect(await listed(ME)).toEqual([at.session]);
    expect(await listed(human(MEMBER))).toEqual([]);
    expect(await send(await begun({ theme: true }))).toEqual({ result: "closed" });
  });
});
