import type { ApprovalMaterial } from "@nd-factory/contracts/rows/decisions";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { githubInstallationCodec, projectCodec } from "@nd-factory/contracts/rows/projects";
import { seatCodec } from "@nd-factory/contracts/rows/teams";
import { describe, expect, it } from "vitest";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { AT, DEV, issued, ME, ORIGIN, setupSessions } from "./mission-world.ts";
import { INC, MCH, MEMBER, MEMBER_MCH, OTHER_TEAM, OWNER, PRJ, SES, TEAM, uuid } from "./world.ts";

// 機能を別のリポジトリへ移すプロジェクトを、確定のカードを出さずに作る（#3675。docs/nd-factory/mission-setting-plans.md の「確定のカードを出さずに作るプロジェクト」）。
// どれも、発行した証明で HTTP の入口から呼ぶ

const TARGET = "acme/notify";
const LIBRARY = "acme/notify-ui";
const repositories = [TARGET, LIBRARY, "acme/other"].map((name, k) => ({ repository_id: k + 1, name, private: true }));
const github = {
  contents: async () => ({ query: async () => ({ visibility: "PRIVATE" }) }),
  installation: async () => ({ account: "acme", state: "active", repositories }),
} as unknown as GithubApp;

const base = { schema_version: 1, version: 1, incarnation: INC } as const;
const materialOf = (question: string, design: object | null): ApprovalMaterial => ({
  summary: null,
  design_review: null,
  diff: null,
  merge: null,
  ask: {
    question_id: question,
    source: "ndf-supervisor:decide",
    question: "#12『通知を分ける』の設計を承認するか",
    blocked: "承認するまで #12 は作り始めない",
    findings: ["通知の送信を移す"],
    evidence: [{ kind: "issue", ref: "#12", command: null, note: null, url: null, excerpt: "", clipped: false, redacted: false }],
    options: ["承認する", "直す"].map((label) => ({ label, changes: "進む", compare: [], sample: null })),
    recommendation: { option: "承認する", reason: "範囲が決まっている" },
    changes_if: null,
    reversible: null,
    asked_at: AT,
    ...(design === null ? {} : { design }),
  } as NonNullable<ApprovalMaterial["ask"]>,
  unknown_fields: [],
  truncated: [],
});

async function setup() {
  const w = await setupSessions({ github });
  for (const team_id of [TEAM, OTHER_TEAM]) w.table.seed("projects", writeRow(githubInstallationCodec, { ...base, team_id, user_id: OWNER, installation_id: 1001, repository_ids: [1, 2, 3], linked_at: AT }));
  let asked = 0;
  /** 設計の承認の質問を出す。返すのは依頼の ID */
  const ask = async (design: object | null = { issue: 12, targets: [TARGET, LIBRARY] }): Promise<string> => {
    asked += 1;
    w.now.ms += 1_000;
    const known = new Set((await w.read(ME, "approvals.list", {})).items.map((row) => row["approval_id"]));
    const digest = String(asked).repeat(64);
    expect(await w.requestApproval({ container_id: DEV, repository: "acme/web", issue: null, pr: null, step: "ask", what: "#12『通知を分ける』の設計を承認するか", digest, material: materialOf(String(asked).repeat(32), design) })).toBe("recorded");
    return String((await w.read(ME, "approvals.list", {})).items.find((row) => !known.has(row["approval_id"]))!["approval_id"]);
  };
  const answer = async (approval_id: string, option: string) => {
    const { version, material_digest } = (await w.read(ME, "approvals.get", { approval_id })).item;
    expect(await w.call(ME, "approvals.answer", { approval_id, version, material_digest, answer: "reply", option })).toMatchObject({ ok: true });
  };
  const approved = async (design?: object): Promise<string> => {
    const id = await ask(design);
    await answer(id, "承認する");
    return id;
  };
  const ai = await issued(w);
  const create = (over: object) => ai("projects.create", { team_id: TEAM, name: "acme-notify", primary_repository: TARGET, ...over });
  const made = () => w.table.rows("projects").filter((row) => row["sk"] === "PROJECT" && row["name"] === "acme-notify");
  return { ...w, ask, answer, approved, create, made };
}
type World = Awaited<ReturnType<typeof setup>>;

const CARD = { status: 403, reason: "human_only", url: `${ORIGIN}/projects?team=${TEAM}&new=1` };

describe("見られる人が変わらず、分離の範囲を本人が承認してあるとき", () => {
  it("確定のカードを出さずに、元のプロジェクトと同じチームに作る", async () => {
    const w = await setup();
    const approval_id = await w.approved();
    expect(await w.create({ split_approval_id: approval_id, sub_repositories: [LIBRARY] })).toMatchObject({ status: 200, item: { team_id: TEAM } });
    expect(w.made()).toMatchObject([{ current_team_id: TEAM }]);
    expect((await w.read(ME, "setting_plans.list", { machine_id: MCH, session_id: SES })).items).toEqual([]);
  });

  it("作ったプロジェクトと根拠の承認を、頼んだ会話で本人に知らせる", async () => {
    const w = await setup();
    const approval_id = await w.approved();
    const { item } = await w.create({ split_approval_id: approval_id });
    const told = (await w.inputs()).filter((input) => input.container_id === SES);
    expect(told).toMatchObject([{ origin: "ask_conversation", state: "pending", question_id: null }]);
    const text = told[0]!.answers[0]!;
    for (const part of ["acme-notify", `${ORIGIN}/p/${String(item!["project_id"])}`, `${ORIGIN}/approvals?item=approval:${approval_id}`]) expect(text).toContain(part);
  });

  it("操作の記録に、ミッションの AI が、作ったプロジェクトと根拠の承認を残す", async () => {
    const w = await setup();
    const approval_id = await w.approved();
    const { item } = await w.create({ split_approval_id: approval_id });
    const row = w.table.rows("audit").find((one) => one["operation"] === "projects.create" && (one["target_ids"] as string[]).includes(String(item!["project_id"])));
    expect(row).toMatchObject({ actor: { kind: "mission" }, target_ids: expect.arrayContaining([TEAM, approval_id]) });
  });
});

describe("条件が 1 つでも欠けるときは、今と同じく本人がカードで確定する", () => {
  const later = async (w: World, design: object, option: string): Promise<string> => {
    const first = await w.approved();
    await w.answer(await w.ask(design), option);
    return first;
  };
  it.each<[string, (w: World) => Promise<object>]>([
    ["承認を指していない", async () => ({})],
    ["指した承認が無い", async () => ({ split_approval_id: `apr_${uuid(0x99)}` })],
    ["まだ答えていない", async (w) => ({ split_approval_id: await w.ask() })],
    ["直すと答えた", async (w) => {
      const approval_id = await w.ask();
      await w.answer(approval_id, "直す");
      return { split_approval_id: approval_id };
    }],
    ["設計の承認でない質問への「承認する」", async (w) => {
      const approval_id = await w.ask(null);
      await w.answer(approval_id, "承認する");
      return { split_approval_id: approval_id };
    }],
    ["承認した設計に、移す先が無い", async (w) => ({ split_approval_id: await w.approved({ issue: 12, targets: [] }) })],
    ["メインが、承認した移す先でない", async (w) => ({ split_approval_id: await w.approved(), primary_repository: "acme/other" })],
    ["サブに、承認した移す先でないものがある", async (w) => ({ split_approval_id: await w.approved(), sub_repositories: ["acme/other"] })],
    ["同じ Issue の後の設計に、直すと答えた", async (w) => ({ split_approval_id: await later(w, { issue: 12, targets: [TARGET] }, "直す") })],
    ["元のプロジェクトが、承認の後に別のチームへ移った", async (w) => {
      const approval_id = await w.approved();
      const row = w.table.row("projects", { pk: `PROJECT#${PRJ}`, sk: "PROJECT" }) as Record<string, unknown>;
      w.table.seed("projects", writeRow(projectCodec, { ...row, current_team_id: OTHER_TEAM } as never));
      return { split_approval_id: approval_id };
    }],
  ])("%s", async (_what, itemOf) => {
    const w = await setup();
    const item = await itemOf(w);
    const told = (await w.inputs()).length;
    expect(await w.create(item)).toEqual(CARD);
    expect(w.made()).toEqual([]);
    expect(await w.inputs()).toHaveLength(told);
  });

  it("本人が持ち主の、別のチームに作る", async () => {
    const w = await setup();
    w.table.seed("teams", writeRow(seatCodec, { ...base, team_id: OTHER_TEAM, user_id: OWNER, role: "owner", added_at: AT }));
    expect(await w.create({ split_approval_id: await w.approved(), team_id: OTHER_TEAM })).toEqual({ ...CARD, url: `${ORIGIN}/projects?team=${OTHER_TEAM}&new=1` });
    expect(w.made()).toEqual([]);
  });

  it("ほかの人が承認した", async () => {
    const w = await setup();
    const approval_id = await w.approved();
    const row = w.table.rows("decisions").find((one) => one["approval_id"] === approval_id && one["origin"] !== undefined)!;
    w.table.seed("decisions", { ...row, origin: { ...(row["origin"] as object), owner_id: MEMBER, machine_id: MEMBER_MCH } } as never);
    expect(await w.create({ split_approval_id: approval_id })).toEqual(CARD);
  });

  it("オーガナイザーが代わりに承認した", async () => {
    const w = await setup();
    const approval_id = await w.approved();
    const row = w.table.rows("decisions").find((one) => one["parent_id"] === approval_id)!;
    w.table.seed("decisions", { ...row, answered_by: { kind: "organizer", user_id: OWNER } } as never);
    expect(await w.create({ split_approval_id: approval_id })).toEqual(CARD);
  });

  it("後の設計が別の Issue のものなら、直すと答えていても前の承認で作れる", async () => {
    const w = await setup();
    expect(await w.create({ split_approval_id: await later(w, { issue: 13, targets: [TARGET] }, "直す") })).toMatchObject({ status: 200 });
  });

  it("知らせる会話が無い", async () => {
    const w = await setup();
    const approval_id = await w.approved();
    const { sk } = w.table.rows("local").find((one) => one["container_id"] === SES && one["role"] === "organizer")!;
    await w.db.transactWrite([{ op: "delete", table: "local", key: { pk: `MACHINE#${MCH}`, sk: String(sk) }, condition: { kind: "exists", path: "pk" } } as never]);
    expect(await w.create({ split_approval_id: approval_id })).toMatchObject({ status: 403, reason: "human_only" });
    expect(w.made()).toEqual([]);
  });
});
