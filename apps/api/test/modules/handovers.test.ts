import { type SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { type HandoverTexts, type MachineRow, MVV_PREREQUISITE } from "@nd-factory/contracts/rows/local";
import { repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { userCodec } from "@nd-factory/contracts/rows/users";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { handoverDigest } from "@nd-factory/core/handover-check";
import { describe, expect, it } from "vitest";
import { sessionInstructions, sessionReportsCreate } from "../../src/modules/local/containers.ts";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { delegation, human, id, INC, MCH, OTHER_PRJ, OWNER, PRJ, refusal, TEAM, uuid, world } from "./world.ts";

// 相談から既存のプロジェクトへ伝える（docs/nd-factory/detail/work-repository.md の「既存のプロジェクトへ伝える」）。I39 と、二重に作らないこと

const WORK = id("prj", 0x20);
const THEME = `thm_${uuid(0xc1)}`;
const ME = human(OWNER);
// 作り物の文。送信先は world の acme/Web（PRJ の主のリポジトリ）
const TEXTS: HandoverTexts = { issues: [{ title: "請求の問い合わせの返事を下書きする", body: "返事の下書きを AI が作り、担当者が送る。\n" }], mvv: null };

const setup = () => {
  const visibility = { private: true };
  const app = { contents: async () => ({ query: async () => ({ visibility: "PRIVATE" }) }) } as unknown as GithubApp;
  const w = world({ github: app, isPrivate: () => visibility.private });
  w.project(WORK, TEAM);
  w.table.seed("projects", writeRow(repositoryCodec, { schema_version: 1, version: 1, incarnation: INC, repo_id: id("repo", 0x20), project_id: WORK, github_repo: "acme/Notes", installation_id: 1001, primary: true, added_at: "2026-12-01T00:00:00.000Z" }));
  w.table.seed("users", writeRow(userCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, login_count: 1, display_name: "acme-dev", created_at: "2026-12-01T00:00:00.000Z", work_project_id: WORK }));
  const machine = (over: Partial<MachineRow> = {}) => w.machine(MCH, OWNER, { containers: "ready", runtime_version: "0.20.0", runtime_features: ["consultation", "consultation_diff", "handover"], ...over });
  machine();
  const machineRow = () => w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` }) as unknown as MachineRow;
  const instructions = async (withHandovers = true) => (await sessionInstructions(w.db, machineRow(), { withTeams: false, withSecrets: true, withConsultations: true, withRuns: true, withClis: false, withHandovers, nowMs: w.now.ms })).instructions;
  const report = async (over: object) => {
    const row = (await w.read(ME, "session_containers.list", {})).items[0] as { session_id: string };
    const generation = (w.table.row("local", { pk: `MACHINE#${MCH}`, sk: `CONTAINER#${row.session_id}` }) as { generation: number }).generation;
    return sessionReportsCreate(w.db, MCH, [{ session_id: row.session_id, generation, ...over } as SessionReport], w.now.ms);
  };
  const running = async (): Promise<string> => {
    const session = (await w.call(ME, "consultations.create", { project_id: WORK, theme_id: THEME, machine_id: MCH, web: false })).item["session_id"] as string;
    await report({ kind: "running" });
    return session;
  };
  // 人が読んだ値の要約。フロントが「読みました」に印を付けたときに作る
  const digest = (over: { repository?: string; private?: boolean; texts?: HandoverTexts } = {}) => handoverDigest({ repository: "acme/Web", private: true, texts: TEXTS, ...over });
  const hand = (session_id: string, over: object = {}, read = digest()) => w.call(ME, "consultations.hand", { machine_id: MCH, session_id, project_id: PRJ, repository: "acme/Web", private: true, texts: TEXTS, read, ...over });
  const handover = async () => ((await w.read(ME, "session_containers.list", {})).items[0] as { consultation: { handover: unknown } }).consultation.handover;
  return { ...w, visibility, machine, instructions, report, running, digest, hand, handover };
};

describe("人が読んだ文だけを Issue にする（I39）", () => {
  it("読んだ文と送信先と公開の範囲を、1 文字も変えずに nd ランタイムへ渡す", async () => {
    const at = setup();
    const session = await at.running();
    expect(await at.hand(session)).toMatchObject({ ok: true, item: { state: "running" } });
    expect(await at.instructions()).toEqual([expect.objectContaining({ kind: "hand", handover: { repository: "acme/Web", private: true, texts: TEXTS } })]);
  });

  it.each([
    ["読んだ後に本文が変わった", { texts: { issues: [{ ...TEXTS.issues[0]!, body: "返事の下書きを AI が作り、担当者が送る。。\n" }], mvv: null } }],
    ["読んだ後に題が変わった", { texts: { issues: [{ ...TEXTS.issues[0]!, title: "請求の問い合わせ" }], mvv: null } }],
    ["読んだ後に送信先が変わった", { repository: "acme/api" }],
    ["読んだ後に、見せた公開の範囲が変わった", { private: false }],
  ])("%s文は作らない", async (_what, over) => {
    const at = setup();
    const session = await at.running();
    expect(await at.hand(session, over)).toEqual(refusal(409, "read_changed"));
    expect(await at.instructions()).toEqual([]);
  });

  it("読んだ後に送信先が公開になっていたら作らない", async () => {
    const at = setup();
    const session = await at.running();
    at.visibility.private = false;
    expect(await at.hand(session)).toEqual(refusal(409, "visibility_changed"));
    expect(await at.instructions()).toEqual([]);
  });

  it("公開の送信先は、「だれでも読めます」と見せて読んだときだけ渡せる", async () => {
    const at = setup();
    const session = await at.running();
    at.visibility.private = false;
    expect(await at.hand(session, { private: false }, at.digest({ private: false }))).toMatchObject({ ok: true });
    expect((await at.instructions())[0]).toMatchObject({ handover: { private: false } });
  });

  it("読んでいない（押す前の）相談からは、ほかのプロジェクトへ何も出ない", async () => {
    const at = setup();
    await at.running();
    expect(await at.instructions()).toEqual([]);
    expect(await at.handover()).toBeNull();
  });
});

describe("渡す前の検査", () => {
  const blocked: [string, string][] = [
    ["ndf-home のリポジトリの名前", "前の話は acme/notes にある"],
    ["ndf-home のリポジトリの URL", "https://github.com/acme/Notes/blob/main/x.md を見る"],
    ["テーマの ID", `元は ${THEME} のテーマ`],
    ["秘密の形の文字", `token は ${"ghp_"}${"x".repeat(36)} です`],
  ];
  it.each(blocked)("%sがあると渡せない", async (_what, body) => {
    const at = setup();
    const session = await at.running();
    const texts = { issues: [{ title: "請求の問い合わせ", body }], mvv: null };
    expect(await at.hand(session, { texts }, at.digest({ texts }))).toEqual(refusal(409, "handover_blocked"));
    expect(await at.instructions()).toEqual([]);
  });

  it("送信先に ndf-home のリポジトリを選べない", async () => {
    const at = setup();
    const session = await at.running();
    expect(await at.hand(session, { project_id: WORK, repository: "acme/Notes" }, at.digest({ repository: "acme/Notes" }))).toEqual(refusal(409, "repository_is_work"));
  });

  it("見えないプロジェクトは無いときと同じに断り、登録していないリポジトリは断る", async () => {
    const at = setup();
    const session = await at.running();
    expect(await at.hand(session, { project_id: OTHER_PRJ })).toEqual(refusal(404, "not_found"));
    expect(await at.hand(session, { repository: "acme/other" }, at.digest({ repository: "acme/other" }))).toEqual(refusal(409, "repo_not_in_project"));
  });
});

describe("方針（MVV）の見直しも頼む", () => {
  it("見直しの Issue を先に置き、ほかの Issue は前提の行で終わる", async () => {
    const at = setup();
    const session = await at.running();
    const mvv = { title: "方針の見直し: 返事は人が送る", body: "Value に「送るのは人」を足す。\n" };
    const texts = { issues: [{ ...TEXTS.issues[0]!, body: `${TEXTS.issues[0]!.body}${MVV_PREREQUISITE}` }], mvv };
    expect(await at.hand(session, { texts }, at.digest({ texts }))).toMatchObject({ ok: true });
    expect((await at.instructions())[0]).toMatchObject({ handover: { texts: { mvv, issues: texts.issues } } });
    expect(await at.handover()).toMatchObject({ count: 2 });
  });

  it("前提の行が無ければ渡さない", async () => {
    const at = setup();
    const session = await at.running();
    const texts = { issues: TEXTS.issues, mvv: { title: "方針の見直し", body: "Value を足す。" } };
    expect(await at.hand(session, { texts }, at.digest({ texts }))).toEqual(refusal(409, "mvv_prerequisite_missing"));
  });
});

describe("応答が無くても二重に作らない", () => {
  it("渡す文は 1 回だけ渡し、渡したらサーバーに残さない", async () => {
    const at = setup();
    const session = await at.running();
    await at.hand(session);
    expect(await at.instructions()).toHaveLength(1);
    // nd ランタイムが応答を受け取れなかった・落ちた後に、もう一度聞いても渡さない
    expect(await at.instructions()).toEqual([]);
    expect(JSON.stringify(at.table.rows("local"))).not.toContain(TEXTS.issues[0]!.body.trim());
    expect(await at.handover()).toMatchObject({ state: "creating", urls: [] });
    // 同じ相談からの次の渡しは、結果が届くまで受けない
    expect(await at.hand(session)).toEqual(refusal(409, "state_mismatch"));
  });

  it("結果が届かないまま停止すると、作ったかを確かめられないと残し、作り直さない", async () => {
    const at = setup();
    const session = await at.running();
    await at.hand(session);
    await at.instructions();
    await at.read(ME, "session_containers.stop", { machine_id: MCH, session_id: session });
    expect(await at.handover()).toMatchObject({ state: "failed", problem: { code: "hand_unknown" } });
    expect(await at.instructions()).toEqual([expect.objectContaining({ kind: "stop" })]);
  });

  it("渡す前に停止すると、作っていないと残す", async () => {
    const at = setup();
    const session = await at.running();
    await at.hand(session);
    await at.read(ME, "session_containers.stop", { machine_id: MCH, session_id: session });
    expect(await at.handover()).toMatchObject({ state: "failed", problem: { code: "hand_failed" } });
  });

  it("作った Issue の URL を一覧に出し、次の渡しを受ける", async () => {
    const at = setup();
    const session = await at.running();
    await at.hand(session);
    await at.instructions();
    expect(await at.report({ kind: "handed", urls: ["https://github.com/acme/Web/issues/41"], problem: null })).toEqual(["recorded"]);
    expect(await at.handover()).toEqual({ project_id: PRJ, repository: "acme/Web", private: true, count: 1, state: "created", urls: ["https://github.com/acme/Web/issues/41"], problem: null });
    expect((await at.hand(session)).ok).toBe(true);
  });

  it("途中で止まったら、作ったものと理由を残す", async () => {
    const at = setup();
    const session = await at.running();
    await at.hand(session);
    await at.instructions();
    await at.report({ kind: "handed", urls: [], problem: { code: "visibility_changed", text: "" } });
    expect(await at.handover()).toMatchObject({ state: "failed", urls: [], problem: { code: "visibility_changed" } });
  });

  it("渡せない前の版の nd ランタイムには、渡させず、指示も返さない", async () => {
    const at = setup();
    const session = await at.running();
    at.machine({ runtime_features: ["consultation", "consultation_diff"] });
    expect(await at.hand(session)).toEqual(refusal(409, "runtime_outdated"));
    at.machine();
    await at.hand(session);
    expect(await at.instructions(false)).toEqual([]);
    // 知らせる版に替われば渡す
    expect(await at.instructions()).toHaveLength(1);
  });
});

describe("人だけの操作", () => {
  it("渡す操作は human_only で、委任からは呼べない", async () => {
    expect(OPERATIONS.find((op) => op.name === "consultations.hand")?.humanOnly).toBe("always");
    const at = setup();
    const session = await at.running();
    const named = { ...delegation(OWNER), scope: { projectIds: [WORK, PRJ], operations: "manage", localMachines: true } } as ReturnType<typeof delegation>;
    expect(await at.call(named, "consultations.hand", { machine_id: MCH, session_id: session, project_id: PRJ, repository: "acme/Web", private: true, texts: TEXTS, read: at.digest() })).toMatchObject({ status: 403, reason: "human_only" });
    expect(await at.instructions()).toEqual([]);
  });

  it("ふつうのセッションからは渡さない", async () => {
    const at = setup();
    at.session();
    expect(await at.hand(`ses_${uuid(0x51)}`)).toEqual(refusal(404, "not_found"));
  });
});
