import { type SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { type MachineRow, sessionQueueCodec, type SessionQueueRow } from "@nd-factory/contracts/rows/local";
import { repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { userCodec } from "@nd-factory/contracts/rows/users";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { sessionInstructions, sessionReportsCreate } from "../../src/modules/local/containers.ts";
import { retentionOf } from "../../src/modules/local/consultations.ts";
import { consultationDiffsCreate } from "../../src/modules/local/consultation-diffs.ts";
import type { ImageStore } from "../../src/modules/local/input-images.ts";
import { messagesCreate } from "../../src/modules/local/accept.ts";
import { buildSessionWrites, buildStatusWrites } from "../../src/modules/local/rows.ts";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { createHash } from "node:crypto";
import { human, id, INC, MCH, MCH2, OTHER_PRJ, OWNER, PRJ, refusal, SES, TEAM, uuid, world } from "./world.ts";

// ndf-home のリポジトリの相談（docs/nd-factory/mission-work.md の「相談のコンテナ」）

const WORK = id("prj", 0x20);
const THEME = `thm_${uuid(0xc1)}`;
const COMMIT = "a".repeat(40);
const BASE = "c".repeat(40);
const ME = human(OWNER);
const DAY = 86_400;

type Github = { visibility: string | undefined; unreachable?: boolean };

const setup = (github: Github = { visibility: "PRIVATE" }) => {
  const app = {
    contents: async (_installation: number, repository: string) => ({
      query: async () => {
        if (github.unreachable === true) throw new Error("GitHub に届かない");
        return repository === "acme/Notes" ? { visibility: github.visibility } : {};
      },
    }),
  } as unknown as GithubApp;
  const images: ImageStore = {
    uploadTarget: async (key) => ({ url: "https://example.com/images", fields: { key } }),
    downloadUrl: async (key) => `https://example.com/images/${key}`,
    find: async () => null,
    copy: async () => {},
    remove: async () => {},
  };
  const w = world({ images, github: app, encrypt: async (value) => ({ ciphertext: new Uint8Array(Buffer.from(value)) }) });
  w.project(WORK, TEAM);
  const repository = (over: object = {}) => w.table.seed("projects", writeRow(repositoryCodec, { schema_version: 1, version: 1, incarnation: INC, repo_id: id("repo", 0x20), project_id: WORK, github_repo: "acme/Notes", installation_id: 1001, primary: true, added_at: "2026-12-01T00:00:00.000Z", ...over }));
  repository();
  w.table.seed("users", writeRow(userCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, login_count: 1, display_name: "acme-dev", created_at: "2026-12-01T00:00:00.000Z", work_project_id: WORK }));
  const machine = (over: Partial<MachineRow> = {}, machineId: Id<"mch"> = MCH) => w.machine(machineId, OWNER, { containers: "ready", runtime_version: "0.20.0", runtime_features: ["consultation", "consultation_diff"], ...over });
  machine();
  machine({}, MCH2);
  const consult = (over: object = {}) => w.call(ME, "consultations.create", { project_id: WORK, theme_id: THEME, machine_id: MCH, ...over });
  const list = async () => (await w.read(ME, "session_containers.list", {})).items;
  const machineRow = () => w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` }) as unknown as MachineRow;
  const instructions = async (withConsultations = true, withMaterials = false) => (await sessionInstructions(w.db, machineRow(), { withTeams: false, withSecrets: true, withConsultations, withRuns: true, withClis: false, withMaterials, nowMs: w.now.ms })).instructions;
  const report = async (over: object) => {
    const { session_id, generation } = (await instructions())[0]!;
    return sessionReportsCreate(w.db, MCH, [{ session_id, generation, ...over } as SessionReport], w.now.ms);
  };
  const running = async (over: object = {}): Promise<string> => {
    const session = (await consult(over)).item["session_id"] as string;
    await report({ kind: "running" });
    return session;
  };
  // nd ランタイムが送る、push していない差分。既定は、コミット COMMIT の 1 ファイルの差分
  const diff = (session_id: string, over: object = {}) => consultationDiffsCreate(w.db, { machine_id: MCH }, { session_id, diff: { commit: COMMIT, base: BASE, behind: false, complete: true, files: [{ path: "support/theme.md", change: "modified", patch: "@@ -1 +1,2 @@\n # 問い合わせ\n+- 請求から始める\n" }], ...over } }, w.now.ms);
  // 人が差分を読んでから押す。read が偽なら、差分の届く前に押す
  const push = async (session_id: string, commit = COMMIT, read = true) => {
    if (read) await diff(session_id, { commit });
    return w.read(ME, "consultations.push", { machine_id: MCH, session_id, commit });
  };
  const change = (kind: "stop" | "resume" | "delete", session_id: string) => w.read(ME, `session_containers.${kind}`, { machine_id: MCH, session_id });
  // 会話のチャンクを 1 つ受ける
  const receive = async (container_id: string, at = w.now.ms, offset = 0) => {
    const body = Buffer.from("相談\n");
    const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    const chunk = { container_id, session_id: "organizer-1", role: "organizer", file_id: `${"0".repeat(15)}1-0`, offset, length: body.length, sha256: sha(body), prev_tail_sha256: offset === 0 ? "" : sha(body), read_at: new Date(at).toISOString(), body: body.toString("base64") };
    const got = await messagesCreate(w.db, { machineId: MCH, machine: { ...machineRow(), split: null }, body: { chunks: [chunk] }, nowMs: at, maxStoredBytes: 1e9 });
    if (got.kind !== "ok") throw new Error(got.kind);
    await w.db.transactWrite([...got.writes]);
    return got.results[0];
  };
  const conversation = (container_id: string) => w.table.rows("local").filter((row) => row["container_id"] === container_id);
  return { ...w, github, machine, repository, consult, list, instructions, report, running, diff, push, change, receive, conversation };
};

describe("相談を始める", () => {
  it("テーマを指示に添え、テーマごとに 1 つだけ作る。前の版のフロントが送る web は使わない（#2415）", async () => {
    const at = setup();
    const first = await at.consult({ web: false });
    expect(first).toMatchObject({ ok: true, item: { state: "preparing" } });
    expect(await at.instructions()).toEqual([{ session_id: first.item["session_id"], generation: 1, kind: "start", repository: "acme/Notes", branch: null, confirmed: null, consultation: { theme_id: THEME, web: true } }]);
    // 別のマシンを選んでも、今ある相談を返す
    expect((await at.consult({ machine_id: MCH2 })).item).toEqual(first.item);
    expect((await at.consult({ theme_id: `thm_${uuid(0xc2)}` })).item["session_id"]).not.toBe(first.item["session_id"]);
    expect(await at.list()).toHaveLength(2);
  });

  it("並んで始めても 1 つだけ作る", async () => {
    const at = setup();
    await Promise.all([at.consult(), at.consult({ machine_id: MCH2 })]);
    expect(await at.list()).toHaveLength(1);
  });

  it("止めた相談は、始める操作で再開する", async () => {
    const at = setup();
    const session = await at.running();
    await at.change("stop", session);
    await at.report({ kind: "stopped" });
    expect((await at.consult()).item).toEqual({ session_id: session, state: "resuming" });
    expect((await at.instructions())[0]).toMatchObject({ kind: "start", consultation: { theme_id: THEME, web: true } });
  });

  it("いつも渡すシークレットがあっても、始めるときも再開するときも渡さず、選んで送ったものは断る（#754）", async () => {
    const at = setup();
    const made = await at.call(ME, "secrets.create", { holder: "project", project_id: WORK, name: "ACME_TOKEN", kind: "env", delivery: "always", description: "見本", value: "token-value-1" });
    expect(made).toMatchObject({ ok: true });
    const session = (await at.consult()).item["session_id"] as string;
    expect((await at.instructions())[0]).not.toHaveProperty("secrets");
    await at.report({ kind: "running" });
    await at.change("stop", session);
    await at.report({ kind: "stopped" });
    expect(await at.read(ME, "session_containers.resume", { machine_id: MCH, session_id: session, secret_ids: [made.item["secret_id"]] })).toEqual(refusal(409, "state_mismatch"));
    expect(await at.change("resume", session)).toMatchObject({ ok: true });
    expect((await at.instructions())[0]).toMatchObject({ kind: "start" });
    expect((await at.instructions())[0]).not.toHaveProperty("secrets");
  });

  it("ndf-home のリポジトリでないプロジェクトは、無いときと同じに断る", async () => {
    expect(await setup().consult({ project_id: PRJ })).toEqual(refusal(404, "not_found"));
  });

  // NOTE: 現状固定（#3428）。期待値の根拠は今の実装の出力である
  it("テーマの相談は、主リポジトリの文書を読むブランチで始め、名前を持つ。ミッションのセッションは文書のブランチを使わない（現状固定）", async () => {
    const at = setup();
    at.machine({ runtime_features: ["consultation", "consultation_diff", "mission"] });
    at.repository({ doc_branch: "docs/main" });
    const started = async (over: object) => {
      const { session_id } = (await at.consult(over)).item;
      return at.table.rows("local").find((row) => row["session_id"] === session_id && row["branch"] !== undefined);
    };
    expect(await started({ name: "請求の相談" })).toMatchObject({ branch: "docs/main", name: "請求の相談", consultation: { theme_id: THEME } });
    expect(await started({ theme_id: undefined })).toMatchObject({ branch: expect.not.stringMatching(/^docs\/main$/), consultation: { mission: true } });
  });

  // NOTE: 現状固定（#3428）。期待値の根拠は今の実装の出力である
  it("主リポジトリが無ければ断る。移している途中のセッションは続きに使わず、新しく始める（現状固定）", async () => {
    const at = setup();
    at.repository({ primary: false });
    expect(await at.consult()).toEqual(refusal(409, "repo_not_in_project"));
    at.repository();
    at.session({ session_id: SES, project_id: WORK, repository: "acme/Notes", consultation: { theme_id: THEME, web: false }, state: "stopped", instruction: null, moving_to: MCH2 });
    expect((await at.consult()).item["session_id"]).not.toBe(SES);
  });

  it("相談を扱えない前の版には、始めさせず、指示も渡さない", async () => {
    const at = setup();
    at.machine({ runtime_version: "0.7.0", runtime_features: [] });
    expect(await at.consult()).toEqual(refusal(409, "runtime_outdated"));
    at.machine();
    const session = (await at.consult()).item["session_id"] as string;
    expect(await at.instructions(false)).toEqual([]);
    await at.change("delete", session);
    expect(await at.instructions(false)).toEqual([expect.not.objectContaining({ consultation: expect.anything() })]);
  });
});

describe("差分を送らない前の版（#3656）", () => {
  it("相談は始められ、止めた後の再開もできる", async () => {
    const at = setup();
    at.machine({ runtime_features: ["consultation"] });
    const session = (await at.consult()).item["session_id"] as string;
    expect((await at.instructions())[0]).toMatchObject({ kind: "start" });
    await at.report({ kind: "running" });
    await at.change("stop", session);
    await at.report({ kind: "stopped" });
    expect(await at.change("resume", session)).toMatchObject({ ok: true });
  });

  it("GitHub への push は runtime_outdated で断り、指示を残さない", async () => {
    const at = setup();
    const session = await at.running();
    at.machine({ runtime_features: ["consultation"] });
    expect(await at.push(session)).toEqual(refusal(409, "runtime_outdated"));
    expect(await at.instructions()).toEqual([]);
  });
});

describe("push", () => {
  it("確かめたコミットを指示に添え、終わると結果を一覧に出す。セッションは動いたままである", async () => {
    const at = setup();
    const session = await at.running();
    expect(await at.push(session)).toMatchObject({ ok: true, item: { state: "running" } });
    expect((await at.instructions())[0]).toMatchObject({ kind: "push", commit: COMMIT, base: BASE });
    expect(await at.list()).toMatchObject([{ state: "running", step: "push", consultation: { push: { commit: COMMIT, base: BASE, state: "pushing" } } }]);
    // 押し直しは何も変えず、違うコミットは終わるまで受けない
    expect((await at.push(session)).ok).toBe(true);
    expect(await at.push(session, "b".repeat(40))).toEqual(refusal(409, "state_mismatch"));
    expect(await at.report({ kind: "pushed" })).toEqual(["recorded"]);
    expect(await at.list()).toMatchObject([{ state: "running", step: null, consultation: { push: { state: "pushed", problem: null } } }]);
    expect(await at.instructions()).toEqual([]);
  });

  it("失敗すると、push だけを失敗にする", async () => {
    const at = setup();
    const session = await at.running();
    await at.push(session);
    await at.report({ kind: "failed", step: "push", problem: { code: "push_conflict", text: "" } });
    expect(await at.list()).toMatchObject([{ state: "running", problem: null, consultation: { push: { state: "failed", problem: { code: "push_conflict" } } } }]);
  });

  it("push の間に停止すると、push を失敗にして停止を渡す", async () => {
    const at = setup();
    const session = await at.running();
    await at.push(session);
    await at.change("stop", session);
    expect((await at.instructions())[0]).toMatchObject({ kind: "stop" });
    expect(await at.list()).toMatchObject([{ state: "stopping", consultation: { push: { state: "failed" } } }]);
  });

  it("ふつうのセッションと、動いていない相談からは push しない", async () => {
    const at = setup();
    const session = (await at.consult()).item["session_id"] as string;
    expect(await at.push(session)).toEqual(refusal(409, "state_mismatch"));
    at.session();
    expect(await at.push(`ses_${uuid(0x51)}`)).toEqual(refusal(404, "not_found"));
  });
});

describe("書く前の差分（#819）", () => {
  it("差分が届いても、押すまで GitHub へ書く指示を残さない", async () => {
    const at = setup();
    const session = await at.running();
    expect(await at.diff(session)).toBe("recorded");
    expect((await at.read(ME, "consultation_diffs.list", { machine_id: MCH, session_id: session })).items).toEqual([expect.objectContaining({ session_id: session, theme_id: THEME, commit: COMMIT, base: BASE, behind: false, complete: true })]);
    expect(await at.instructions()).toEqual([]);
    expect(await at.list()).toMatchObject([{ consultation: { push: null } }]);
    expect((await at.push(session, COMMIT, false)).ok).toBe(true);
    expect(await at.instructions()).toEqual([expect.objectContaining({ kind: "push", commit: COMMIT })]);
  });

  it("差分を読んだ後に作業が進んでコミットが変わると、push せずに読み直しを求める", async () => {
    const at = setup();
    const session = await at.running();
    await at.diff(session);
    // フロントが差分を見せた後に、AI がもう 1 つコミットした
    await at.diff(session, { commit: "b".repeat(40) });
    expect(await at.push(session, COMMIT, false)).toEqual(refusal(409, "diff_changed"));
    expect(await at.instructions()).toEqual([]);
    // 差分がまだ無いときも同じ
    const fresh = (await at.consult({ theme_id: `thm_${uuid(0xc2)}` })).item["session_id"] as string;
    expect(await at.read(ME, "consultations.push", { machine_id: MCH, session_id: fresh, commit: COMMIT })).toEqual(refusal(409, "state_mismatch"));
  });

  it("GitHub のブランチが先へ進んだ差分は、取り込んで作り直すまで push しない", async () => {
    const at = setup();
    const session = await at.running();
    await at.diff(session, { behind: true });
    expect(await at.push(session, COMMIT, false)).toEqual(refusal(409, "diff_behind"));
    // AI が取り込み、作り直した差分を読んでから押せば書く
    await at.diff(session, { commit: "d".repeat(40), base: "e".repeat(40) });
    expect((await at.push(session, "d".repeat(40), false)).ok).toBe(true);
    expect((await at.instructions())[0]).toMatchObject({ kind: "push", commit: "d".repeat(40), base: "e".repeat(40) });
  });

  it("フロントに全部を出せない差分は push しない", async () => {
    const at = setup();
    const session = await at.running();
    await at.diff(session, { complete: false, files: [] });
    expect(await at.push(session, COMMIT, false)).toEqual(refusal(409, "diff_incomplete"));
  });

  // 現状固定テスト（#1384 のリファクタリング）: 本人のマシンの 1 つのセッションを引けないときは、無いときと同じに空を返す
  it("マシンを削除していれば、差分を返さない", async () => {
    const at = setup();
    const session = await at.running();
    await at.diff(session);
    const read = async (session_id: string) => (await at.read(ME, "consultation_diffs.list", { machine_id: MCH, session_id })).items;
    expect(await read(session)).toHaveLength(1);
    at.machine({ state: "deleted" });
    expect(await read(session)).toEqual([]);
  });

  it("差分が無くなったと知らされたら消し、相談を削除すると差分も消す", async () => {
    const at = setup();
    const session = await at.running();
    const read = async () => (await at.read(ME, "consultation_diffs.list", { machine_id: MCH, session_id: session })).items;
    await at.diff(session);
    expect(await consultationDiffsCreate(at.db, { machine_id: MCH }, { session_id: session, diff: null }, at.now.ms)).toBe("recorded");
    expect(await read()).toEqual([]);
    await at.diff(session);
    await at.change("delete", session);
    await at.report({ kind: "deleted" });
    expect(at.table.rows("local").filter((row) => String(row["sk"]).startsWith("DIFF#"))).toEqual([]);
  });

  it("相談でないセッションの差分は受けない", async () => {
    const at = setup();
    at.session();
    expect(await at.diff(`ses_${uuid(0x51)}`)).toBe("closed");
  });

  it("テーマにするフォルダを、始める指示に添える", async () => {
    const at = setup();
    const session = (await at.consult({ theme_id: `thm_${uuid(0xc3)}`, folder: "themes/2026-01-02-support" })).item["session_id"];
    expect((await at.instructions()).find((i) => i.session_id === session)).toMatchObject({ kind: "start", consultation: { theme_id: `thm_${uuid(0xc3)}`, web: true, folder: "themes/2026-01-02-support" } });
  });
});

describe("ndf-home が private でなくなったとき", () => {
  it.each([
    ["public に変わった", { visibility: "PUBLIC" }],
    ["会社の全員が読めるようになった", { visibility: "INTERNAL" }],
    ["GitHub に確かめられない", { visibility: "PRIVATE", unreachable: true }],
    ["見え方が分からない", { visibility: undefined }],
  ] as const)("%s ときも、始める・再開・文と画像を送る・push を止めない", async (_name, now) => {
    const at = setup();
    at.machine({ runtime_features: ["consultation", "consultation_diff", "images"] });
    const session = await at.running();
    const beat = [{ container_id: session, session_id: "organizer-1", name: "main", role: "organizer", started_at: "2026-12-10T00:00:00.000Z" }] as Parameters<typeof buildSessionWrites>[2]["sessions"];
    await at.db.transactWrite([...(await buildSessionWrites(at.db, MCH, { sessions: beat }, at.now.ms, await retentionOf(at.db, MCH)))]);
    const where = { machine_id: MCH, container_id: session, session_id: "organizer-1" };

    Object.assign(at.github, now);
    expect(await at.call(ME, "local_inputs.create", { ...where, question_id: null, answers: ["続けて"] })).toMatchObject({ ok: true });
    expect(await at.call(ME, "local_input_images.create", { ...where, images: [{ type: "image/png", bytes: 1_234, sha256: "a".repeat(64) }] })).toMatchObject({ ok: true });
    expect(await at.push(session)).toMatchObject({ ok: true });
    expect((await at.instructions())[0]).toMatchObject({ session_id: session, kind: "push" });
    await at.report({ kind: "pushed" });
    await at.change("stop", session);
    await at.report({ kind: "stopped" });
    expect(await at.change("resume", session)).toMatchObject({ ok: true, item: { state: "resuming" } });
    expect(await at.consult({ theme_id: `thm_${uuid(0xc2)}` })).toMatchObject({ ok: true, item: { state: "preparing" } });
  });
});

describe("会話を残す長さ", () => {
  it("相談は最後の項目から 7 日、ほかのセッションは 30 日で消える", async () => {
    const at = setup();
    const consulting = await at.running();
    at.session();
    const plain = `ses_${uuid(0x51)}`;
    for (const [container, days] of [[consulting, 7], [plain, 30]] as const) {
      await at.receive(container);
      await at.db.transactWrite([...buildStatusWrites(MCH, [{ container_id: container, session_id: "organizer-1", status: { schema_version: 1 } }] as never, new Map(), at.now.ms, await retentionOf(at.db, MCH))]);
      const until = Math.floor(at.now.ms / 1000) + days * DAY;
      expect(at.conversation(container).length).toBeGreaterThanOrEqual(3);
      expect(at.conversation(container).map((row) => row["expire_at"])).toEqual(at.conversation(container).map(() => until));
    }
    // 次の項目を受けると、会話はそこから数え直す
    const later = at.now.ms + 3 * DAY * 1000;
    await at.receive(consulting, later, Buffer.byteLength("相談\n"));
    expect(at.conversation(consulting).find((row) => row["next_seq"] !== undefined)?.["expire_at"]).toBe(Math.floor(later / 1000) + 7 * DAY);
  });

  it("相談を削除すると、その会話だけを待たずに消す", async () => {
    const at = setup();
    const consulting = await at.running();
    at.session();
    const plain = `ses_${uuid(0x51)}`;
    await at.receive(consulting);
    await at.receive(plain);
    await at.change("delete", consulting);
    await at.report({ kind: "deleted" });
    expect(at.conversation(consulting)).toEqual([]);
    expect(at.conversation(plain).length).toBeGreaterThan(0);
    expect(await at.list()).toMatchObject([{ session_id: plain }]);
  });
});

describe("材料を足す（#820）", () => {
  const materialSetup = () => {
    const at = setup();
    at.machine({ runtime_features: ["consultation", "consultation_diff", "consultation_materials"] });
    return at;
  };
  // 持ち主のマシンにある、材料のプロジェクトのふつうのセッションと、そのキュー
  const RUNNING_ITEMS: SessionQueueRow["queue"]["items"] = [{ kind: "issue", repo: "Web", name: "#12", result: "running", reason: null, title: null, position: null, waits: null, github: "acme/Web" }];
  const queueOf = (at: ReturnType<typeof setup>, items = RUNNING_ITEMS, session = SES, over: Partial<SessionQueueRow["queue"]> = {}, project_id = PRJ) => {
    at.session({ session_id: session, project_id });
    at.table.seed(
      "local",
      writeRow(sessionQueueCodec, {
        schema_version: 1,
        version: 1,
        incarnation: INC,
        machine_id: MCH,
        session_id: session,
        queue: { status_version: "1", state: "running", concurrency: 2, running: 1, items, runs: [], ...over },
        received_at: new Date(at.now.ms).toISOString(),
        expire_at: Math.floor(at.now.ms / 1000) + DAY,
      }),
    );
  };

  it("進みの項目が上限を超えても、サブリポジトリの実行中と順番待ちの先頭を落とさない（#2625）", async () => {
    const at = materialSetup();
    const rows = (repo: string, count: number, result: string) => Array.from({ length: count }, (_, i) => ({ kind: "issue", repo, name: `#${i + 1}`, result, reason: null, title: null, position: result === "queued" ? i + 1 : null, waits: null }));
    // キューはセッションごとに 60 件までなので、同じプロジェクトの 2 つのセッションで上限を超える
    queueOf(at, rows("Web", 60, "queued"));
    queueOf(at, [...rows("api", 1, "running"), ...rows("api", 3, "queued").map((row) => ({ ...row, name: `#1${row.name.slice(1)}` }))], `ses_${uuid(0x52)}`);
    await at.consult({ materials: [PRJ] });
    const items = (await at.instructions(true, true))[0]?.materials?.[0]?.progress.items ?? [];
    expect(items).toHaveLength(60);
    expect(items.filter((item) => item.repo === "api").map((item) => item.name)).toEqual(["#1", "#11", "#12", "#13"]);
  });

  it("進みの上限を超えた項目と実行は、nd ランタイムが先に切った分も足して、残りの数を添える（#3687）", async () => {
    const at = materialSetup();
    const rows = (count: number, from: number) => Array.from({ length: count }, (_, i) => ({ ...RUNNING_ITEMS[0]!, name: `#${from + i}` }));
    const run = (issue: number) => ({ repo: "Web", issue, result: "running", step: null, reason: null, pr: null, usd: 0, started_at: null, updated_at: new Date(at.now.ms).toISOString(), steps: null });
    const runs = Array.from({ length: 20 }, (_, i) => run(i + 1));
    queueOf(at, rows(60, 1), SES, { runs, omitted: [{ repo: "Web", result: "running", count: 4 }], rest: { items: 1, runs: 6 } });
    queueOf(at, rows(3, 100), `ses_${uuid(0x52)}`, { runs });
    // ほかのプロジェクトのセッションの分は数えない
    queueOf(at, rows(9, 200), `ses_${uuid(0x53)}`, { rest: { items: 50 } }, OTHER_PRJ);
    await at.consult({ materials: [PRJ] });
    const material = (await at.instructions(true, true))[0]?.materials?.[0];
    expect(material?.progress).toMatchObject({ items: { length: 60 }, runs: { length: 30 }, rest: { items: 3 + 4 + 1, runs: 10 + 6 } });
    expect(material).not.toHaveProperty("repositories_rest");
  });

  it("選んだプロジェクトだけを、リポジトリ・文書の置き場・進みと一緒に、相談の start に添える。consultation には選んだ ID を載せない", async () => {
    const at = materialSetup();
    queueOf(at);
    const session = (await at.consult({ materials: [PRJ] })).item["session_id"] as string;
    expect((await at.list()).find((c) => c["session_id"] === session)).toMatchObject({ consultation: { materials: [PRJ] } });
    const [start] = await at.instructions(true, true);
    expect(start).toMatchObject({ kind: "start", consultation: { theme_id: THEME, web: true } });
    expect(start?.consultation).not.toHaveProperty("materials");
    expect(start?.materials).toEqual([
      {
        project_id: PRJ,
        name: "acme-web",
        repositories: [
          { github_repo: "acme/Web", primary: true, branch: null, doc_paths: ["docs"] },
          { github_repo: "acme/api", primary: false, branch: null, doc_paths: ["docs"] },
          { github_repo: "acme/docs", primary: false, branch: null, doc_paths: ["docs"] },
        ],
        progress: { items: [expect.objectContaining({ name: "#12", result: "running" })], runs: [] },
      },
    ]);
    // 写しを作れない前の版には、材料を載せない
    expect((await at.instructions(true, false))[0]).not.toHaveProperty("materials");
  });

  it("選べるのは今の自分に見えるプロジェクトだけで、見えないものと ndf-home のリポジトリは無いときと同じに断る", async () => {
    const at = materialSetup();
    expect(await at.consult({ materials: [OTHER_PRJ] })).toEqual(refusal(404, "not_found"));
    expect(await at.consult({ materials: [WORK] })).toEqual(refusal(404, "not_found"));
    expect(await at.consult({ materials: [id("prj", 0x99)] })).toEqual(refusal(404, "not_found"));
    expect(await at.consult({ materials: [PRJ, PRJ] })).toEqual(refusal(404, "not_found"));
    expect(await at.list()).toEqual([]);
  });

  it("選ばなければ、start の材料は空で、どのプロジェクトも渡さない", async () => {
    const at = materialSetup();
    await at.consult();
    expect((await at.instructions(true, true))[0]?.materials).toEqual([]);
  });

  it("見えなくなったプロジェクトは、再開の start に添えない（nd ランタイムが写しを消す）", async () => {
    const at = materialSetup();
    const session = (await at.consult({ materials: [PRJ] })).item["session_id"] as string;
    await at.report({ kind: "running" });
    await at.change("stop", session);
    await at.report({ kind: "stopped" });
    await at.unseat(TEAM, OWNER);
    // 席を外すと ndf-home のリポジトリのチームも外れるので、別のチームの席で相談を続ける
    at.seat(id("team", 0x20), OWNER, "owner");
    at.project(WORK, id("team", 0x20));
    at.machine({ runtime_features: ["consultation", "consultation_diff", "consultation_materials"], enabled_team_ids: undefined });
    expect(await at.change("resume", session)).toMatchObject({ ok: true });
    expect((await at.instructions(true, true))[0]).toMatchObject({ kind: "start", materials: [] });
  });

  it("止めた相談を再開するときに、選び直した材料に置き換える", async () => {
    const at = materialSetup();
    const session = (await at.consult({ materials: [PRJ] })).item["session_id"] as string;
    await at.report({ kind: "running" });
    await at.change("stop", session);
    await at.report({ kind: "stopped" });
    expect((await at.consult({ materials: [] })).item).toEqual({ session_id: session, state: "resuming" });
    expect((await at.list())[0]?.["consultation"]).not.toHaveProperty("materials");
    expect((await at.instructions(true, true))[0]).toMatchObject({ kind: "start", materials: [] });
  });

  it("写しを作れない前の版のマシンでは、材料を選んだ相談を始めない", async () => {
    const at = setup();
    expect(await at.consult({ materials: [PRJ] })).toEqual(refusal(409, "runtime_outdated"));
    expect(await at.consult()).toMatchObject({ ok: true });
  });
});
