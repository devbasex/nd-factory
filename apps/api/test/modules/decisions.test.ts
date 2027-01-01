import { type ApprovalRequest, WAITING_APPROVALS_MAX } from "@nd-factory/contracts/machine-endpoint";
import type { PullNow } from "@nd-factory/contracts/answerable";
import type { HandlerContext } from "@nd-factory/core/dispatch";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { answerCodec, approvalCodec, type ApprovalMaterial, approvalRefCodec, type ApprovalRow, materialPartCodec, openApprovalCodec } from "@nd-factory/contracts/rows/decisions";
import { describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { closeMachineApprovals } from "../../src/modules/decisions/index.ts";
import { createApprovalMachineRoutes } from "../../src/modules/decisions/session.ts";
import { approvalsAnswerHandler } from "../../src/modules/decisions/answer.ts";
import { withheldReasonNow } from "../../src/modules/decisions/answerable.ts";
import { materialParts } from "../../src/modules/decisions/material.ts";
import { loadApproval, waitingApprovals } from "../../src/modules/decisions/waiting.ts";
import type { NoticeRow } from "@nd-factory/contracts/rows/notices";
import { noticeMessage, readinessOf } from "../../src/modules/notices/deliver.ts";
import { noticeText } from "../../src/modules/notices/text.ts";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { connectionCodec, localSessionCodec, type LocalInputRow } from "@nd-factory/contracts/rows/local";
import { RESTART_ASK_SOURCE } from "@nd-factory/contracts/ndf-run";
import { TRIAGE_REPEATED_NOTE } from "@nd-factory/contracts/triage";
import { writeAtomically } from "@nd-factory/core/conditional-write";
import { inputsList, moveTo, readInputs } from "../../src/modules/local/inputs.ts";
import { disconnectedSet } from "../../src/modules/machines/heartbeats.ts";
import { readMachine } from "../../src/modules/machines/rows.ts";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { bodyOf, fakeConnections, newEnv, register, send, serverNonceOf } from "./machine-harness.ts";
import { delegation, human, INC, MCH, MCH2, MEMBER, MEMBER_MCH, OUTSIDER, OWNER, PRJ, refusal, SES, uuid, world } from "./world.ts";

// 承認の依頼を作るところから答えの確定まで。振り分けと本物のハンドラーとマシン側の部品を、偽の表の上で動かす

const DIGEST = "a".repeat(64);
const CHANGED = "b".repeat(64);
const HEAD = "0123456789abcdef0123456789abcdef01234567";

const MATERIAL: ApprovalMaterial = {
  summary: "## 決めたこと\n\n外部の IdP に任せる",
  design_review: { skipped: null, rounds: 1, findings: [{ severity: "minor", aspect: "existing_code", path: "docs/design.md", line: 3, body: "節が古い" }] },
  diff: "@@ -1 +1 @@\n-古い\n+新しい",
  merge: null,
  unknown_fields: [],
  truncated: [],
};

// `ndf ask` の質問の判断資料
const QUESTION = "0123456789abcdef0123456789abcdef";
const ASK: NonNullable<ApprovalMaterial["ask"]> = {
  question_id: QUESTION,
  source: "ndf-ask:environment",
  question: "有料の検証環境を足すか",
  blocked: "e2e の場所が決まらない",
  findings: ["環境は 1 つ（src/env.ts:10-12）"],
  evidence: [{ kind: "file", ref: "src/env.ts:10-12", command: null, note: null, url: null, excerpt: "const ENVIRONMENTS = 1;", clipped: false, redacted: false }],
  options: [
    { label: "足す", changes: "費用が増える", compare: [{ name: "費用", value: "増える" }], sample: null },
    { label: "足さない", changes: "待つ", compare: [{ name: "費用", value: "変わらない" }], sample: null },
  ],
  recommendation: { option: "足さない", reason: "待ちは 1 日" },
  changes_if: null,
  reversible: "後から足せる",
  asked_at: "2026-12-13T14:00:00.000Z",
};

type World = ReturnType<typeof world>;

const requestOf = (over: Partial<ApprovalRequest> = {}): ApprovalRequest => ({ container_id: SES, repository: "acme/web", issue: 12, pr: 80, step: "approve_requirement", what: "絞り込みを作ってよいか", digest: DIGEST, material: MATERIAL, ...over });
const place = (digests: string[]) => ({ container_id: SES, repository: "acme/web", digests });

const shapeOf = (name: string) => OPERATIONS.find((op) => op.name === name)?.result as z.ZodType;
const listed = async (w: World, item: object = { state: "waiting" }, principal = human(OWNER)) => (await w.read(principal, "approvals.list", item)).items;
const detail = async (w: World, approval_id: unknown, principal = human(OWNER)) => (await w.read(principal, "approvals.get", { approval_id })).item;
// フロントは、読んだ依頼の行の版を付けて答える
const versionOf = (w: World, approval_id: unknown): unknown => w.table.rows("decisions").find((r) => r["sk"] === `APPROVAL#${String(approval_id)}`)?.["version"] ?? 1;
const answerTo = (w: World, approval_id: unknown, item: object, principal = human(OWNER)) => w.call(principal, "approvals.answer", { approval_id, version: versionOf(w, approval_id), material_digest: DIGEST, ...item });

function sessionWorld(options: Parameters<typeof world>[0] = {}) {
  const w = world(options);
  w.session();
  return w;
}

// 要求の承認を待つセッションと、その依頼
async function requested(w: World = sessionWorld(), over: Partial<ApprovalRequest> = {}) {
  expect(await w.requestApproval(requestOf(over))).toBe("recorded");
  const [row] = await listed(w);
  const id = row?.["approval_id"];
  return { w, id, answer: (item: object, principal = human(OWNER)) => answerTo(w, id, item, principal) };
}

describe("承認を取り直す依頼（#3721）", () => {
  const reaskedBy = (reask: string | null): ApprovalMaterial => ({ ...MATERIAL, merge: { pulls: [], head: null, into: null, deploys_checked: [], risks: [], reask } });

  it.each(["approve_requirement", "approve_design", "approve_merge", "release", "release_pull"])("%s でも、理由があれば一覧と詳細に印を付け、題と要約値は変えず、同じ依頼を 2 行にしない", async (step) => {
    const what = "長い題".repeat(100);
    const { w, id } = await requested(sessionWorld(), { step, what, material: reaskedBy("main と衝突し、先頭が変わった") });
    await w.requestApproval(requestOf({ step, what, material: reaskedBy("main と衝突し、先頭が変わった") }));
    const same = { reasked: true, title: what.slice(0, 200), material_digest: DIGEST };
    expect(await listed(w)).toEqual([expect.objectContaining(same)]);
    const item = await detail(w, id);
    expect(item).toMatchObject(same);
    expect(shapeOf("approvals.get").safeParse({ ok: true, item }).error).toBeUndefined();
  });

  it.each([["merge が無い", MATERIAL], ["理由が無い", reaskedBy(null)], ["理由が空", reaskedBy("")]])("%s 依頼には印を付けない", async (_name, material) => {
    const { w } = await requested(sessionWorld(), { material });
    expect(await listed(w)).toEqual([expect.objectContaining({ reasked: false })]);
  });
});

describe("承認の依頼を作る（F11）", () => {
  it("資料を受けて依頼を作り、一覧と 1 件で読める", async () => {
    const pullRequest: GithubApp["pullRequest"] = async (_installation, repository, number) => ({ head_sha: HEAD, changed_files: repository === "acme/Web" && number === 80 ? 3 : 0, changed_lines: 40, ci: "success" });
    const { w, id } = await requested(sessionWorld({ pullRequest }));
    const rows = await listed(w);
    // 版は、作る書き込みと、知らせて印を消す書き込みの 2 回分
    expect(rows).toEqual([expect.objectContaining({ gate: "requirement", title: "絞り込みを作ってよいか", issues: ["acme/web#12"], project_id: PRJ, state: "waiting", waiting_since: new Date(w.now.ms).toISOString(), organizer_id: null, version: 2 })]);
    const item = await detail(w, id);
    expect(item).toMatchObject({ can_answer: true, material_digest: DIGEST, material: MATERIAL, delivery: null, answer: null, pull_request: { url: "https://github.com/acme/web/pull/80", github: { head_sha: HEAD, changed_files: 3, changed_lines: 40, ci: "success" } } });
    expect(shapeOf("approvals.get").safeParse({ ok: true, item }).error).toBeUndefined();
    expect(shapeOf("approvals.list").safeParse({ ok: true, items: rows, next_cursor: null }).error).toBeUndefined();
  });

  it.each([
    ["approve_requirement", "requirement"],
    ["approve_design", "design"],
    ["approve_merge", "merge"],
    ["approve_rollout", "other"],
  ])("区分は工程の名前で決める: %s → %s", async (step, gate) => {
    const { w } = await requested(sessionWorld(), { step, what: "要求の承認です" });
    expect(await listed(w)).toEqual([expect.objectContaining({ gate })]);
  });

  // 設計の承認は人だけが答え、設計書とモックの項目を伏せ字と URL の掃除を通して残す（#2697）
  it("`approve_design` の依頼は区分 design になり、設計書とモックを読んで、変更要求を NDF へ渡せる", async () => {
    const url = `https://github.com/acme/web/blob/${HEAD}/docs/a.md`;
    const designs: NonNullable<ApprovalMaterial["designs"]> = [
      { state: "known", issue: 12, pr: 80, title: "絞り込み", chapters: [{ path: "docs/a.md", chapter: "絞り込み", change: `[redacted]`, url }], mocks: [{ path: "docs/mock/a.png", screen: "一覧・PC", url }], changes: [] },
    ];
    const secret = `ghp_${"A1b2".repeat(9)}`;
    const sent = [{ ...designs[0]!, chapters: [{ path: "docs/a.md", chapter: "絞り込み", change: secret, url }] }] as typeof designs;
    const { w, id, answer } = await requested(sessionWorld(), { step: "approve_design", pr: null, material: { ...MATERIAL, designs: sent } });
    const item = await detail(w, id);
    expect(item).toMatchObject({ gate: "design", can_answer: true, answerable: true, material: { designs } });
    expect(shapeOf("approvals.get").safeParse({ ok: true, item }).error).toBeUndefined();
    expect(await answer({ answer: "request_changes", reason: "並び順を直す" })).toMatchObject({ ok: true });
    expect(await w.answers()).toEqual([expect.objectContaining({ digest: DIGEST, word: "request_changes", reason: "並び順を直す" })]);
  });

  it("リリースの資料の `designs` は、状態の違う Issue をそのまま残す。項目の無い前の版の資料には足さない", async () => {
    const approved = { pull: "https://github.com/acme/web/pull/58", commit: HEAD };
    const designs: NonNullable<ApprovalMaterial["designs"]> = [
      { state: "known", issue: 38, pr: 60, title: "送る", approved, chapters: [], mocks: [], changes: [{ path: "docs/a.md", removed: false, diff: "-古い\n+新しい", url: `https://github.com/acme/web/blob/${HEAD}/docs/a.md` }] },
      { state: "none", issue: 35, pr: 61, title: "件数", approved, detail: "変わった所は無い" },
      { state: "unavailable", issue: null, pr: 62, title: null, reason: "記録が無い" },
    ];
    const told = await requested(sessionWorld(), { step: "release", issue: null, pr: null, material: { ...MATERIAL, designs } });
    expect(await detail(told.w, told.id)).toMatchObject({ gate: "release", material: { designs } });
    const old = await requested(sessionWorld(), { step: "release", issue: null, pr: null });
    expect((await detail(old.w, old.id))["material"]).toEqual(MATERIAL);
    expect(await old.answer({ answer: "approved" })).toMatchObject({ ok: true });
  });

  it("チケットの管理先を行に残し、1 件の応答で返す。届かない依頼には付けない（#2359）", async () => {
    const tracker = { kind: "redmine" as const, url: "https://redmine.example.com" };
    const { w, id } = await requested(sessionWorld(), { tracker });
    const item = await detail(w, id);
    expect(item).toMatchObject({ tracker });
    expect(shapeOf("approvals.get").safeParse({ ok: true, item }).error).toBeUndefined();
    const plain = await requested();
    expect(await detail(plain.w, plain.id)).not.toHaveProperty("tracker");
  });

  it("1 行に収まらない資料も分けて置き、そのまま読める", async () => {
    // gzip で縮まない文字の並び
    let seed = 1;
    const diff = Array.from({ length: 700_000 }, () => String.fromCharCode(97 + ((seed = (seed * 48271) % 2147483647) % 26))).join("");
    const { w, id } = await requested(sessionWorld(), { material: { ...MATERIAL, diff, truncated: ["diff"] } });
    expect(w.table.rows("decisions").filter((r) => String(r["sk"]).startsWith("MATERIAL#")).length).toBeGreaterThan(1);
    expect((await detail(w, id))["material"]).toMatchObject({ diff, truncated: ["diff"] });
  });

  it("秘密の形の値を伏せ、URL は替えずに置く", async () => {
    const page = "https://staging.example.com/members?tab=all";
    const token = `ghp_${"A1b2".repeat(9)}`;
    const { w, id } = await requested(sessionWorld(), { what: `${page} を見る`, material: { ...MATERIAL, summary: `[資料](${page})`, diff: `+${page}`, merge: { pulls: [], head: null, into: null, deploys_checked: [], risks: [token], reask: null } } });
    const item = await detail(w, id);
    expect(item).toMatchObject({ title: `${page} を見る`, material: { summary: `[資料](${page})`, diff: `+${page}`, merge: { risks: ["[redacted]"] } } });
    expect(JSON.stringify(item)).not.toContain("ghp_");
  });

  it("要求の承認の資料は、秘密の形の値を伏せ、URL は替えずに返し、持ち主が承認できる（#1960）", async () => {
    const page = "https://staging.example.com/members?tab=all";
    const token = `ghp_${"A1b2".repeat(9)}`;
    const told = { purpose: `${page} を見る`, acceptance_criteria: ["月で絞れる", token], unchanged: [page], decisions: [{ decide: token, recommendation: page, reason: "1 回で済む" }], approved_criteria: [token] };
    const { w, id, answer } = await requested(sessionWorld(), { step: "approve_requirement", pr: null, material: { ...MATERIAL, ...told } });
    const item = await detail(w, id);
    expect(item).toMatchObject({
      gate: "requirement",
      can_answer: true,
      material: { purpose: `${page} を見る`, acceptance_criteria: ["月で絞れる", "[redacted]"], unchanged: [page], decisions: [{ decide: "[redacted]", recommendation: page, reason: "1 回で済む" }], approved_criteria: ["[redacted]"] },
    });
    expect(shapeOf("approvals.get").safeParse({ ok: true, item }).error).toBeUndefined();
    expect(await answer({ answer: "approved" })).toMatchObject({ ok: true });
  });

  describe("要求の承認の取り直し（#2560）", () => {
    // 要求の承認を 1 件出し、answer があれば人が答えて、待ちが解けるまで進める。答えが無ければ取り消しになる
    async function requirement(w: World, digest: string, material: Partial<ApprovalMaterial>, answer: object | null, over: Partial<ApprovalRequest> = {}) {
      w.now.ms += 60_000;
      const { id } = await requested(w, { step: "approve_requirement", pr: null, digest, material: { ...MATERIAL, ...material }, ...over });
      const read = (await detail(w, id))["material"];
      if (answer !== null) expect(await answerTo(w, id, { material_digest: digest, ...answer })).toMatchObject({ ok: true });
      await w.answers();
      await w.waits([place([])]);
      expect(await detail(w, id)).toMatchObject({ state: answer === null ? "canceled" : "answered" });
      return read;
    }
    const digestOf = (n: number) => String(n).repeat(64);
    const approved = { answer: "approved" };

    it("人が最後に承認した要求の承認の受け入れ条件を、資料に入れて返す。却下と取り消しの依頼は使わない", async () => {
      const w = sessionWorld();
      expect(await requirement(w, digestOf(1), { acceptance_criteria: ["年で絞れる"] }, approved)).not.toHaveProperty("approved_criteria");
      await requirement(w, digestOf(2), { acceptance_criteria: ["月で絞れる"], truncated: ["acceptance_criteria"] }, approved);
      await requirement(w, digestOf(3), { acceptance_criteria: ["日で絞れる"] }, { answer: "request_changes", reason: "細かすぎる" });
      await requirement(w, digestOf(4), { acceptance_criteria: ["週で絞れる"] }, null);
      // NDF が知らせた値より、承認の記録を採る
      expect(await requirement(w, digestOf(5), { acceptance_criteria: ["月と店で絞れる"], approved_criteria: ["週で絞れる"] }, null)).toMatchObject({ acceptance_criteria: ["月と店で絞れる"], approved_criteria: ["月で絞れる"], truncated: ["approved_criteria"] });
    });

    it("別の Issue の要求の承認と、同じ Issue のほかの承認は、前の承認として扱わない", async () => {
      const w = sessionWorld();
      await requirement(w, digestOf(1), { acceptance_criteria: ["年で絞れる"] }, approved, { issue: 13 });
      await requirement(w, digestOf(2), { acceptance_criteria: ["月で絞れる"] }, approved, { step: "approve_rollout" });
      expect(await requirement(w, digestOf(3), { acceptance_criteria: ["日で絞れる"] }, null)).not.toHaveProperty("approved_criteria");
    });
  });

  it("GitHub から読めなくても、資料は読める", async () => {
    for (const pullRequest of [async () => "unreadable" as const, async () => Promise.reject(new Error("届かない"))]) {
      const { w, id } = await requested(sessionWorld({ pullRequest }));
      expect(await detail(w, id)).toMatchObject({ material: MATERIAL, pull_request: { url: "https://github.com/acme/web/pull/80", github: null } });
    }
  });

  it("依頼の PR と、資料の含む PR のうち同じリポジトリのもののタイトルを GitHub から読んで返す", async () => {
    const asked: number[][] = [];
    const pullTitles: GithubApp["pullTitles"] = async (_installation, _repository, numbers) => {
      asked.push([...numbers]);
      return new Map([
        [80, "Release: 2026.12.18"],
        [36, "請求の一覧を月で絞り込む"],
      ]);
    };
    const merge = { pulls: ["https://github.com/acme/web/pull/36", "https://github.com/acme/web/pull/37", "https://github.com/acme/other/pull/5", "含む PR は見つからなかった"], head: HEAD, into: "main", deploys_checked: [], risks: [], reask: null };
    const { w, id } = await requested(sessionWorld({ pullTitles }), { step: "approve_merge", material: { ...MATERIAL, merge } });
    const item = await detail(w, id);
    // 読めなかった #37 は入らず、ほかのリポジトリの PR は聞かない
    expect(asked).toEqual([[80, 36, 37]]);
    expect(item["pull_titles"]).toEqual([
      { number: 80, title: "Release: 2026.12.18" },
      { number: 36, title: "請求の一覧を月で絞り込む" },
    ]);
    expect(shapeOf("approvals.get").safeParse({ ok: true, item }).error).toBeUndefined();
  });

  it("PR のタイトルが読めなくても、資料は読める", async () => {
    for (const pullTitles of [async () => "unreadable" as const, async () => Promise.reject(new Error("届かない"))]) {
      const { w, id } = await requested(sessionWorld({ pullTitles }));
      expect(await detail(w, id)).toMatchObject({ material: MATERIAL, pull_titles: [] });
    }
  });

  it("見えない人には、無い依頼と同じ答えを返す（I2）", async () => {
    const { w, id, answer } = await requested();
    expect(await w.read(human(OUTSIDER), "approvals.get", { approval_id: id })).toMatchObject(refusal(404, "not_found"));
    expect(await w.read(human(OWNER), "approvals.get", { approval_id: `apr_${uuid(0xdead)}` })).toMatchObject(refusal(404, "not_found"));
    expect(await w.read(human(OUTSIDER), "approvals.list", { state: "waiting", project_ids: [PRJ] })).toMatchObject(refusal(404, "not_found"));
    expect(await listed(w, { state: "waiting" }, human(OUTSIDER))).toEqual([]);
    expect(await answer({ answer: "approved" }, human(OUTSIDER))).toMatchObject(refusal(404, "not_found"));
    expect((await w.read(human(OUTSIDER), "waiting_counts.get", {})).item).toEqual({ waiting: 0, stopped: 0 });
  });
});

describe("人が今答えられる承認だけを出す（#1107）", () => {
  // 資料の先頭は、NDF が書く短い SHA
  const MERGE: ApprovalMaterial["merge"] = { pulls: ["#80"], head: HEAD.slice(0, 8), into: "main", deploys_checked: [], risks: [], reask: null };
  const merging = (pullRequest: GithubApp["pullRequest"]) => requested(sessionWorld({ pullRequest }), { step: "approve_merge", material: { ...MATERIAL, merge: MERGE } });
  const now = (over: Partial<PullNow>): GithubApp["pullRequest"] => async () => ({ head_sha: HEAD, changed_files: 1, changed_lines: 1, ci: "success", ...over });
  const counted = async (w: World) => (await w.read(human(OWNER), "waiting_counts.get", {})).item;

  it("先頭が資料と同じで CI が success の承認は、答えられるとして一覧と詳細に出し、数え、知らせる", async () => {
    const { w, id } = await merging(now({}));
    expect(await listed(w)).toEqual([expect.objectContaining({ approval_id: id, answerable: true })]);
    expect(await detail(w, id)).toMatchObject({ answerable: true });
    expect(await counted(w)).toEqual({ waiting: 1, stopped: 0 });
    expect(w.table.rows("notices")).toHaveLength(1);
  });

  it("CI が待っている相手は判定の中だけで使い、詳細の返しに載せない", async () => {
    const { w, id } = await merging(now({ waiting_on: "own" }));
    const item = await detail(w, id);
    expect(item).toMatchObject({ answerable: true });
    expect(shapeOf("approvals.get").safeParse({ ok: true, item }).error).toBeUndefined();
  });

  it("待っている承認は、通知が期限で消えても、一覧と数に残り、答えられる", async () => {
    const { w, id } = await merging(now({}));
    const [notice] = w.table.rows("notices");
    expect(notice?.["expire_at"]).toBe(Math.floor(Date.parse(String(notice?.["occurred_at"])) / 1000) + 90 * 86_400);
    w.table.remove("notices", { pk: String(notice?.["pk"]), sk: String(notice?.["sk"]) });
    expect(w.table.rows("notices")).toEqual([]);
    expect(await listed(w)).toEqual([expect.objectContaining({ approval_id: id, answerable: true })]);
    expect(await counted(w)).toEqual({ waiting: 1, stopped: 0 });
  });

  it.each([
    ["先頭が資料と違う", "head_moved", now({ head_sha: "f".repeat(40) })],
    ["CI が動いている", "ci_pending", now({ ci: "pending", waiting_on: "others" })],
    ["承認のチェックだけを待つのに、CI が待ちと読まれた（#3671）", "ci_pending_own", now({ ci: "pending", waiting_on: "own" })],
    ["CI が落ちた", "ci_failure", now({ ci: "failure" })],
    ["CI が無い", "ci_none", now({ ci: "none" })],
    ["PR を読めない", "unreadable", async () => "unreadable" as const],
    ["GitHub に届かない", "unreadable", async () => Promise.reject(new Error("届かない"))],
  ])("%s承認は、答えられないとして返し、数えず、理由 %s が分かる", async (_name, reason, pullRequest) => {
    const { w, id } = await merging(pullRequest);
    const row = (await loadApproval(w.db, PRJ, String(id)))!.row;
    expect(await withheldReasonNow({ db: w.db, github: { pullRequest } as unknown as GithubApp }, row, await waitingApprovals(w.db, PRJ), w.now.ms)).toBe(reason);
    expect(await listed(w)).toEqual([expect.objectContaining({ approval_id: id, answerable: false })]);
    expect(await detail(w, id)).toMatchObject({ answerable: false });
    expect(await counted(w)).toEqual({ waiting: 0, stopped: 0 });
  });

  it("PR を持たない質問とリリースの確認は、GitHub を読まずに答えられる", async () => {
    const pullRequest = async () => Promise.reject(new Error("読まない"));
    const { w } = await requested(sessionWorld({ pullRequest }), { pr: null, step: "release", issue: null });
    expect(await listed(w)).toEqual([expect.objectContaining({ gate: "release", answerable: true })]);
    expect(await counted(w)).toEqual({ waiting: 1, stopped: 0 });
    expect(w.table.rows("notices")).toHaveLength(1);
  });

  it("答えた後の依頼は、答えられないとして返す", async () => {
    const { w, answer } = await merging(now({}));
    expect(await answer({ answer: "approved" })).toMatchObject({ ok: true });
    expect(await listed(w, {})).toEqual([expect.objectContaining({ state: "answered", answerable: false })]);
  });
});

describe("承認に答える（F12）", () => {
  it("承認を 1 回だけ確定し、答えと送達の待ちを残す（I4）", async () => {
    const { w, id, answer } = await requested();
    const results = await Promise.all([answer({ answer: "approved" }), answer({ answer: "request_changes", reason: "直して" })]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok)).toMatchObject(refusal(409, "state_mismatch"));
    expect(await detail(w, id)).toMatchObject({ state: "answered", version: 3, delivery: "pending", can_answer: false, waiting_since: null, answer: { answered_by_name: "acme-dev" } });
    expect(await listed(w)).toEqual([]);
    expect(await listed(w, {})).toEqual([expect.objectContaining({ approval_id: id, state: "answered" })]);
    expect((await w.read(human(OWNER), "waiting_counts.get", {})).item).toEqual({ waiting: 0, stopped: 0 });
  });

  it("差し戻しの理由を残す", async () => {
    const { w, id, answer } = await requested();
    expect(await answer({ answer: "request_changes" })).toMatchObject({ ok: false, status: 400 });
    expect(await answer({ answer: "request_changes", reason: "戻り先を書く" })).toMatchObject({ ok: true, item: { state: "answered", version: 3 } });
    expect(await detail(w, id)).toMatchObject({ answer: { word: "request_changes", reason: "戻り先を書く" } });
  });

  it("委任は答えられない（I4）", async () => {
    const { w, id, answer } = await requested();
    expect(await answer({ answer: "approved" }, delegation(OWNER))).toMatchObject({ status: 403, reason: "human_only" });
    expect(await detail(w, id)).toMatchObject({ state: "waiting" });
    // 委任は読めるが、答えられるとは示さない
    expect(await detail(w, id, delegation(OWNER))).toMatchObject({ can_answer: false });
  });

  it("マシンの持ち主でなければ、読めるが答えられない", async () => {
    const { w, id, answer } = await requested();
    expect(await detail(w, id, human(MEMBER))).toMatchObject({ can_answer: false, material: MATERIAL });
    expect(await answer({ answer: "approved" }, human(MEMBER))).toMatchObject(refusal(403, "not_machine_owner"));
  });

  it("起票しない答えと、やめた答え（課題を外す）は受けない", async () => {
    const { answer } = await requested();
    expect(await answer({ answer: "rejected" })).toMatchObject(refusal(400, "item_invalid"));
    expect(await answer({ answer: "drop" })).toMatchObject({ ok: false, status: 400 });
  });

  it("読んだ後に要約値が変わった承認には、答えを確定しない（I5）", async () => {
    const { w, id, answer } = await requested();
    expect(await answer({ answer: "approved", material_digest: CHANGED })).toMatchObject(refusal(409, "version_mismatch"));
    // NDF が別の中身の承認で待つようになった。前の依頼は取り消し、新しい依頼を求める
    expect(await w.waits([place([CHANGED])])).toEqual({ approvals_wanted: [{ container_id: SES, digest: CHANGED }] });
    expect(await answer({ answer: "approved", version: 2 })).toMatchObject(refusal(409, "state_mismatch"));
    expect(await w.requestApproval(requestOf({ digest: CHANGED }))).toBe("recorded");
    expect((await listed(w))[0]?.["approval_id"]).not.toBe(id);
    expect(await detail(w, id)).toMatchObject({ state: "canceled", answer: null });
  });
});

describe("答えた直後に PC を起こす（#1343）", () => {
  const VERIFY_MATERIAL: ApprovalMaterial = {
    summary: null,
    design_review: null,
    diff: null,
    merge: null,
    verify: {
      question_id: QUESTION,
      title: "ログインできること",
      target: { ref: "#123", title: "ログインを足す", version: "nd ランタイム 0.14.0" },
      purpose: "閉じられる",
      why_you: "本人の認証が要る",
      cost: "約 5 分",
      preparation: "設定があること",
      steps: [{ open: "設定", do: "保存する", expect: "1 行増える" }],
      rollback: "行を消す",
      asked_at: "2026-12-17T21:00:00.000Z",
    },
    unknown_fields: [],
    truncated: [],
  };
  const ASK_MATERIAL: ApprovalMaterial = { summary: null, design_review: null, diff: null, merge: null, ask: ASK, unknown_fields: [], truncated: [] };
  // 持ち主のマシンが WebSocket でつながっている世界で、依頼を 1 つ待たせる
  async function waitingOn(request: ApprovalRequest) {
    const connections = fakeConnections();
    const w = sessionWorld({ connections });
    w.table.seed("local", writeRow(connectionCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, machine_id: MCH, connection_id: "conn-1", connected_at: new Date(w.now.ms).toISOString(), expire_at: Math.floor(w.now.ms / 1000) + 3600 }));
    await w.waits([place([DIGEST])]);
    expect(await w.requestApproval(request)).toBe("recorded");
    const [row] = await listed(w);
    return { w, connections, id: row?.["approval_id"] };
  }

  it.each([
    ["承認", requestOf(), { answer: "approved" }],
    ["`ndf ask` の質問", requestOf({ issue: null, pr: null, step: "ask", what: ASK.question, material: ASK_MATERIAL }), { answer: "reply", option: "足さない" }],
    ["検証依頼", requestOf({ issue: 123, pr: null, step: "ask_verification", what: "ログインできること", material: VERIFY_MATERIAL }), { answer: "as_expected" }],
  ])("%s に答えて直後に読むと、そのマシンへ wake を 1 回送る", async (_name, request, item) => {
    const { w, connections, id } = await waitingOn(request);
    await detail(w, id);
    // 答える前に読んでも起こさない
    expect(connections.posted).toEqual([]);
    expect(await answerTo(w, id, item)).toMatchObject({ ok: true });
    expect(await detail(w, id)).toMatchObject({ state: "answered", delivery: "pending" });
    expect(connections.posted).toEqual([{ connectionId: "conn-1", data: '{"type":"wake"}' }]);
  });

  it("答えてから時間が経った後と、PC が受け取った後と、持ち主でない人の読み出しでは起こさない", async () => {
    const { w, connections, id } = await waitingOn(requestOf());
    expect(await answerTo(w, id, { answer: "approved" })).toMatchObject({ ok: true });
    await detail(w, id, human(MEMBER));
    await detail(w, id, delegation(OWNER));
    expect(connections.posted).toEqual([]);
    w.now.ms += 10_000;
    await detail(w, id);
    expect(connections.posted).toEqual([]);
    w.now.ms -= 10_000;
    await w.answers();
    expect(await detail(w, id)).toMatchObject({ delivery: "delivering" });
    expect(connections.posted).toEqual([]);
  });
});

// スプリントとレーンの廃止（#632）の前に保存された依頼。sprint_id と lane_id を持ち、origin を持たない
describe("廃止したスプリントの前の承認を読む", () => {
  const OLD = `apr_${uuid(0x77)}` as const;
  const ANSWER = uuid(0x78);
  const ids = { schema_version: 1 as const, incarnation: INC };

  function seeded(over: Partial<ApprovalRow>) {
    const w = world();
    const at = "2026-11-01T00:00:00.000Z";
    const row = { ...ids, version: 2, approval_id: OLD, project_id: PRJ, sprint_id: `spr_${uuid(0x79)}`, lane_id: `lane_${uuid(0x7a)}`, issue: "acme/web#12", pr: 80, gate: "design", title: "絞り込みを作ってよいか", material_digest: DIGEST, state: "answered", ...over } as ApprovalRow;
    w.table.seed("decisions", writeRow(approvalCodec, row));
    w.table.seed("decisions", writeRow(approvalRefCodec, { ...ids, approval_id: OLD, project_id: PRJ }));
    for (const part of materialParts(OLD, MATERIAL)) w.table.seed("decisions", writeRow(materialPartCodec, { ...ids, ...part }));
    if (row.answer_id !== undefined) w.table.seed("decisions", writeRow(answerCodec, { ...ids, version: 1, answer_id: ANSWER, project_id: PRJ, parent_id: OLD, word: "drop", material_digest: DIGEST, answered_by: { kind: "human", user_id: OWNER }, answered_at: at }));
    return w;
  }

  it("答え終わった依頼を、資料と前の答え（課題を外す）と一緒に読める", async () => {
    const w = seeded({ answer_id: ANSWER });
    const rows = await listed(w, {});
    expect(rows).toEqual([expect.objectContaining({ approval_id: OLD, issues: ["acme/web#12"], state: "answered", place: null })]);
    const item = await detail(w, OLD);
    expect(item).toMatchObject({ material: MATERIAL, can_answer: false, pull_request: { url: "https://github.com/acme/web/pull/80" }, answer: { word: "drop", answered_by_name: "acme-dev" } });
    expect(shapeOf("approvals.list").safeParse({ ok: true, items: rows, next_cursor: null }).error).toBeUndefined();
    expect(shapeOf("approvals.get").safeParse({ ok: true, item }).error).toBeUndefined();
  });

  it("答える前の依頼は取り消しとして読め、待ちの数に入らず、答えられない", async () => {
    const w = seeded({ state: "waiting", waiting_since: "2026-11-01T00:00:00.000Z" });
    expect(await listed(w)).toEqual([]);
    expect(await listed(w, { state: "canceled" })).toEqual([expect.objectContaining({ approval_id: OLD, state: "canceled" })]);
    expect((await w.read(human(OWNER), "waiting_counts.get", {})).item).toEqual({ waiting: 0, stopped: 0 });
    expect(await detail(w, OLD)).toMatchObject({ state: "canceled", can_answer: false, material: MATERIAL, answer: null });
    expect(await answerTo(w, OLD, { answer: "approved", version: 2 })).toMatchObject(refusal(409, "state_mismatch"));
  });
});

describe("過去の設計の承認を読む（#1961）", () => {
  it("回答した区分 design の行を、履歴の一覧と 1 件で、区分・資料・答えと一緒に読める", async () => {
    const { w, id, answer } = await requested(sessionWorld(), { pr: null });
    expect(await answer({ answer: "approved" })).toMatchObject({ ok: true });
    // 前に作られた行と同じ区分にする
    const row = w.table.rows("decisions").find((r) => r["sk"] === `APPROVAL#${String(id)}`)!;
    w.table.seed("decisions", { ...row, gate: "design" });
    const rows = await listed(w, { state: "answered" });
    expect(rows).toEqual([expect.objectContaining({ approval_id: id, gate: "design", state: "answered" })]);
    const item = await detail(w, id);
    expect(item).toMatchObject({ gate: "design", can_answer: false, material: MATERIAL, answer: { word: "approved", answered_by_name: "acme-dev" } });
    expect(shapeOf("approvals.list").safeParse({ ok: true, items: rows, next_cursor: null }).error).toBeUndefined();
    expect(shapeOf("approvals.get").safeParse({ ok: true, item }).error).toBeUndefined();
  });
});

describe("セッションの承認", () => {
  const NOT_FOUND = { result: "refused", reason: "not_found", next: "none" };
  // NDF が新しい項目を知らせる資料
  const TOLD: ApprovalMaterial = {
    ...MATERIAL,
    behavior_change: { state: "known", before: "選べない", after: "https://example.com/x で絞れる" },
    unverified: { state: "unavailable", reason: "回答を読めない", items: [{ what: "本番の量", impact: "遅くなる" }] },
    rollback: { state: "none", detail: "戻す手順が要らない" },
  };
  const merging = (over: Partial<ApprovalRequest> = {}) => requestOf({ step: "approve_merge", what: "本番へのマージ", material: TOLD, ...over });

  async function made() {
    // PR 80 の CI が通っていて、人が今答えられる
    const w = sessionWorld({ pullRequest: async () => ({ head_sha: HEAD, changed_files: 1, changed_lines: 1, ci: "success" }) });
    expect(await w.waits([place([DIGEST])])).toEqual({ approvals_wanted: [{ container_id: SES, digest: DIGEST }] });
    expect(await w.requestApproval(merging())).toBe("recorded");
    const [row] = await listed(w);
    return { w, id: row?.["approval_id"] };
  }

  it("コンテナの中の実行が待つ承認から依頼を 1 つ作り、持ち主にだけ置き場を返す", async () => {
    const { w, id } = await made();
    expect(await w.requestApproval(merging())).toBe("recorded");
    expect(await w.waits([place([DIGEST])])).toEqual({});
    const at = { machine_id: MCH, container_id: SES, repository: "acme/web" };
    expect(await listed(w)).toEqual([expect.objectContaining({ gate: "merge", issues: ["acme/web#12"], project_id: PRJ, place: at })]);
    const item = await detail(w, id);
    // 値がある・無し・取れなかったを見分けられ、知らせない項目は無いまま。URL は新しい項目でも替えない
    expect(item).toMatchObject({ can_answer: true, place: at, pull_request: { url: "https://github.com/acme/web/pull/80" }, material: { behavior_change: { state: "known", after: "https://example.com/x で絞れる" }, unverified: TOLD.unverified, rollback: TOLD.rollback } });
    expect(item["material"]).not.toHaveProperty("impact");
    const shape = OPERATIONS.find((op) => op.name === "approvals.get")?.result as z.ZodType;
    expect(shape.safeParse({ ok: true, item }).error).toBeUndefined();
    expect(await detail(w, id, human(MEMBER))).toMatchObject({ place: null, can_answer: false, cannot_answer_reason: "not_owner" });
    expect((await w.read(human(OWNER), "waiting_counts.get", {})).item).toEqual({ waiting: 1, stopped: 0 });
  });

  it("知らないコンテナの資料では作らず、断った理由を返す", async () => {
    const w = sessionWorld();
    expect(await w.requestApproval(merging({ container_id: `ses_${uuid(0x52)}` }))).toEqual(NOT_FOUND);
    expect(w.table.rows("decisions")).toEqual([]);
  });

  it("サブリポジトリ（同じコンテナの別のクローン）の資料は、そのリポジトリの依頼にし、持ち主がフロントで承認・却下できる（#1229）", async () => {
    for (const word of ["approved", "request_changes"] as const) {
      const w = sessionWorld({ pullRequest: async () => ({ head_sha: HEAD, changed_files: 1, changed_lines: 1, ci: "success" }) });
      expect(await w.requestApproval(merging({ repository: "acme/api" }))).toBe("recorded");
      const at = { machine_id: MCH, container_id: SES, repository: "acme/api" };
      const [row] = await listed(w);
      expect(row).toEqual(expect.objectContaining({ gate: "merge", issues: ["acme/api#12"], place: at }));
      const id = row?.["approval_id"];
      expect(await detail(w, id)).toMatchObject({ can_answer: true, place: at, pull_request: { url: "https://github.com/acme/api/pull/80" } });
      expect(await answerTo(w, id, { answer: word, ...(word === "approved" ? {} : { reason: "テストが足りない" }) })).toMatchObject({ ok: true });
      // 答えは、サブリポジトリの名前のままマシンへ渡す
      expect(await w.waits([place([DIGEST])])).toEqual({ has_approval_answers: true });
      expect(await w.answers()).toEqual([expect.objectContaining({ kind: "approval", container_id: SES, repository: "acme/api", issue: 12, word })]);
    }
  });

  // 現状固定: 書き込みが外れたら、並んだ同じ要求が書いた依頼があるかで、受けたと返すか送り直させるかを決める
  describe("依頼の書き込みが外れたとき", () => {
    it("並んだ同じ要求が先に書いていれば、受けたと返し、依頼を 2 つ作らない", async () => {
      const w = sessionWorld();
      const write = w.db.transactWrite;
      vi.spyOn(w.db, "transactWrite").mockImplementationOnce(async (items) => {
        await write(items);
        return await write(items);
      });
      expect(await w.requestApproval(merging())).toBe("recorded");
      expect(await listed(w)).toHaveLength(1);
    });

    it("書いた依頼も無ければ、受けたと返さず、マシンに送り直させる", async () => {
      const w = sessionWorld();
      const write = w.db.transactWrite;
      vi.spyOn(w.db, "transactWrite").mockImplementationOnce(async (items) => {
        await write(items);
        // 先に書いた要求の依頼は、照らし直す前に取り消されて印が消えた
        const refused = write(items);
        await refused.catch(() => undefined);
        const { pk, sk } = w.table.rows("decisions").find((r) => String(r["sk"]).startsWith("OPEN#") || String(r["pk"]).startsWith("OPEN#"))! as { pk: string; sk: string };
        await write([{ op: "delete", table: "decisions", key: { pk, sk }, condition: { kind: "exists", path: "pk" } } as never]);
        return await refused;
      });
      await expect(w.requestApproval(merging())).rejects.toThrow("セッションの承認の依頼を書けない");
      expect(w.table.rows("notices")).toEqual([]);
    });
  });

  it("別のマシンの資料では作らない", async () => {
    const w = sessionWorld();
    expect(await w.requestApproval(merging(), MEMBER_MCH, MEMBER)).toEqual(NOT_FOUND);
    expect(w.table.rows("decisions")).toEqual([]);
  });

  it("開発コンテナの承認と質問では依頼を作らず、件数にも入れず、知らせも送らない（#952）", async () => {
    const w = sessionWorld();
    for (const step of ["approve_merge", "ask"]) expect(await w.requestApproval(merging({ container_id: "dev-0", step }))).toEqual(NOT_FOUND);
    expect(await listed(w)).toEqual([]);
    expect((await w.read(human(OWNER), "waiting_counts.get", {})).item).toEqual({ waiting: 0, stopped: 0 });
    expect(w.table.rows("notices")).toEqual([]);
  });

  it("読んだ資料と要約値が違えば受けず、持ち主が答えると、待ちが解けるまで同じ指示を返す", async () => {
    const { w, id } = await made();
    expect(await answerTo(w, id, { answer: "approved", material_digest: CHANGED })).toMatchObject(refusal(409, "version_mismatch"));
    expect(await answerTo(w, id, { answer: "approved" }, human(MEMBER))).toMatchObject(refusal(403, "not_machine_owner"));
    expect(await answerTo(w, id, { answer: "request_changes", reason: "直して" })).toMatchObject({ ok: true });
    expect(await w.waits([place([DIGEST])])).toEqual({ has_approval_answers: true });
    const told = await w.answers();
    expect(told).toEqual([{ kind: "approval", answer_id: expect.any(String) as string, container_id: SES, repository: "acme/web", issue: 12, digest: DIGEST, word: "request_changes", reason: "直して" }]);
    expect(await w.answers()).toEqual(told);
    // 答えた時刻は、読める nd ランタイムにだけ付ける。前の版は、知らない項目で応答の全体を読めない（#2418）
    expect(await w.answers(true)).toEqual([{ ...told[0], answered_at: expect.stringMatching(/^20.*Z$/) as string }]);
    await w.waits([place([])]);
    expect(await detail(w, id)).toMatchObject({ state: "answered", delivery: "delivered", answer: { word: "request_changes", answered_by_name: "acme-dev" } });
    expect(await w.answers()).toEqual([]);
  });

  it("渡せなければ理由を添えて待ちに戻し、もう一度答えられる", async () => {
    const { w, id } = await made();
    await answerTo(w, id, { answer: "approved" });
    const [told] = await w.answers();
    if (told?.kind !== "approval") throw new Error("答えが無い");
    const failure = { state: "failed", answer_id: told.answer_id, container_id: told.container_id, repository: told.repository, issue: 12, digest: DIGEST, reason: "launch_failed", text: "動いていない" } as const;
    expect(await w.answerFailed({ ...failure, answer_id: uuid(0xdead) })).toBe("closed");
    expect(await w.answerFailed(failure)).toBe("recorded");
    const back = await detail(w, id);
    expect(back).toMatchObject({ state: "waiting", can_answer: true, delivery: "failed", delivery_reason: "launch_failed", delivery_text: "動いていない" });
    // 文は、マシンの持ち主本人にだけ見せる
    expect(await detail(w, id, human(MEMBER))).toMatchObject({ delivery_reason: "launch_failed", delivery_text: null });
    expect(await w.answerFailed(failure)).toBe("closed");
    expect(await answerTo(w, id, { answer: "approved", version: back["version"] })).toMatchObject({ ok: true });
  });

  // 人が答え、nd ランタイムが launch_failed を返した依頼
  async function returned() {
    const { w, id } = await made();
    await answerTo(w, id, { answer: "approved" });
    const [told] = await w.answers();
    expect(await w.answerFailed({ state: "failed", answer_id: told!.answer_id, container_id: SES, repository: "acme/web", issue: 12, digest: DIGEST, reason: "launch_failed", text: null })).toBe("recorded");
    return { w, id };
  }

  it("渡せずに待ちへ戻った依頼は、次のハートビートで 1 回だけ知らせる（#1978）", async () => {
    const { w, id } = await returned();
    expect(w.table.rows("notices")).toHaveLength(1);
    await w.waits([place([DIGEST])]);
    await w.waits([place([DIGEST])]);
    expect(w.table.rows("notices").map((row) => row["target_id"])).toEqual([id, id]);
  });

  it("渡せずに戻った後に待ちが消えた依頼は、取り消して知らせない（#1978）", async () => {
    const { w, id } = await returned();
    await w.waits([place([])]);
    expect(await detail(w, id)).toMatchObject({ state: "canceled" });
    expect(w.table.rows("notices")).toHaveLength(1);
  });

  it.each([
    ["別の承認に替わった", (w: World) => w.waits([place([CHANGED])])],
    ["コンテナが消えた", (w: World) => w.waits([], [])],
    ["マシンの登録を解除した", (w: World) => closeMachineApprovals(w.db, MCH, w.now.ms, w.log)],
  ])("待ちが解けた依頼は取り消し、答えを受けない（I4）: %s", async (_name, release) => {
    const { w, id } = await made();
    await release(w);
    expect(await detail(w, id)).toMatchObject({ state: "canceled", can_answer: false });
    expect(await answerTo(w, id, { answer: "approved", version: 2 })).toMatchObject(refusal(409, "state_mismatch"));
  });

  it("待っている間に一覧から外れて取り消された依頼は、一覧に戻れば資料を求め直し、答えられる依頼として出直す（#3539）", async () => {
    const { w, id } = await made();
    await w.waits([place([])]);
    expect(await detail(w, id)).toMatchObject({ state: "canceled" });
    expect(await w.waits([place([DIGEST])])).toEqual({ approvals_wanted: [{ container_id: SES, digest: DIGEST }] });
    w.now.ms += 60_000;
    expect(await w.requestApproval(merging())).toBe("recorded");
    const rows = await listed(w);
    expect(rows).toEqual([expect.objectContaining({ state: "waiting", answerable: true })]);
    expect(rows[0]?.["approval_id"]).not.toBe(id);
    expect(await answerTo(w, rows[0]?.["approval_id"], { answer: "approved" })).toMatchObject({ ok: true });
  });

  describe("依頼を出した実行が待たなくなった依頼（#1181）", () => {
    const counted = async (w: World) => (await w.read(human(OWNER), "waiting_counts.get", {})).item;
    // 計画を移した先のコンテナ（別のマシン MCH2 の上）
    const MOVED = `ses_${uuid(0x53)}`;

    it("待ちの行が無い依頼は、一覧で答えられないとし、件数に入れず、開くと理由を出す", async () => {
      const { w, id } = await made();
      // 依頼を出したコンテナの待ちの行だけが無くなった（計画を止めて別の場所へ移したなど）
      await w.db.transactWrite([{ op: "delete", table: "decisions", key: { pk: `MACHINE#${MCH}`, sk: `OPEN#${SES}#${DIGEST}` }, condition: { kind: "exists", path: "pk" }, onConflict: "fail" } as never]);
      expect(await listed(w)).toEqual([expect.objectContaining({ approval_id: id, state: "waiting", answerable: false })]);
      expect(await counted(w)).toEqual({ waiting: 0, stopped: 0 });
      expect(await detail(w, id)).toMatchObject({ state: "waiting", answerable: false, can_answer: false, cannot_answer_reason: "not_waiting" });
      expect(await detail(w, id, human(MEMBER))).toMatchObject({ can_answer: false, cannot_answer_reason: "not_waiting" });
      expect(await answerTo(w, id, { answer: "approved" })).toMatchObject(refusal(409, "state_mismatch"));
    });

    it("別のセッションが同じ PR の承認を待つと、前の依頼を取り消さず、それぞれに答えられる（#3558）", async () => {
      const { w, id } = await made();
      w.session({ machine_id: MCH2, session_id: MOVED as never });
      w.now.ms += 60_000;
      expect(await w.requestApproval(merging({ container_id: MOVED }), MCH2)).toBe("recorded");
      const rows = await listed(w);
      const other = rows.find((row) => row["approval_id"] !== id)?.["approval_id"];
      // フロントが 2 つをまとめられるよう、PR と資料の要約値が同じ値で並ぶ
      expect(rows).toEqual([id, other].map((approval_id) => expect.objectContaining({ approval_id, answerable: true, pr: 80, material_digest: DIGEST })));
      expect(await counted(w)).toEqual({ waiting: 2, stopped: 0 });
      expect(await answerTo(w, id, { answer: "approved" })).toMatchObject({ ok: true });
      expect(await detail(w, other)).toMatchObject({ state: "waiting", can_answer: true });
      expect(await answerTo(w, other, { answer: "approved" })).toMatchObject({ ok: true });
    });

    it("同じセッションを別の PC へ移して同じ承認を出し直すと、前の依頼を取り消して答えを受けない（#1714）", async () => {
      const { w, id } = await made();
      // 前のマシンはハートビートを送らなくなり、待ちの行が残ったまま
      w.session({ machine_id: MCH2 });
      w.now.ms += 60_000;
      expect(await w.requestApproval(merging(), MCH2)).toBe("recorded");
      const moved = (await listed(w)).find((row) => row["approval_id"] !== id)?.["approval_id"];
      expect(await listed(w)).toEqual([expect.objectContaining({ approval_id: moved, answerable: true })]);
      expect(await detail(w, id)).toMatchObject({ state: "canceled", answerable: false, can_answer: false });
      expect(await answerTo(w, id, { answer: "approved" })).toMatchObject(refusal(409, "state_mismatch"));
    });

    it("待ちの行が無い依頼は、同じプロジェクトに次の依頼ができたときに取り消す（#1714）", async () => {
      const { w, id } = await made();
      await w.db.transactWrite([{ op: "delete", table: "decisions", key: { pk: `MACHINE#${MCH}`, sk: `OPEN#${SES}#${DIGEST}` }, condition: { kind: "exists", path: "pk" }, onConflict: "fail" } as never]);
      await w.waits([place([CHANGED])]);
      expect(await w.requestApproval(merging({ digest: CHANGED, pr: 81, issue: 13 }))).toBe("recorded");
      expect(await detail(w, id)).toMatchObject({ state: "canceled", can_answer: false });
      expect((await listed(w)).map((row) => row["approval_id"])).not.toContain(id);
    });

    it("同じマシンで同じ承認を別の要約値で出し直すと、前の依頼を取り消し、前の要約値の資料を求め直さない（#1714）", async () => {
      const { w, id } = await made();
      // NDF が前の要約値を載せたまま、同じ PR の承認を出し直した
      expect(await w.waits([place([DIGEST, CHANGED])])).toEqual({ approvals_wanted: [{ container_id: SES, digest: CHANGED }] });
      w.now.ms += 60_000;
      expect(await w.requestApproval(merging({ digest: CHANGED }))).toBe("recorded");
      expect(await detail(w, id)).toMatchObject({ state: "canceled", can_answer: false });
      expect(await listed(w)).toEqual([expect.objectContaining({ answerable: true })]);
      expect(await w.waits([place([DIGEST, CHANGED])])).toEqual({});
    });

    it("別の PR の承認は、出し直しとみなさない", async () => {
      const { w, id } = await made();
      w.session({ machine_id: MCH2, session_id: MOVED as never });
      w.now.ms += 60_000;
      expect(await w.requestApproval(merging({ container_id: MOVED, pr: 81, issue: 13 }), MCH2)).toBe("recorded");
      expect(await detail(w, id)).toMatchObject({ answerable: true, can_answer: true, cannot_answer_reason: null });
    });
  });

  describe("待ちの一覧が全部かどうか（#3558）", () => {
    const UNREAD = [{ reason: "origin_unreadable" as const, count: 1 }];
    const partial = (digests: string[] = []) => ({ ...place(digests), complete: false, unread: UNREAD });
    const counted = async (w: World) => (await w.read(human(OWNER), "waiting_counts.get", {})).item;
    const readiness = (w: World, id: unknown) => readinessOf({ db: w.db, github: { pullRequest: async () => ({ head_sha: HEAD, changed_files: 1, changed_lines: 1, ci: "success" }) } as unknown as GithubApp, clock: w.clock, flags: { isOn: async () => false } }, { project_id: PRJ, target_id: String(id) });

    it.each([
      ["全部を読めた一覧（complete が真）", { complete: true }],
      ["complete を送らない前の版の一覧", {}],
    ])("%s に無い承認は、取り消す", async (_name, mark) => {
      const { w, id } = await made();
      await w.waits([{ ...place([]), ...mark }]);
      expect(await detail(w, id)).toMatchObject({ state: "canceled" });
    });

    it("リリースの承認が載る、全部を読めた一覧でも、無くなった依頼だけを閉じる（#3645）", async () => {
      const { w, id } = await made();
      const release = "e".repeat(64);
      const { approvals_wanted } = await w.waits([{ ...place([release]), complete: true }]);
      expect(approvals_wanted).toEqual([expect.objectContaining({ digest: release })]);
      expect(await detail(w, id)).toMatchObject({ state: "canceled" });
    });

    it("全部ではない一覧に無い承認は、取り消さず、理由と一緒に残す。数にも通知にも入れず、答えも受けない", async () => {
      const { w, id } = await made();
      expect(await readiness(w, id)).toBe("ready");
      expect(await w.waits([partial()])).toEqual({});
      expect(await listed(w)).toEqual([expect.objectContaining({ approval_id: id, state: "waiting", answerable: false, unconfirmed: UNREAD })]);
      expect(await detail(w, id)).toMatchObject({ state: "waiting", answerable: false, can_answer: false, cannot_answer_reason: "unconfirmed", unconfirmed: UNREAD });
      expect(shapeOf("approvals.get").safeParse(await w.read(human(OWNER), "approvals.get", { approval_id: id })).error).toBeUndefined();
      expect(await counted(w)).toEqual({ waiting: 0, stopped: 0 });
      // 通知は閉じずに待たせる。確かめられたら送る
      expect(await readiness(w, id)).toBe("later");
      expect(await answerTo(w, id, { answer: "approved" })).toMatchObject(refusal(409, "state_mismatch"));
    });

    it("理由の届かない、全部ではない一覧でも、取り消さない", async () => {
      const { w, id } = await made();
      await w.waits([{ ...place([]), complete: false }]);
      expect(await detail(w, id)).toMatchObject({ state: "waiting", cannot_answer_reason: "unconfirmed", unconfirmed: [] });
    });

    it("同じ理由の一覧が続いても、依頼を書き直さない", async () => {
      const { w, id } = await made();
      await w.waits([partial()]);
      const version = versionOf(w, id);
      await w.waits([partial()]);
      expect(versionOf(w, id)).toBe(version);
    });

    it("確かめられない依頼は、次の一覧に戻れば、同じ依頼のまま承認待ちに戻る", async () => {
      const { w, id } = await made();
      await w.waits([partial()]);
      // 一覧がまだ全部ではなくても、載っていれば確かめられている
      expect(await w.waits([partial([DIGEST])])).toEqual({});
      expect(await listed(w)).toEqual([expect.objectContaining({ approval_id: id, answerable: true, unconfirmed: null })]);
      expect(await answerTo(w, id, { answer: "approved" })).toMatchObject({ ok: true });
    });

    it("確かめられない依頼も、全部を読めた一覧に無ければ取り消す", async () => {
      const { w, id } = await made();
      await w.waits([partial()]);
      await w.waits([{ ...place([]), complete: true }]);
      expect(await detail(w, id)).toMatchObject({ state: "canceled", unconfirmed: null });
    });

    describe("読めなかったリポジトリを名前で絞れる一覧（#3868）", () => {
      const narrowed = (w: World, repositories: string[], container_id: typeof SES = SES) => w.waits([partial()], undefined, undefined, undefined, [{ container_id, repositories }]);

      it("読めたリポジトリの、一覧に無い承認は取り消す", async () => {
        const { w, id } = await made();
        await narrowed(w, ["acme/old"]);
        expect(await detail(w, id)).toMatchObject({ state: "canceled", unconfirmed: null });
      });

      it("前の一覧で確かめられない依頼になっていた承認も、読めたリポジトリのものなら取り消す", async () => {
        const { w, id } = await made();
        await w.waits([partial()]);
        await narrowed(w, ["acme/old"]);
        expect(await detail(w, id)).toMatchObject({ state: "canceled" });
      });

      it("読めなかったリポジトリの承認は、名前の大文字と小文字が違っても、確かめられない依頼として残す", async () => {
        const { w, id } = await made();
        await narrowed(w, ["acme/old", "Acme/Web"]);
        expect(await detail(w, id)).toMatchObject({ state: "waiting", unconfirmed: UNREAD });
      });

      it("ほかのセッションの名前では絞らない", async () => {
        const { w, id } = await made();
        await narrowed(w, ["acme/old"], "ses_01890a5d-ac96-774b-bcce-0000000000ff" as typeof SES);
        expect(await detail(w, id)).toMatchObject({ state: "waiting", unconfirmed: UNREAD });
      });
    });

    it("答えた後の承認は、全部ではない一覧に無くても、答えを渡し続ける", async () => {
      const { w, id } = await made();
      expect(await answerTo(w, id, { answer: "approved" })).toMatchObject({ ok: true });
      expect(await w.waits([partial()])).toEqual({ has_approval_answers: true });
      expect(await w.answers()).toEqual([expect.objectContaining({ word: "approved", digest: DIGEST })]);
    });
  });

  // NOTE: 現状固定（#3712 のリファクタリングの前に、ハートビートが承認の失敗をどこまで飲むかを固定する）。根拠は仕様でなく今の出力
  describe("ハートビートの途中の失敗（現状固定）", () => {
    const beat = (w: World, waiting: Parameters<World["waits"]>[0], over: object = {}) =>
      createApprovalMachineRoutes({ github: null }).heartbeat(grantedDb(w.db), { machineId: MCH, waiting, containers: [], now: new Date(w.now.ms).toISOString(), log: w.log, ...over });
    const errorsIn = (lines: readonly string[]) => lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line["level"] === "error");

    it("Docker に聞けなかったときは、一覧に無いコンテナの依頼を閉じない", async () => {
      const { w, id } = await made();
      expect(await beat(w, [], { containers: undefined })).toEqual({});
      expect(await detail(w, id)).toMatchObject({ state: "waiting", can_answer: true });
    });

    it("知らせられない依頼があっても、ほかの依頼を知らせ、資料を求め、まとめて 1 行のログに残す", async () => {
      const lines: string[] = [];
      const w = sessionWorld({ logSink: (line) => lines.push(line) });
      await w.requestApproval(requestOf());
      await w.requestApproval(requestOf({ issue: 13, pr: 81, digest: CHANGED }));
      const rows = w.table.rows("decisions").filter((row) => String(row["sk"]).startsWith("APPROVAL#") && row["title"] !== undefined);
      expect(rows).toHaveLength(2);
      for (const row of rows) w.table.seed("decisions", { ...row, notice_pending: true });
      const broken = rows.find((row) => row["material_digest"] === DIGEST)!["approval_id"];
      const part = w.table.rows("decisions").find((row) => row["pk"] === `APPROVAL#${String(broken)}` && row["sk"] === "MATERIAL#00")!;
      w.table.seed("decisions", { ...part, body: new Uint8Array([1]) });
      const before = w.table.rows("notices").length;
      const wanted = "d".repeat(64);
      expect(await beat(w, [place([DIGEST, CHANGED, wanted])])).toEqual({ approvals_wanted: [{ container_id: SES, digest: wanted }] });
      expect(w.table.rows("notices")).toHaveLength(before + 1);
      expect(errorsIn(lines)).toEqual([expect.objectContaining({ msg: "人を待つ承認を知らせられない", machine_id: MCH, failed_count: 1, samples: [{ approval_id: broken, error: expect.any(String) }] })]);
    });

    it("捌くよう頼めなくても、資料を求め、ログに残す", async () => {
      const lines: string[] = [];
      const w = sessionWorld({ logSink: (line) => lines.push(line) });
      const clock = { epochMs: () => { throw new TypeError("作り物の失敗"); } };
      expect(await beat(w, [place([DIGEST])], { ask: { clock, audit: () => [] } })).toEqual({ approvals_wanted: [{ container_id: SES, digest: DIGEST }] });
      expect(errorsIn(lines)).toEqual([expect.objectContaining({ msg: "依頼を捌くよう頼めない", machine_id: MCH, error: "TypeError" })]);
    });

    it("求める資料は、1 回の上限までにする", async () => {
      const digests = Array.from({ length: WAITING_APPROVALS_MAX + 1 }, (_, index) => index.toString(16).padStart(64, "0"));
      const { approvals_wanted } = await beat(sessionWorld(), [place(digests)]);
      expect(approvals_wanted).toEqual(digests.slice(0, WAITING_APPROVALS_MAX).map((digest) => ({ container_id: SES, digest })));
    });
  });

  it("止まっているか読めなかったコンテナの依頼は、待ったままにする", async () => {
    const { w, id } = await made();
    await w.waits([], [SES]);
    expect(await detail(w, id)).toMatchObject({ state: "waiting", can_answer: true });
  });

  it("リリースの確認は、Issue を持たない依頼にする", async () => {
    const w = sessionWorld();
    const material: ApprovalMaterial = { ...MATERIAL, summary: null, design_review: null, diff: null, included_pulls: { state: "known", items: [{ number: 7, title: "直した" }] } };
    expect(await w.requestApproval(merging({ issue: null, pr: null, step: "release", what: "2.4.0 を出しますか", material }))).toBe("recorded");
    const [row] = await listed(w);
    expect(row).toMatchObject({ gate: "release", issues: [], title: "2.4.0 を出しますか" });
    expect(await answerTo(w, row?.["approval_id"], { answer: "approved" })).toMatchObject({ ok: true });
    expect(await w.answers()).toEqual([expect.objectContaining({ kind: "approval", issue: null, word: "approved" })]);
  });

  it("PR を作らないリリースの承認は、出すコミットとまだ出さない変更を資料に残し、含む PR のタイトルを返す（#2306）", async () => {
    const w = sessionWorld({ pullTitles: async () => new Map([[36, "請求の一覧を月で絞り込む"]]) });
    const merge = { pulls: ["https://github.com/acme/web/pull/36"], head: HEAD, into: "タグを作る", deploys_checked: [], risks: [], reask: null };
    const told = { version: "2026.12.24-1225", unreleased: "まだ出さない変更は PR 2 件", merge };
    expect(await w.requestApproval(merging({ issue: null, pr: null, step: "release", what: "本番へ出すか", material: { ...MATERIAL, summary: null, design_review: null, diff: null, ...told } }))).toBe("recorded");
    const [row] = await listed(w);
    expect(row).toMatchObject({ gate: "release", answerable: true });
    expect(await detail(w, row?.["approval_id"] as string)).toMatchObject({ material: told, pull_request: null, pull_titles: [{ number: 36, title: "請求の一覧を月で絞り込む" }] });
  });

  it("リリースの PR の承認は、リリースの確認と別の区分にし、バージョンと GitHub ですること・PR を資料に残す", async () => {
    const w = sessionWorld();
    const told = { version: "2.4.0", on_github: "GitHub で人がマージするのを待っている" };
    const material: ApprovalMaterial = { ...MATERIAL, summary: null, design_review: null, diff: null, ...told };
    expect(await w.requestApproval(merging({ issue: null, pr: 19, step: "release_pull", what: "リリースの PR を本番へマージするか", material }))).toBe("recorded");
    const [row] = await listed(w);
    expect(row).toMatchObject({ gate: "release_pull", issues: [] });
    expect(await detail(w, row?.["approval_id"] as string)).toMatchObject({ material: told, pull_request: { url: expect.stringMatching(/\/pull\/19$/) as string } });
  });
});

describe("ndf ask の質問（#629）", () => {
  const materialOf = (ask = ASK): ApprovalMaterial => ({ summary: null, design_review: null, diff: null, merge: null, ask, unknown_fields: [], truncated: [] });
  const asking = (over: Partial<ApprovalRequest> = {}) => requestOf({ issue: null, pr: null, step: "ask", what: ASK.question, material: materialOf(), ...over });

  async function asked(ask = ASK, options: Parameters<typeof world>[0] = {}) {
    const w = sessionWorld(options);
    expect(await w.waits([place([DIGEST])])).toEqual({ approvals_wanted: [{ container_id: SES, digest: DIGEST }] });
    expect(await w.requestApproval(asking({ material: materialOf(ask) }))).toBe("recorded");
    const [row] = await listed(w);
    return { w, id: row?.["approval_id"] };
  }

  it("質問を区分 ask の依頼にし、判断資料を読め、要対応の数に入る", async () => {
    const { w, id } = await asked();
    expect(await listed(w)).toEqual([expect.objectContaining({ gate: "ask", title: ASK.question, issues: [], place: { machine_id: MCH, container_id: SES, repository: "acme/web" } })]);
    const item = await detail(w, id);
    expect(item).toMatchObject({ gate: "ask", can_answer: true, material: { ask: ASK } });
    const shape = OPERATIONS.find((op) => op.name === "approvals.get")?.result as z.ZodType;
    expect(shape.safeParse({ ok: true, item }).error).toBeUndefined();
    expect((await w.read(human(OWNER), "waiting_counts.get", {})).item).toEqual({ waiting: 1, stopped: 0 });
    // 承認と分けた文で知らせる
    expect(w.table.rows("notices").map((row) => [row["kind"], row["target_id"]])).toEqual([["question", id]]);
  });

  it("抜粋は伏せ字をもう一度通し、行と字の上限で切る", async () => {
    const secret = `ghp_${"A1b2".repeat(9)}`;
    const long = Array.from({ length: 60 }, (_, i) => `行 ${i}`).join("\n");
    const { w, id } = await asked({
      ...ASK,
      evidence: [
        { ...ASK.evidence[0]!, excerpt: `key = ${secret}` },
        { ...ASK.evidence[0]!, ref: "src/long.ts:1-60", excerpt: long, url: "https://github.com/acme/web/issues/3?token=x" },
        { ...ASK.evidence[0]!, ref: "src/wide.ts:1", excerpt: "長".repeat(4_000) + "超" },
      ],
    });
    const evidence = ((await detail(w, id))["material"] as ApprovalMaterial).ask?.evidence ?? [];
    expect(evidence[0]).toMatchObject({ redacted: true, clipped: false });
    expect(evidence[0]?.excerpt).not.toContain(secret);
    expect(evidence[1]).toMatchObject({ clipped: true, url: "https://github.com/acme/web/issues/3?token=x" });
    expect(evidence[1]?.excerpt.split("\n")).toHaveLength(48);
    expect(evidence[2]).toMatchObject({ clipped: true });
    expect(evidence[2]?.excerpt).toHaveLength(4_000);
  });

  it("リンクの資料と、切った項目の名前・減らした数を読める。置く前の掃除で切った項目の名前も足す", async () => {
    const link = { kind: "link" as const, ref: "請求の一覧の PR", command: null, note: null, url: "https://github.com/acme/api/pull/7", excerpt: "", clipped: false, redacted: false };
    // 行の上限は受け取る形に無く、置く前の掃除だけが切る
    const ask = { ...ASK, evidence: [{ ...ASK.evidence[0]!, excerpt: "行\n".repeat(60) }, link] };
    const w = sessionWorld();
    await w.waits([place([DIGEST])]);
    expect(await w.requestApproval(asking({ material: { ...materialOf(ask), truncated: ["findings"], omitted: [{ name: "findings", count: 3 }] } }))).toBe("recorded");
    const [row] = await listed(w);
    const item = await detail(w, row?.["approval_id"]);
    const material = item["material"] as ApprovalMaterial;
    expect(material.ask?.evidence.at(-1)).toEqual(link);
    expect(material).toMatchObject({ truncated: ["findings", "evidence"], omitted: [{ name: "findings", count: 3 }] });
    const shape = OPERATIONS.find((op) => op.name === "approvals.get")?.result as z.ZodType;
    expect(shape.safeParse({ ok: true, item }).error).toBeUndefined();
  });

  it("回答は選択肢か文を持ち、承認の語では答えられない。承認の依頼には回答の語で答えられない", async () => {
    const { w, id } = await asked();
    expect(await answerTo(w, id, { answer: "approved" })).toMatchObject(refusal(400, "item_invalid"));
    expect(await answerTo(w, id, { answer: "reply", option: "どれでもない" })).toMatchObject(refusal(400, "item_invalid"));
    expect(await answerTo(w, id, { answer: "reply" })).toMatchObject(refusal(400, "item_invalid"));
    expect(await answerTo(w, id, { answer: "reply", option: "足さない" }, human(MEMBER))).toMatchObject(refusal(403, "not_machine_owner"));
    const merge = await made();
    expect(await answerTo(merge.w, merge.id, { answer: "reply", reason: "足す" })).toMatchObject(refusal(400, "item_invalid"));
  });

  it("フロントの回答を、質問が回答を待たなくなるまで同じ指示で返し、1 回だけ届いたとする。答えた人と時刻を残す", async () => {
    const { w, id } = await asked();
    expect(await answerTo(w, id, { answer: "reply", option: "足さない", reason: "来週に見直す" })).toMatchObject({ ok: true });
    expect(await w.waits([place([DIGEST])])).toEqual({ has_approval_answers: true });
    const told = await w.answers();
    expect(told).toEqual([{ kind: "ask", answer_id: expect.any(String) as string, container_id: SES, repository: "acme/web", issue: null, digest: DIGEST, question_id: QUESTION, option: "足さない", note: "来週に見直す", by: "acme-dev" }]);
    // マシンが落ちて起き直しても、同じ指示を受け取り直せる
    expect(await w.answers()).toEqual(told);
    await w.waits([place([])]);
    expect(await detail(w, id)).toMatchObject({ state: "answered", delivery: "delivered", answer: { word: "reply", option: "足さない", reason: "来週に見直す", answered_by_name: "acme-dev", answered_at: new Date(w.now.ms).toISOString() } });
    expect(await w.answers()).toEqual([]);
    expect(await w.waits([place([])])).toEqual({});
  });

  const answerRowOf = (w: World) => w.table.rows("decisions").find((row) => String(row["sk"]).includes("#ANSWER#"))!;

  it("呼び名の無い今までの回答の行は、答えた人を利用者の ID で渡す（#939）", async () => {
    const { w, id } = await asked();
    await answerTo(w, id, { answer: "reply", option: "足す" });
    const { answered_by_name: name, ...before } = answerRowOf(w);
    expect(name).toBe("acme-dev");
    w.table.seed("decisions", before);
    expect(await w.answers()).toEqual([expect.objectContaining({ kind: "ask", question_id: QUESTION, option: "足す", note: null, by: OWNER })]);
  });

  it("呼び名を決めていない人の回答も確定でき、利用者の ID で渡す（#939）", async () => {
    const { w, id } = await asked();
    w.table.seed("users", { ...w.table.row("users", { pk: `USER#${OWNER}`, sk: "USER" }), display_name: "" });
    expect(await answerTo(w, id, { answer: "reply", option: "足す" })).toMatchObject({ ok: true });
    expect(await w.answers()).toEqual([expect.objectContaining({ kind: "ask", by: OWNER })]);
  });

  it("作れない答えが 1 件あっても、ほかの答えを渡し、作れなかった依頼をログに残す（#939）", async () => {
    const lines: string[] = [];
    const { w, id, digest, askId } = await made({ logSink: (line) => lines.push(line) });
    await answerTo(w, askId, { answer: "reply", option: "足す" });
    await answerTo(w, id, { answer: "approved", material_digest: digest });
    const broken = w.table.rows("decisions").find((row) => String(row["sk"]).includes("#ANSWER#") && row["parent_id"] === askId)!;
    w.table.seed("decisions", { ...broken, answered_at: "壊れた時刻" });
    expect(await w.answers()).toEqual([expect.objectContaining({ kind: "approval", digest, word: "approved" })]);
    const logged = lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line["level"] === "error" || line["level"] === 50);
    expect(logged).toEqual([expect.objectContaining({ machine_id: MCH, failed_count: 1, samples: [{ approval_id: askId, error: "Error" }] })]);
    // 直れば渡る。それまでは、ハートビートが答えのあることを知らせ続ける
    expect(await w.waits([place([DIGEST, digest])])).toEqual({ has_approval_answers: true });
    w.table.seed("decisions", broken);
    expect((await w.answers()).map((answer) => answer.kind).sort()).toEqual(["approval", "ask"]);
  });

  it("取り下げられた質問は取り消し、回答を受けない", async () => {
    const { w, id } = await asked();
    await w.waits([place([])]);
    expect(await detail(w, id)).toMatchObject({ state: "canceled", can_answer: false });
    expect(await answerTo(w, id, { answer: "reply", option: "足す", version: 2 })).toMatchObject(refusal(409, "state_mismatch"));
  });

  it("回答した後に取り下げられて渡せなければ、理由を添えて待ちに戻す", async () => {
    const { w, id } = await asked();
    await answerTo(w, id, { answer: "reply", option: "足す" });
    const [told] = await w.answers();
    if (told?.kind !== "ask") throw new Error("回答の指示が無い");
    const failure = { state: "failed", answer_id: told.answer_id, container_id: SES, repository: "acme/web", issue: null, digest: DIGEST, reason: "approval_changed", text: "取り下げ済み" } as const;
    expect(await w.answerFailed(failure)).toBe("recorded");
    expect(await detail(w, id)).toMatchObject({ state: "waiting", delivery: "failed", delivery_reason: "approval_changed" });
  });

  // セッションの承認の依頼（本番へのマージ）
  async function made(options: Parameters<typeof world>[0] = {}) {
    const { w, id: askId } = await asked(ASK, options);
    const other = "c".repeat(64);
    await w.waits([place([DIGEST, other])]);
    expect(await w.requestApproval(requestOf({ issue: 12, pr: 80, step: "approve_merge", what: "本番へのマージ", digest: other, material: MATERIAL }))).toBe("recorded");
    const row = (await listed(w)).find((r) => r["gate"] === "merge");
    return { w, id: row?.["approval_id"], digest: other, askId };
  }
});

// `ndf ask` の検証依頼（docs/nd-factory/detail/decisions.md の「検証依頼」）。中身は作り物
const VERIFY: NonNullable<ApprovalMaterial["verify"]> = {
  question_id: "fedcba9876543210fedcba9876543210",
  title: "本物の SSO の設定で、セッションから AWS にログインできること",
  target: { ref: "#123", title: "セッションのコンテナで AWS を使えるようにする", version: "nd ランタイム 0.14.0" },
  purpose: "済むと #123 を閉じられる",
  why_you: "あなたの AWS のアカウントでのログインが要る",
  cost: "約 5 分。動いているセッションには影響しない",
  preparation: "PC に AWS の SSO の設定があること",
  steps: [
    { open: "設定 → シークレット", do: "設定を貼り付けて保存する", expect: "一覧に 1 行増える" },
    { open: "新しいセッション", do: "1 のシークレットを選んで始める", expect: "会話が始まる" },
  ],
  rollback: "設定 → シークレットで、1 の行を削除する",
  asked_at: "2026-12-17T21:00:00.000Z",
};

describe("ndf ask の検証依頼（#1007）", () => {
  const materialOf = (verify = VERIFY): ApprovalMaterial => ({ summary: null, design_review: null, diff: null, merge: null, verify, unknown_fields: [], truncated: [] });

  async function requested(verify = VERIFY, truncated: string[] = []) {
    const w = sessionWorld();
    await w.waits([place([DIGEST])]);
    expect(await w.requestApproval(requestOf({ issue: 123, pr: null, step: "ask_verification", what: verify.title, material: { ...materialOf(verify), truncated } }))).toBe("recorded");
    const [row] = await listed(w);
    return { w, id: row?.["approval_id"] };
  }

  it("検証依頼を区分 verify の依頼にし、一覧の行にかかる時間の目安を添え、材料を読め、要対応の数に入り、検証依頼の通知を作る", async () => {
    const { w, id } = await requested();
    expect(await listed(w)).toEqual([expect.objectContaining({ gate: "verify", title: VERIFY.title, issues: ["acme/web#123"], estimate: VERIFY.cost, answerable: true })]);
    const item = await detail(w, id);
    expect(item).toMatchObject({ gate: "verify", can_answer: true, estimate: VERIFY.cost, material: { verify: VERIFY } });
    expect(shapeOf("approvals.get").safeParse({ ok: true, item }).error).toBeUndefined();
    expect((await w.read(human(OWNER), "waiting_counts.get", {})).item).toEqual({ waiting: 1, stopped: 0 });
    expect(w.table.rows("notices").map((row) => [row["kind"], row["target_id"], row["approval"]])).toEqual([["verification", id, undefined]]);
  });

  // 有無は 3 通り。「済んだ」「できない」の 2 つのボタンにするのは、無い（false）だけ
  it("手順の開く所・準備・戻し方に書いた URL を、替えずに返す", async () => {
    const at = "https://staging.example.com/admin/members?tab=all";
    const sent = { preparation: `${at} を開ける利用者`, rollback: `${at} で外す`, steps: [{ open: `管理者のページ ${at}`, do: "加える", expect: `${at}#new に出る` }] };
    const { w, id } = await requested({ ...VERIFY, ...sent });
    expect(await detail(w, id)).toMatchObject({ material: { verify: sent } });
  });

  it.each<[string, Partial<typeof VERIFY>]>([
    ["着手の条件がある", { acceptance_test_id: "acme-row-1", has_condition: true }],
    ["着手の条件が無い", { acceptance_test_id: "acme-row-1", has_condition: false }],
    ["行の ID も有無も添えない（前の版の nd ランタイム。分からない）", {}],
  ])("検証依頼を読むと、行の ID と着手の条件の有無が送られたとおりに分かる: %s（#2685）", async (_name, sent) => {
    const { w, id } = await requested({ ...VERIFY, ...sent });
    const item = await detail(w, id);
    const { acceptance_test_id, has_condition } = (item as { material: { verify: typeof VERIFY } }).material.verify;
    expect({ acceptance_test_id, has_condition }).toEqual({ acceptance_test_id: sent.acceptance_test_id, has_condition: sent.has_condition });
    expect(shapeOf("approvals.get").safeParse({ ok: true, item }).error).toBeUndefined();
  });

  it("nd ランタイムが切った項目の名前を読める。上限ちょうどの文は切らない", async () => {
    const { w, id } = await requested({ ...VERIFY, preparation: "www. ".repeat(400) }, ["preparation"]);
    expect((await detail(w, id))["material"]).toMatchObject({ verify: { preparation: "www. ".repeat(400) }, truncated: ["preparation"] });
  });

  it("材料の秘密の形は、もう一度伏せ字にしてから置く", async () => {
    const secret = `ghp_${"A1b2".repeat(9)}`;
    const { w, id } = await requested({ ...VERIFY, preparation: `token=${secret}`, steps: [{ ...VERIFY.steps[0]!, do: `${secret} を貼る` }] });
    expect(JSON.stringify(await detail(w, id))).not.toContain(secret);
  });

  it("答えられるのはマシンの持ち主だけで、3 つの答えだけを受ける。期待と違うは手順の番号と起きたこと、できないは理由が無いと受けない", async () => {
    const { w, id } = await requested();
    expect(await answerTo(w, id, { answer: "as_expected" }, human(MEMBER))).toMatchObject(refusal(403, "not_machine_owner"));
    expect(await answerTo(w, id, { answer: "approved" })).toMatchObject(refusal(400, "item_invalid"));
    expect(await answerTo(w, id, { answer: "reply", reason: "済んだ" })).toMatchObject(refusal(400, "item_invalid"));
    expect(await answerTo(w, id, { answer: "different", reason: "増えない" })).toMatchObject(refusal(400, "item_invalid"));
    expect(await answerTo(w, id, { answer: "different", step: 3, reason: "増えない" })).toMatchObject(refusal(400, "item_invalid"));
    expect(await answerTo(w, id, { answer: "different", step: 1, reason: "  " })).toMatchObject(refusal(400, "item_invalid"));
    expect(await answerTo(w, id, { answer: "cannot" })).toMatchObject(refusal(400, "item_invalid"));
    // 承認の依頼には、検証依頼の答えで答えられない
    const other = "c".repeat(64);
    await w.waits([place([DIGEST, other])]);
    await w.requestApproval(requestOf({ issue: 12, pr: null, step: "approve_requirement", digest: other }));
    const requirement = (await listed(w)).find((r) => r["gate"] === "requirement");
    expect(await answerTo(w, requirement?.["approval_id"], { answer: "as_expected", material_digest: other })).toMatchObject(refusal(400, "item_invalid"));
  });

  it.each([
    ["期待どおり", { answer: "as_expected" }, { option: "期待どおり", note: null }],
    ["期待と違う", { answer: "different", step: 2, reason: "会話が始まらない" }, { option: "期待と違う", note: "会話が始まらない", step: 2 }],
    ["できない（後で）", { answer: "cannot", reason: "後で" }, { option: "できない", note: "後で" }],
  ])("%s の答えを、NDF の回答の名前で渡し、答えた人と手順の番号を残す", async (_name, answer, told) => {
    const { w, id } = await requested();
    expect(await answerTo(w, id, answer)).toMatchObject({ ok: true });
    const [instruction] = await w.answers();
    expect(instruction).toEqual({ kind: "ask", answer_id: expect.any(String) as string, container_id: SES, repository: "acme/web", issue: 123, digest: DIGEST, question_id: VERIFY.question_id, by: "acme-dev", ...told });
    // 待たなくなると届いたとし、一覧と要対応の数から消える
    await w.waits([place([])]);
    expect(await detail(w, id)).toMatchObject({ state: "answered", delivery: "delivered", answer: { word: answer.answer, step: "step" in told ? told.step : null, answered_by_name: "acme-dev" } });
    expect(await listed(w)).toEqual([]);
    expect((await w.read(human(OWNER), "waiting_counts.get", {})).item).toEqual({ waiting: 0, stopped: 0 });
  });
});

describe("エンドポイント machine の承認資料の経路", () => {
  it("知らないコンテナの資料は closed、形の違う本文は 400", async () => {
    const e = await newEnv();
    const first = await register(e);
    const body = requestOf();
    const sent = await send(e, { path: "/v1/machine/approvals/create", body, token: first.token, nonce: first.nonce });
    expect([sent.statusCode, bodyOf(sent)]).toEqual([200, { result: "closed", request_interval_seconds: expect.any(Number) as number }]);
    const broken = await send(e, { path: "/v1/machine/approvals/create", body: { ...body, digest: "x" }, token: first.token, nonce: serverNonceOf(sent) });
    expect(broken.statusCode).toBe(400);
  });

  it("回答した人の名前は利用者の表から引かず、回答の行に残した名前で、質問への回答を含む一覧を 200 で返す（#939）", async () => {
    const e = await newEnv();
    const { token, nonce } = await register(e);
    const ids = { schema_version: 1 as const, incarnation: INC };
    const approval_id = `apr_${uuid(0x81)}` as const;
    const answer_id = uuid(0x82);
    const origin = { owner_id: OWNER, machine_id: MCH, container_id: SES, repository: "acme/web" };
    e.table.seed("decisions", writeRow(openApprovalCodec, { ...ids, version: 1, machine_id: MCH, container_id: SES, digest: DIGEST, approval_id, project_id: PRJ }));
    e.table.seed("decisions", writeRow(approvalCodec, { ...ids, version: 2, approval_id, project_id: PRJ, origin, gate: "ask", title: "足すか", material_digest: DIGEST, state: "answered", answer_id, delivery: "pending" }));
    for (const part of materialParts(approval_id, { ...MATERIAL, ask: { ...ASK, revision: 1 } })) e.table.seed("decisions", writeRow(materialPartCodec, { ...ids, ...part }));
    e.table.seed("decisions", writeRow(answerCodec, { ...ids, version: 1, answer_id, project_id: PRJ, parent_id: approval_id, word: "reply", option: "足す", material_digest: DIGEST, answered_by: { kind: "human", user_id: OWNER }, answered_by_name: "acme-owner", answered_at: "2026-12-11T03:00:00.000Z" }));
    // マシンの API の関数は利用者の行を GetItem で読める（#1265 の対話の言語）。回答の後に名前を変えても、回答の行の名前を返す
    e.table.seed("users", { ...e.table.row("users", { pk: `USER#${OWNER}`, sk: "USER" }), display_name: "変えた後の名前" });
    const sent = await send(e, { path: "/v1/machine/approval_answers/list", body: {}, token, nonce });
    expect([sent.statusCode, bodyOf(sent)["answers"]]).toEqual([200, [expect.objectContaining({ kind: "ask", answer_id, question_id: QUESTION, option: "足す", by: "acme-owner" })]]);
    expect((bodyOf(sent)["answers"] as object[])[0]).not.toHaveProperty("answered_at");
    // 使える機能 approval_evidence を知らせる nd ランタイムには、答えた時刻を付ける（#2418）
    const timed = await send(e, { path: "/v1/machine/approval_answers/list", body: {}, token, nonce: serverNonceOf(sent), features: "approval_evidence", version: "2026.1225.1200" });
    expect(bodyOf(timed)["answers"]).toEqual([expect.objectContaining({ answer_id, answered_at: "2026-12-11T03:00:00.000Z" })]);
    // 使える機能 ask_revision を知らせる nd ランタイムにだけ、人が読んだ直しの番号を付ける（#3581）
    expect((bodyOf(timed)["answers"] as object[])[0]).not.toHaveProperty("revision");
    const revised = await send(e, { path: "/v1/machine/approval_answers/list", body: {}, token, nonce: serverNonceOf(timed), features: "ask_revision", version: "2026.1225.1200" });
    expect(bodyOf(revised)["answers"]).toEqual([expect.objectContaining({ answer_id, revision: 1 })]);
  });
});

describe("オーガナイザーが先に捌く（#1385）", () => {
  const materialOf = (ask = ASK): ApprovalMaterial => ({ summary: null, design_review: null, diff: null, merge: null, ask, unknown_fields: [], truncated: [] });
  const asking = (over: Partial<ApprovalRequest> = {}) => requestOf({ issue: null, pr: null, step: "ask", what: ASK.question, material: materialOf(), issuer: "worker", ...over });
  // 元の質問（ASK）が持つ資料。書き直しに残す
  const ORIGINAL_FILE = { kind: "file" as const, ref: "acme/web:src/env.ts", command: null, note: null, url: null, excerpt: "", clipped: false, redacted: false };
  const RELAY = {
    language: "ja" as const,
    title: "検証環境を今月だけ足してよいか",
    premise: "e2e を流す検証環境の話",
    problem: "共有の環境が埋まっている",
    to_decide: "今月だけ足すか",
    summary: "共有の環境は来週まで埋まっている",
    options: [
      { label: "今月だけ足す", description: "費用が増える", option: "足す" },
      { label: "待つ", description: "1 週間遅れる", option: "足さない" },
    ],
    recommendation: { option: "今月だけ足す", reason: "今週の公開に要る" },
    free_text: true,
    evidence: [{ kind: "issue" as const, ref: "acme/web#34", command: null, note: null, url: "https://github.com/acme/web/issues/34", excerpt: "月で絞る", clipped: false, redacted: false }, ORIGINAL_FILE],
  };
  let ids = 0x7000;
  const triage = <const T extends object>(item: T) => ({ request_id: uuid((ids += 1)), container_id: SES, digest: DIGEST, ...item });

  it("人へ出す書き直しの 1 文の要約は、元の要約と入れ替わり、書かなければ元の要約が残る。どちらも伏せて保存する（#3980）", async () => {
    const secret = `ghp_${"A1b2".repeat(9)}`;
    for (const [headline, expected] of [["環境を足すか", "環境を足すか"], [`鍵 ${secret} を使うか`, "[redacted]"], [undefined, "元の要約"]] as const) {
      const { w, id } = await held(asking({ material: { ...materialOf(), brief: { headline: "元の要約" } } }));
      expect(await w.triages([triage({ action: "escalate", relay: { ...RELAY, ...(headline === undefined ? {} : { headline }) } })])).toEqual([{ result: "recorded", question_id: null }]);
      const row = w.table.rows("decisions").find((r) => r["sk"] === `APPROVAL#${String(id)}`);
      expect(row).toMatchObject({ headline: expected, triage_reason: "escalated" });
      const notice = { kind: "question", target_id: id, project_id: PRJ, user_id: OWNER, notice_id: `ntc_${uuid(1)}` } as unknown as NoticeRow;
      const message = await noticeMessage({ db: w.db, github: null, webOrigin: "https://app.example.com" }, notice, false);
      expect(noticeText(message, "ja", { kind: "web_push", show_details: false }).title).toBe(`質問: ${expected}`);
    }
  });

  /** 会話の行。terminalWaiting が真なら、端末が閉じられない選択画面の答えを待っている */
  const conversationRow = (w: World, role: "organizer" | "butler", terminalWaiting = false) =>
    writeRow(localSessionCodec, {
      schema_version: 1,
      version: 1,
      incarnation: INC,
      machine_id: MCH,
      container_id: SES,
      session_id: `${role}-1`,
      name: "",
      role,
      started_at: new Date(w.now.ms).toISOString(),
      files: {},
      next_seq: 1,
      expire_at: Math.floor(w.now.ms / 1000) + 86_400,
      ...(terminalWaiting ? { state: { kind: "waiting" as const, at: new Date(w.now.ms).toISOString(), terminal_waiting: true as const } } : {}),
    });

  // 時刻を進めても PC の接続が切れたことにならないよう、最後のハートビートを先の時刻にする
  const stayConnected = (w: World) => w.machine(MCH, OWNER, { last_heartbeat_at: new Date(w.now.ms + 86_400_000).toISOString() });

  // オーガナイザーの会話（人が話す会話）があるセッションで、ワーカーが依頼を出す。butler が真なら、バトラーの会話もある。butlerStuck が真なら、その端末が選択画面で止まっている
  async function held(over: Partial<ApprovalRequest> = asking(), options: { conversation?: boolean; butler?: boolean; butlerStuck?: boolean } = {}) {
    const w = sessionWorld({ pullRequest: async () => ({ head_sha: HEAD, changed_files: 1, changed_lines: 1, ci: "success" }) });
    stayConnected(w);
    if (options.conversation !== false) w.table.seed("local", conversationRow(w, "organizer"));
    if (options.butler === true) w.table.seed("local", conversationRow(w, "butler", options.butlerStuck === true));
    expect(await w.waits([place([DIGEST])])).toEqual({ approvals_wanted: [{ container_id: SES, digest: DIGEST }] });
    expect(await w.requestApproval({ ...requestOf(), ...over })).toBe("recorded");
    const [row] = await listed(w);
    const asks = async () => (await readInputs(w.db, MCH, w.now.ms)).map(({ container_id, session_id, origin, answers }) => ({ container_id, session_id, origin, text: answers[0] }));
    const counts = async () => (await w.read(human(OWNER), "waiting_counts.get", {})).item;
    return { w, id: row?.["approval_id"], row, asks, counts };
  }

  it("ワーカーの質問は、オーガナイザーが人へ出すまで答えられず、数えず、知らせない。オーガナイザーの会話へ捌くよう 1 回だけ頼む", async () => {
    const { w, id, row, asks, counts } = await held();
    expect(row).toMatchObject({ gate: "ask", answerable: false, triaged_by: "organizer" });
    expect(await counts()).toEqual({ waiting: 0, stopped: 0 });
    expect(await detail(w, id)).toMatchObject({ answerable: false, relay: null, triage_reason: null });
    expect(w.table.rows("notices")).toEqual([]);
    await w.waits([place([DIGEST])]);
    w.now.ms += 60_000;
    await w.waits([place([DIGEST])]);
    const told = await asks();
    expect(told).toEqual([{ container_id: SES, session_id: "organizer-1", origin: "ask_conversation", text: expect.stringContaining(`nd-approvals escalate ${DIGEST}`) as string }]);
    expect(told[0]?.text).toContain("ワーカー（ndf run）");
    expect(w.table.rows("audit").filter((r) => r["operation"] === "local_inputs.create")).toHaveLength(1);
    expect(w.table.rows("notices")).toEqual([]);
  });

  it("PR を持つ承認も、オーガナイザーが捌いている間は通知の行を作らず、期限を過ぎて人へ出たら 1 回だけ作る（#2303）", async () => {
    const { w, id } = await held({ issuer: "worker", step: "release_pull" });
    await w.waits([place([DIGEST])]);
    w.now.ms += 20 * 60_000 - 1;
    await w.waits([place([DIGEST])]);
    expect(w.table.rows("notices")).toEqual([]);
    w.now.ms += 1;
    await w.waits([place([DIGEST])]);
    await w.waits([place([DIGEST])]);
    expect(w.table.rows("notices").map((r) => r["target_id"])).toEqual([id]);
  });

  it("読む資料の中身は、題とパスと抜粋をもう一度伏せ字にし、URL は替えず、数と時点はそのまま返す（#1506）", async () => {
    const { w, id } = await held();
    const secret = `ghp_${"A1b2".repeat(9)}`;
    const changes = { files: [{ path: `keys/${secret}`, additions: 1, deletions: 0 }], total: 1, additions: 1, deletions: 0 };
    const ci = { passed: 3, failed: 0, running: 1, as_of: "2026-12-20T01:02:03.000Z" };
    const content = { kind: "pull" as const, title: "https://example.com/?token=x を外す", changes, ci, reviews: { approved: 1, changes_requested: 0, commented: 0 } };
    const evidence = [{ kind: "issue" as const, ref: "acme/web#34", title: "PR", command: null, note: "変える所", url: "https://github.com/acme/web/issues/34", excerpt: `鍵は ${secret}`, clipped: false, redacted: false, content }, ORIGINAL_FILE];
    expect(await w.triages([triage({ action: "escalate", relay: { ...RELAY, evidence } })])).toEqual([{ result: "recorded", question_id: null }]);
    const item = await detail(w, id);
    expect(item).toMatchObject({ relay: { evidence: [{ redacted: true, content: { title: content.title, ci, reviews: content.reviews, changes: { total: 1 } } }, { ref: ORIGINAL_FILE.ref }] } });
    expect(JSON.stringify(item["relay"])).not.toContain(secret);
  });

  it("後から始まって終わった会話が残っていても、捌く依頼は動いている会話へ届く（#1462）", async () => {
    const w = sessionWorld({ pullRequest: async () => ({ head_sha: HEAD, changed_files: 1, changed_lines: 1, ci: "success" }) });
    const row = (session_id: string, started_at: string, ended: boolean) =>
      writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: SES, session_id, name: "", role: "organizer", started_at, files: {}, next_seq: 1, ...(ended ? { state: { kind: "ended" as const, at: started_at } } : {}), expire_at: Math.floor(w.now.ms / 1000) + 86_400 });
    w.table.seed("local", row("organizer-1", new Date(w.now.ms - 60_000).toISOString(), false));
    w.table.seed("local", row("trial-1", new Date(w.now.ms).toISOString(), true));
    await w.waits([place([DIGEST])]);
    expect(await w.requestApproval({ ...requestOf(), ...asking() })).toBe("recorded");
    await w.waits([place([DIGEST])]);
    expect((await readInputs(w.db, MCH, w.now.ms)).map((input) => input.session_id)).toEqual(["organizer-1"]);
  });

  it("決めること・要点・タイトルつきの読む資料を持つ資料は、文を伏せ字にし、ref から作ったコミットの SHA のリンクを残す（#1488）", async () => {
    const { w, id } = await held();
    const secret = `ghp_${"A1b2".repeat(9)}`;
    const sha = "0a1b2c3d".repeat(5);
    const evidence = [
      { kind: "file" as const, ref: "acme/plugins:docs/design.md:3", title: "設計書", command: null, note: "方式の比べ方", url: `https://github.com/acme/plugins/blob/${sha}/docs/design.md#L3`, excerpt: "", clipped: false, redacted: false },
      { kind: "commit" as const, ref: `acme/web@${sha.slice(0, 7)}`, title: "試したコミット", command: null, note: "試行の結果", url: `https://github.com/acme/web/commit/${sha}`, excerpt: "", clipped: false, redacted: false },
      ORIGINAL_FILE,
    ];
    const { summary: _summary, ...rest } = RELAY;
    const relay = { ...rest, decide: "検証環境を今月だけ足すか。", points: [`鍵は ${secret}`, "待つと 1 週間遅れる。"], evidence };
    expect(await w.triages([triage({ action: "escalate", relay })])).toEqual([{ result: "recorded", question_id: null }]);
    const item = await detail(w, id);
    expect(item).toMatchObject({ relay: { decide: relay.decide, evidence } });
    expect(JSON.stringify(item["relay"])).not.toContain(secret);
    expect(item["relay"]).not.toHaveProperty("summary");
    expect(shapeOf("approvals.get").safeParse({ ok: true, item }).error).toBeUndefined();
  });

  it("依頼の前置きと、取り次ぎの資料の前提・課題・決めたいこと・対象を、保存して読み出す（#3485）", async () => {
    const head = { premise: "検証環境の話", problem: "場所が足りない", to_decide: "足すか", target: { title: "検証環境の設計", version: "0123abc", url: "https://github.com/acme/web/issues/34" } };
    const brief = { ...head, asks_for: "choice" as const, background: "環境は 1 つ", happens_next: "作り始める", short_id: "01234567", revisions: [{ at: "2026-12-13T15:00:00.000Z", reason: "数え直した", fields: ["problem"] }] };
    const { w, id } = await held(asking({ material: { ...materialOf(), brief } }));
    expect(await w.triages([triage({ action: "escalate", relay: { ...RELAY, ...head } })])).toEqual([{ result: "recorded", question_id: null }]);
    const item = await detail(w, id);
    expect(item).toMatchObject({ material: { brief }, relay: head });
    expect(shapeOf("approvals.get").safeParse({ ok: true, item }).error).toBeUndefined();
  });

  it("確かめられない依頼には、オーガナイザーの答えも受けず、捌くよう頼まない（#3558）", async () => {
    const { w, asks } = await held(asking({ material: MATERIAL, step: "approve_merge" }));
    await w.waits([{ ...place([]), complete: false }]);
    expect(await asks()).toEqual([]);
    expect(await w.triages([triage({ action: "answer", word: "approved" })])).toEqual([{ result: "refused", status: 409, reason: "state_mismatch" }]);
  });

  it("人へ出すと、取り次ぎの資料（選択肢・記述欄・材料・利用者の言語の文）と一緒に答えられるようになり、1 回だけ知らせる", async () => {
    const { w, id, counts } = await held();
    const secret = `ghp_${"A1b2".repeat(9)}`;
    expect(await w.triages([triage({ action: "escalate", relay: { ...RELAY, summary: `鍵は ${secret}` } })])).toEqual([{ result: "recorded", question_id: null }]);
    const item = await detail(w, id);
    expect(item).toMatchObject({ answerable: true, can_answer: true, triage_reason: "escalated", relay: { language: "ja", title: RELAY.title, options: RELAY.options, free_text: true, evidence: [{ ref: "acme/web#34" }, { ref: ORIGINAL_FILE.ref }] }, material: { ask: ASK } });
    expect((item["relay"] as { summary: string }).summary).not.toContain(secret);
    expect(shapeOf("approvals.get").safeParse({ ok: true, item }).error).toBeUndefined();
    expect(await counts()).toEqual({ waiting: 1, stopped: 0 });
    // 次のハートビートを待たずに知らせ、その後のハートビートは重ねて知らせない（#2289）
    expect(w.table.rows("notices").map((r) => [r["kind"], r["target_id"]])).toEqual([["question", id]]);
    await w.waits([place([DIGEST])]);
    await w.waits([place([DIGEST])]);
    expect(w.table.rows("notices").map((r) => [r["kind"], r["target_id"]])).toEqual([["question", id]]);
    // 人の答えは、元の質問への回答として、選んだ選択肢が当たる元の選択肢の名前で届く（#1489）
    expect(await answerTo(w, id, { answer: "reply", option: "足さない", version: (await detail(w, id))["version"] }, human(OWNER))).toMatchObject({ ok: true });
    expect(await w.answers()).toEqual([expect.objectContaining({ kind: "ask", question_id: QUESTION, option: "足さない", note: null })]);
    // 人へ出した後のオーガナイザーの返しは断る
    expect(await w.triages([triage({ action: "withdraw", reason: "自分で決めた" })])).toEqual([{ result: "refused", status: 409, reason: "state_mismatch" }]);
  });

  it("断られた取り次ぎは知らせず、人へ出した PR の承認は、その場で PR を読まずに通知の行を 1 回だけ作り、CI が通るまで送るのを待たせる（#2289・#2303）", async () => {
    const refused = await held();
    await refused.w.triages([triage({ action: "escalate", relay: { ...RELAY, language: "en" } })]);
    expect(refused.w.table.rows("notices")).toEqual([]);

    let ci: "pending" | "success" = "pending";
    const pullRequest = vi.fn(async () => ({ head_sha: HEAD, changed_files: 1, changed_lines: 1, ci }));
    const w = sessionWorld({ pullRequest });
    w.table.seed("local", conversationRow(w, "organizer"));
    await w.waits([place([DIGEST])]);
    expect(await w.requestApproval({ ...requestOf(), ...asking({ step: "approve_merge", issue: 12, pr: 80, material: MATERIAL }) })).toBe("recorded");
    const options = RELAY.options.map(({ label, description }, i) => ({ label, description, word: i === 0 ? ("approved" as const) : ("request_changes" as const) }));
    // 作るときの読み取りは、承認のチェックを付けるためのもの
    pullRequest.mockClear();
    expect(await w.triages([triage({ action: "escalate", relay: { ...RELAY, options, recommendation: { ...RELAY.recommendation, option: options[0]!.label } } })])).toEqual([{ result: "recorded", question_id: null }]);
    const [notice] = w.table.rows("notices");
    expect(notice).toMatchObject({ kind: "approval", target_id: expect.stringMatching(/^apr_/) as string });
    expect(pullRequest).not.toHaveBeenCalled();
    // 送る関数の判定
    const readiness = () => readinessOf({ flags: { isOn: async () => false }, db: w.db, github: { pullRequest } as unknown as GithubApp, clock: w.clock }, { project_id: PRJ, target_id: String(notice?.["target_id"]) });
    expect(await readiness()).toBe("later");
    ci = "success";
    expect(await readiness()).toBe("ready");
    await w.waits([place([DIGEST])]);
    expect(w.table.rows("notices")).toHaveLength(1);
  });

  // 現状固定: 応答を失って送り直した取り次ぎは、もう人へ出ていれば受けたと返す（#1503 のリファクタリングの前に置く）
  it("人へ出した後に同じ取り次ぎを送り直しても受けたと返し、取り次ぎの資料は前のまま", async () => {
    const { w, id } = await held();
    expect(await w.triages([triage({ action: "escalate", relay: RELAY })])).toEqual([{ result: "recorded", question_id: null }]);
    expect(await w.triages([triage({ action: "escalate", relay: { ...RELAY, title: "別の題" } })])).toEqual([{ result: "recorded", question_id: null }]);
    expect(await detail(w, id)).toMatchObject({ triage_reason: "escalated", relay: { title: RELAY.title } });
  });

  it("取り次ぎの資料は、利用者の言語と違えば、選択肢が区分の答えに当たらなければ断る", async () => {
    const { w } = await held();
    expect(await w.triages([triage({ action: "escalate", relay: { ...RELAY, language: "en" } })])).toEqual([{ result: "refused", status: 400, reason: "language_mismatch" }]);
    expect(await w.triages([triage({ action: "escalate", relay: { ...RELAY, options: RELAY.options.map((o) => ({ ...o, word: "approved" as const })) } })])).toEqual([{ result: "refused", status: 400, reason: "item_invalid" }]);
  });

  it("要求の承認は、モックのリンクも無い理由も無い資料と、ほかのプロジェクトのモックを断り、モックを先頭に置いた資料か、無い理由を書いた資料を受ける（#1698・#2560）", async () => {
    const options = [{ label: "承認する", description: "実装が始まる", word: "approved" as const }, { label: "直す", description: "条件が直される", word: "request_changes" as const }];
    const relay = { ...RELAY, options, recommendation: { option: "承認する", reason: "条件のとおり" } };
    const mock = (project: string) => ({ ...RELAY.evidence[0]!, kind: "mock" as const, ref: `${project}/doc_01890a5d-ac96-774b-bcce-0000000000d1`, title: "モック", url: null, excerpt: "" });
    const refused = [{ result: "refused", status: 400, reason: "item_invalid" }];
    const recorded = [{ result: "recorded", question_id: null }];
    const requirement = asking({ step: "approve_requirement", issue: 12, pr: null, material: MATERIAL });
    const { w, id } = await held(requirement);
    expect(await w.triages([triage({ action: "escalate", relay })])).toEqual(refused);
    expect(await w.triages([triage({ action: "escalate", relay: { ...relay, evidence: [mock(`prj_${uuid(0xfff)}`)] } })])).toEqual(refused);
    expect(await detail(w, id)).toMatchObject({ gate: "requirement", state: "waiting", relay: null });
    expect(await w.triages([triage({ action: "escalate", relay: { ...relay, evidence: [mock(PRJ), ...RELAY.evidence] } })])).toEqual(recorded);
    expect(await detail(w, id)).toMatchObject({ answerable: true, relay: { evidence: [{ kind: "mock", ref: mock(PRJ).ref }, { kind: "issue" }, { kind: "file" }] } });
    const plain = await held(requirement);
    expect(await plain.w.triages([triage({ action: "escalate", relay: { ...relay, no_mock: "見た目を変えない" } })])).toEqual(recorded);
    expect(await detail(plain.w, plain.id)).toMatchObject({ answerable: true, relay: { no_mock: "見た目を変えない" } });
  });

  describe("項目の抜けた書き直し（#3880）", () => {
    const refused = [{ result: "refused", status: 400, reason: "item_invalid" }];
    const target = { title: "検証環境の設計" };
    const targeted = asking({ material: { ...materialOf(), brief: { target, premise: "前提" } } });

    it.each([
      ["前提", asking(), { ...RELAY, premise: undefined }],
      ["課題", asking(), { ...RELAY, problem: undefined }],
      ["決めたいこと", asking(), { ...RELAY, to_decide: undefined }],
      ["元の依頼にあった資料", asking(), { ...RELAY, evidence: RELAY.evidence.slice(0, 1) }],
      ["元の依頼にあった承認の対象", targeted, RELAY],
    ])("%s が抜けていれば断り、元の依頼は変えず、期限を過ぎれば元の形で人へ出る", async (_name, over, relay) => {
      const { w, id } = await held(over);
      const before = approvalRow(w, id);
      expect(await w.triages([triage({ action: "escalate", relay })])).toEqual(refused);
      expect(approvalRow(w, id)).toEqual(before);
      expect(await detail(w, id)).toMatchObject({ state: "waiting", answerable: false, relay: null });
      w.now.ms += 20 * 60_000;
      expect(await detail(w, id)).toMatchObject({ answerable: true, can_answer: true, relay: null, triage_reason: "timed_out", material: { ask: ASK } });
    });

    it("期限を過ぎて人へ出ている依頼は、抜けた書き直しが来ても見えたまま残る", async () => {
      const { w, id } = await held(targeted);
      w.now.ms += 20 * 60_000;
      const before = await detail(w, id);
      expect(await w.triages([triage({ action: "escalate", relay: RELAY })])).toEqual([{ result: "refused", status: 409, reason: "triage_closed" }]);
      expect(await detail(w, id)).toEqual(before);
      expect(before).toMatchObject({ answerable: true });
    });

    it("元の依頼に承認の対象も資料も無ければ、書き直しに無くても受ける", async () => {
      const { w } = await held(asking({ step: "approve_merge", issue: 12, material: MATERIAL }));
      const options = RELAY.options.map(({ label, description }, i) => ({ label, description, word: i === 0 ? ("approved" as const) : ("request_changes" as const) }));
      expect(await w.triages([triage({ action: "escalate", relay: { ...RELAY, options, evidence: [] } })])).toEqual([{ result: "recorded", question_id: null }]);
    });
  });

  it("質問の取り次ぎの資料は、元の質問の選択肢に当たらない選択肢があれば断り、名前が元の選択肢と同じなら当たる先を省ける（#1489）", async () => {
    const { w, id } = await held();
    const unmatched = { ...RELAY, options: [RELAY.options[0]!, { label: "待つ", description: "1 週間遅れる", option: "あとで" }] };
    expect(await w.triages([triage({ action: "escalate", relay: unmatched })])).toEqual([{ result: "refused", status: 400, reason: "item_invalid" }]);
    const bare = { ...RELAY, options: [{ label: "待つ", description: "1 週間遅れる" }, RELAY.options[0]!] };
    expect(await w.triages([triage({ action: "escalate", relay: bare })])).toEqual([{ result: "refused", status: 400, reason: "item_invalid" }]);
    const named = { ...RELAY, options: [{ label: "足さない", description: "1 週間遅れる" }, RELAY.options[0]!] };
    expect(await w.triages([triage({ action: "escalate", relay: named })])).toEqual([{ result: "recorded", question_id: null }]);
    expect(await detail(w, id)).toMatchObject({ answerable: true, triage_reason: "escalated" });
  });

  it("オーガナイザーが自分で答えると、人の答えと同じ道で `ndf ask` へ渡り、同じ返しを送り直しても 2 回答えない", async () => {
    const { w, id } = await held();
    const answer = triage({ action: "answer", word: "reply" as const, option: "足さない", text: "待ちは 1 日" });
    expect(await w.triages([answer])).toEqual([{ result: "recorded", question_id: null }]);
    expect(await w.triages([answer])).toEqual([{ result: "recorded", question_id: null }]);
    expect(await w.waits([place([DIGEST])])).toEqual({ has_approval_answers: true });
    expect(await w.answers()).toEqual([expect.objectContaining({ kind: "ask", question_id: QUESTION, option: "足さない", note: "待ちは 1 日" })]);
    expect(await detail(w, id)).toMatchObject({ state: "answered", answer: { word: "reply", option: "足さない" } });
    expect(w.table.rows("notices")).toEqual([]);
  });

  it.each([
    ["要求の承認", { step: "approve_requirement", issue: 12, pr: null, material: MATERIAL, issuer: "worker" as const }, triage({ action: "answer", word: "approved" as const })],
    ["リリースの承認", { step: "approve_merge", issue: 12, pr: null, material: MATERIAL, issuer: "worker" as const }, triage({ action: "answer", word: "approved" as const })],
    ["PR を作らないリリースの承認（#2306）", { step: "release", issue: null, pr: null, material: MATERIAL, issuer: "referee" as const }, triage({ action: "answer", word: "approved" as const })],
    ["何を問うか分からない承認", { step: "unknown_step", issue: 12, pr: null, material: MATERIAL, issuer: "worker" as const }, triage({ action: "answer", word: "approved" as const })],
    ["取り返しのつかない操作（戻し方の無い質問）", { material: { ...materialOf({ ...ASK, reversible: null }) } }, triage({ action: "answer", word: "reply" as const, option: "足す" })],
  ])("%s は、オーガナイザーが答えると 403 human_only で拒み、人へ出せる", async (_name, over, answer) => {
    const { w, id } = await held(asking(over));
    expect(await w.triages([answer])).toEqual([{ result: "refused", status: 403, reason: "human_only" }]);
    expect(await detail(w, id)).toMatchObject({ state: "waiting", answerable: false });
    const plain = RELAY.options.map(({ label, description }) => ({ label, description }));
    const relay = !("step" in over) ? RELAY : { ...RELAY, no_mock: "見た目を変えない", options: [{ ...plain[0]!, word: "approved" as const }, { ...plain[1]!, word: "request_changes" as const }] };
    expect(await w.triages([triage({ action: "escalate", relay })])).toEqual([{ result: "recorded", question_id: null }]);
    expect(await detail(w, id)).toMatchObject({ answerable: true, triage_reason: "escalated" });
  });

  const verifying = (verify: typeof VERIFY, issuer: ApprovalRequest["issuer"] = "worker") =>
    asking({ step: "ask_verification", issue: 123, what: verify.title, material: { ...materialOf(), ask: undefined, verify }, issuer });
  const asExpected = () => triage({ action: "answer", word: "as_expected" as const });

  it.each([["ワーカー", "worker"], ["レフェリー", "referee"], ["オーガナイザー", "organizer"], ["バトラー", "butler"], ["出した者を送らない前の版", undefined]] as const)(
    "行の ID の付いた検証依頼は、%s が出しても捌く者に回さずすぐ人へ出し、AI の答えを 403 human_only で断って待ちのまま残す（#2685）",
    async (_name, issuer) => {
      const { w, id, row, asks, counts } = await held({ ...verifying({ ...VERIFY, acceptance_test_id: "acme-row-1" }), issuer }, { butler: true });
      expect(row).toMatchObject({ gate: "verify", answerable: true, triaged_by: null });
      expect(await counts()).toEqual({ waiting: 1, stopped: 0 });
      await w.waits([place([DIGEST])]);
      expect(await asks()).toEqual([]);
      expect(await w.triages([asExpected()])).toEqual([{ result: "refused", status: 403, reason: "human_only" }]);
      expect(await detail(w, id)).toMatchObject({ state: "waiting", answerable: true, can_answer: true, triage_reason: null });
      expect(await answerTo(w, id, { answer: "as_expected" })).toMatchObject({ ok: true });
    },
  );

  it("行の ID の無い検証依頼は、今までどおり捌く者に回し、捌く者が答えられる（#2685）", async () => {
    const { w, id, row } = await held(verifying(VERIFY), { butler: true });
    expect(row).toMatchObject({ gate: "verify", answerable: false, triaged_by: "butler" });
    expect(await w.triages([asExpected()])).toEqual([{ result: "recorded", question_id: null }]);
    expect(await detail(w, id)).toMatchObject({ state: "answered", answer: { word: "as_expected" } });
  });

  it("行の ID の無い検証依頼は、人へ出た後の AI の答えを、今までどおり triage_closed で断る（#2685）", async () => {
    const { w } = await held(verifying(VERIFY), { conversation: false });
    expect(await w.triages([asExpected()])).toEqual([{ result: "refused", status: 409, reason: "triage_closed" }]);
  });

  it("取り下げは `ndf ask` の質問と検証依頼だけで、受けたら NDF で取り下げる質問の ID を返す。承認は取り下げられない", async () => {
    const { w } = await held();
    expect(await w.triages([triage({ action: "withdraw", reason: "自分で決めた" })])).toEqual([{ result: "recorded", question_id: QUESTION }]);
    const merge = await held(asking({ step: "approve_merge", issue: 12, pr: null, material: MATERIAL }));
    expect(await merge.w.triages([triage({ action: "withdraw", reason: "自分で決めた" })])).toEqual([{ result: "refused", status: 409, reason: "cannot_withdraw" }]);
  });

  it("期限の 20 分を過ぎても捌かれないものは、元の形のまま人へ出て 1 回だけ知らせ、その後の返しは triage_closed で断る", async () => {
    const { w, id, counts } = await held();
    w.now.ms += 20 * 60_000 - 1;
    expect(await counts()).toEqual({ waiting: 0, stopped: 0 });
    w.now.ms += 1;
    expect(await counts()).toEqual({ waiting: 1, stopped: 0 });
    expect(await listed(w)).toEqual([expect.objectContaining({ approval_id: id, answerable: true, triaged_by: null })]);
    expect(await detail(w, id)).toMatchObject({ answerable: true, can_answer: true, relay: null, triage_reason: "timed_out", material: { ask: ASK } });
    await w.waits([place([DIGEST])]);
    await w.waits([place([DIGEST])]);
    expect(w.table.rows("notices").map((r) => [r["kind"], r["target_id"]])).toEqual([["question", id]]);
    expect(await w.triages([triage({ action: "answer", word: "reply" as const, option: "足さない" })])).toEqual([{ result: "refused", status: 409, reason: "triage_closed" }]);
  });

  it("オーガナイザーの会話が無いセッションの依頼と、オーガナイザーが出した依頼と、出した者を送らない前の版の依頼は、今のとおりすぐ人へ出る", async () => {
    for (const [issuer, conversation] of [["worker", false], ["organizer", true], [undefined, true]] as const) {
      const { w, row, counts } = await held(asking(issuer === undefined ? { issuer: undefined } : { issuer }), { conversation });
      expect(row).toMatchObject({ answerable: true });
      expect(await counts()).toEqual({ waiting: 1, stopped: 0 });
      expect(w.table.rows("notices")).toHaveLength(1);
      expect(await readInputs(w.db, MCH, w.now.ms)).toEqual([]);
      if (issuer === "worker") expect(await detail(w, row?.["approval_id"])).toMatchObject({ triage_reason: "no_organizer" });
    }
  });

  it.each(["worker", "referee", "organizer", "butler"] as const)("一覧と詳細は、依頼を出した者（%s）を返す（#3178）", async (issuer) => {
    const { w, id, row } = await held(asking({ issuer }));
    expect(row).toMatchObject({ issuer });
    expect(await detail(w, id)).toMatchObject({ issuer, relay: null, relay_by: null });
  });

  it("出した者の値を持たない依頼は、一覧でも詳細でも issuer を null で返し、ほかの項目は今と同じに読める（#3178）", async () => {
    const { w, id, row } = await held(asking({ issuer: undefined }));
    expect(row).toMatchObject({ issuer: null, gate: "ask", title: ASK.question, answerable: true });
    const item = await detail(w, id);
    expect(item).toMatchObject({ issuer: null, relay_by: null, answerable: true, can_answer: true, material: { ask: ASK } });
    expect(shapeOf("approvals.get").safeParse({ ok: true, item }).error).toBeUndefined();
  });

  // バトラーに替える（#1445。docs/nd-factory/detail/decisions.md の「バトラーに替える」）
  const approvalRow = (w: World, id: unknown) => w.table.rows("decisions").find((r) => r["approval_id"] === id && String(r["sk"]).startsWith("APPROVAL#") && !String(r["sk"]).includes("#ANSWER#"))!;
  const toldTo = async (w: World, session: string) => (await readInputs(w.db, MCH, w.now.ms)).filter((r) => r.session_id === session).map((r) => r.answers[0] ?? "");

  it("頼む先は、バトラーがいればバトラー（期限 10 分）、オーガナイザーだけならオーガナイザー（20 分）、どちらもいなければすぐ人へ出す", async () => {
    const both = await held(asking(), { butler: true });
    expect(approvalRow(both.w, both.id)).toMatchObject({ issuer: "worker", triage: "butler", triage_until: new Date(both.w.now.ms + 10 * 60_000).toISOString() });
    expect(both.row).toMatchObject({ answerable: false, triaged_by: "butler" });
    await both.w.waits([place([DIGEST])]);
    expect(await toldTo(both.w, "butler-1")).toEqual([expect.stringContaining(`nd-approvals answer ${DIGEST}`)]);
    expect((await toldTo(both.w, "butler-1"))[0]).toContain("バトラーの権限で済むものは");
    expect(await toldTo(both.w, "organizer-1")).toEqual([]);

    const organizer = await held();
    expect(approvalRow(organizer.w, organizer.id)).toMatchObject({ triage: "organizer", triage_until: new Date(organizer.w.now.ms + 20 * 60_000).toISOString() });

    const butlerOnly = await held(asking(), { conversation: false, butler: true });
    expect(approvalRow(butlerOnly.w, butlerOnly.id)).toMatchObject({ triage: "butler", triage_until: new Date(butlerOnly.w.now.ms + 10 * 60_000).toISOString() });

    const none = await held(asking(), { conversation: false });
    expect(approvalRow(none.w, none.id)).toMatchObject({ triage: "human", triage_reason: "no_organizer" });
    expect(none.row).toMatchObject({ answerable: true });
  });

  it.each([["butler", true], ["organizer", false]] as const)("取り次ぎの資料を作った者（%s）を資料と一緒に保存し、詳細で返す（#3178）", async (by, butler) => {
    const { w, id } = await held(asking(), { butler });
    expect(await w.triages([triage({ action: "escalate", relay: RELAY })])).toEqual([{ result: "recorded", question_id: null }]);
    expect(approvalRow(w, id)).toMatchObject({ relay: true, relay_by: by });
    const item = await detail(w, id);
    expect(item).toMatchObject({ issuer: "worker", relay_by: by, relay: { title: RELAY.title } });
    expect(shapeOf("approvals.get").safeParse({ ok: true, item }).error).toBeUndefined();
  });

  it("作った者の値を持たない前の取り次ぎの資料は、relay_by だけが null になり、ほかの項目は今と同じに読める（#3178）", async () => {
    const { w, id } = await held();
    await w.triages([triage({ action: "escalate", relay: RELAY })]);
    const now = await detail(w, id);
    const { relay_by: _by, ...before } = approvalRow(w, id);
    w.table.seed("decisions", before);
    expect(await detail(w, id)).toEqual({ ...now, relay_by: null });
  });

  it("バトラーの端末が閉じられない選択画面で止まっている間の依頼は、バトラーへ頼まず、オーガナイザーへ頼むか、いなければすぐ人へ出す（#1473）", async () => {
    const stuck = await held(asking(), { butler: true, butlerStuck: true });
    expect(approvalRow(stuck.w, stuck.id)).toMatchObject({ triage: "organizer", triage_until: new Date(stuck.w.now.ms + 20 * 60_000).toISOString() });
    await stuck.w.waits([place([DIGEST])]);
    expect(await toldTo(stuck.w, "butler-1")).toEqual([]);
    expect(await toldTo(stuck.w, "organizer-1")).toEqual([expect.stringContaining(`nd-approvals escalate ${DIGEST}`)]);

    const alone = await held(asking(), { conversation: false, butler: true, butlerStuck: true });
    expect(approvalRow(alone.w, alone.id)).toMatchObject({ triage: "human", triage_reason: "no_organizer" });
    expect(alone.row).toMatchObject({ answerable: true });
    expect(await toldTo(alone.w, "butler-1")).toEqual([]);
  });

  it("バトラー待ちの依頼は 10 分を過ぎると timed_out で人へ出て 1 回だけ知らせ、オーガナイザーへも 1 回だけ伝え、その後の返しは triage_closed で断る", async () => {
    const { w, id, counts } = await held(asking(), { butler: true });
    w.now.ms += 10 * 60_000 - 1;
    expect(await counts()).toEqual({ waiting: 0, stopped: 0 });
    w.now.ms += 1;
    expect(await counts()).toEqual({ waiting: 1, stopped: 0 });
    expect(await detail(w, id)).toMatchObject({ answerable: true, can_answer: true, triage_reason: "timed_out" });
    await w.waits([place([DIGEST])]);
    await w.waits([place([DIGEST])]);
    expect(approvalRow(w, id)).toMatchObject({ triage: "human", triage_reason: "timed_out" });
    expect(approvalRow(w, id)["triage_until"]).toBeUndefined();
    expect(await detail(w, id)).toMatchObject({ answerable: true, triage_reason: "timed_out" });
    expect(w.table.rows("notices").map((r) => [r["kind"], r["target_id"]])).toEqual([["question", id]]);
    expect(await toldTo(w, "organizer-1")).toEqual([expect.stringContaining(`- acme/web・期限までに捌かず人へ出た・${ASK.question}`)]);
    expect(await w.triages([triage({ action: "answer", word: "reply" as const, option: "足さない" })])).toEqual([{ result: "refused", status: 409, reason: "triage_closed" }]);
  });

  describe("捌く者がいなくなったとき（#3869）", () => {
    const MINUTES = 60_000;
    /** 会話が今終わったことにする */
    const ends = (w: World, role: "organizer" | "butler") => w.table.seed("local", { ...conversationRow(w, role), state: { kind: "ended", at: new Date(w.now.ms).toISOString() } });
    const beat = (w: World) => w.waits([place([DIGEST])]);

    it("バトラーが終わって 2 分たつと、残っていた質問をオーガナイザー待ち（今から 20 分）に替えて頼み、渡っていないバトラーへの文を取り下げる", async () => {
      const { w, id, counts } = await held(asking(), { butler: true });
      await beat(w);
      ends(w, "butler");
      w.now.ms += 2 * MINUTES - 1;
      await beat(w);
      expect(approvalRow(w, id)).toMatchObject({ triage: "butler" });
      w.now.ms += 1;
      await beat(w);
      expect(approvalRow(w, id)).toMatchObject({ triage: "organizer", triage_until: new Date(w.now.ms + 20 * MINUTES).toISOString() });
      expect(await toldTo(w, "organizer-1")).toEqual([expect.stringContaining("オーガナイザーの権限で済むものは")]);
      expect((await readInputs(w.db, MCH, w.now.ms)).filter((r) => r.session_id === "butler-1").map((r) => r.state)).toEqual(["withdrawn"]);
      expect(await counts()).toEqual({ waiting: 0, stopped: 0 });
      // オーガナイザーも期限までに捌かなければ、期限が過ぎた時点で人へ出る
      w.now.ms += 20 * MINUTES;
      expect(await detail(w, id)).toMatchObject({ answerable: true, triage_reason: "timed_out" });
      await beat(w);
      expect(w.table.rows("notices").map((r) => [r["kind"], r["target_id"]])).toEqual([["question", id]]);
    });

    it("バトラーが戻っても、オーガナイザー待ちに替えた質問は戻さない", async () => {
      const { w, id } = await held(asking(), { butler: true });
      ends(w, "butler");
      w.now.ms += 2 * MINUTES;
      await beat(w);
      w.table.seed("local", conversationRow(w, "butler"));
      await beat(w);
      expect(approvalRow(w, id)).toMatchObject({ triage: "organizer" });
      expect(await toldTo(w, "butler-1")).toEqual([]);
    });

    it.each([["バトラー待ち", true], ["オーガナイザー待ち", false]] as const)("%sの質問は、オーガナイザーも終わって 2 分たつと、次のハートビートで人へ出て 1 回だけ知らせる", async (_name, butler) => {
      const { w, id } = await held(asking(), { butler });
      ends(w, "organizer");
      if (butler) ends(w, "butler");
      w.now.ms += 2 * MINUTES;
      await beat(w);
      await beat(w);
      expect(approvalRow(w, id)).toMatchObject({ triage: "human", triage_reason: "no_organizer" });
      expect(await detail(w, id)).toMatchObject({ answerable: true, can_answer: true });
      expect(w.table.rows("notices").map((r) => [r["kind"], r["target_id"]])).toEqual([["question", id]]);
    });

    it("終わって 2 分たった後に届いた質問は、オーガナイザーがいればオーガナイザー待ち、いなければすぐ人へ出す", async () => {
      for (const [ended, expected] of [
        [["butler"], { triage: "organizer" }],
        [["butler", "organizer"], { triage: "human", triage_reason: "no_organizer" }],
      ] as const) {
        const w = sessionWorld();
        stayConnected(w);
        for (const role of ["organizer", "butler"] as const) w.table.seed("local", conversationRow(w, role));
        for (const role of ended) ends(w, role);
        w.now.ms += 2 * MINUTES;
        await beat(w);
        expect(await w.requestApproval(asking())).toBe("recorded");
        const [row] = await listed(w);
        expect(approvalRow(w, row?.["approval_id"])).toMatchObject(expected);
      }
    });

    it("バトラーが終わっても、先に入った答えと、動いていないセッションの質問は替えない", async () => {
      const answered = await held(asking(), { butler: true });
      expect(await answered.w.triages([triage({ action: "answer", word: "reply" as const, option: "足さない" })])).toEqual([{ result: "recorded", question_id: null }]);
      ends(answered.w, "butler");
      answered.w.now.ms += 2 * MINUTES;
      await beat(answered.w);
      expect(approvalRow(answered.w, answered.id)).toMatchObject({ state: "answered", triage: "butler" });

      const paused = await held(asking(), { butler: true });
      ends(paused.w, "butler");
      paused.w.session({ state: "paused" });
      paused.w.now.ms += 2 * MINUTES;
      await beat(paused.w);
      expect(approvalRow(paused.w, paused.id)).toMatchObject({ triage: "butler" });
    });

    it("セッションの再起動を聞く質問は、オーガナイザーとバトラーがいても人へ直に出し、AI の答えを human_only で断る", async () => {
      const { w, id, row, asks } = await held(asking({ material: materialOf({ ...ASK, source: RESTART_ASK_SOURCE }) }), { butler: true });
      expect(row).toMatchObject({ gate: "ask", answerable: true, triaged_by: null });
      await beat(w);
      expect(await asks()).toEqual([]);
      expect(await w.triages([triage({ action: "answer", word: "reply" as const, option: "足さない" })])).toEqual([{ result: "refused", status: 403, reason: "human_only" }]);
      expect(await detail(w, id)).toMatchObject({ state: "waiting", answerable: true, can_answer: true });
    });
  });

  // PC の接続が切れている間（#3606）。reconnect は、つながり直した最初のハートビートがマシンの行と依頼へ書くもの
  const MINUTE = 60_000;
  const disconnected = async (options: Parameters<typeof held>[1]) => {
    const at = await held(asking(), options);
    const { w } = at;
    w.machine(MCH, OWNER, { last_heartbeat_at: new Date(w.now.ms).toISOString() });
    const reconnect = async () => {
      const machine = await readMachine(w.db, OWNER, MCH);
      w.machine(MCH, OWNER, { ...disconnectedSet(machine!, w.now.ms), last_heartbeat_at: new Date(w.now.ms).toISOString() });
      await w.waits([place([DIGEST])]);
    };
    return { ...at, reconnect };
  };

  it("PC の接続が 19 分切れても、バトラー待ちの依頼を人へ出さず知らせず、つながった後に残りの時間から数える（#3606）", async () => {
    const { w, id, counts, reconnect } = await disconnected({ butler: true });
    w.now.ms += 19 * MINUTE;
    expect(await counts()).toEqual({ waiting: 0, stopped: 0 });
    expect(await listed(w)).toEqual([expect.objectContaining({ answerable: false, triaged_by: "butler" })]);
    expect(await detail(w, id)).toMatchObject({ answerable: false, triage_reason: null });
    await reconnect();
    expect(w.table.rows("notices")).toEqual([]);
    expect(await toldTo(w, "organizer-1")).toEqual([]);
    expect(approvalRow(w, id)).toMatchObject({ triage: "butler" });
    // 切れたと分かるまでの 1 分半は進んでいるので、残りは 8 分半
    w.machine(MCH, OWNER, { ...(await readMachine(w.db, OWNER, MCH)), last_heartbeat_at: new Date(w.now.ms + 86_400_000).toISOString() });
    w.now.ms += 8.5 * MINUTE - 1;
    expect(await counts()).toEqual({ waiting: 0, stopped: 0 });
    w.now.ms += 1;
    expect(await detail(w, id)).toMatchObject({ answerable: true, triage_reason: "timed_out" });
  });

  it("つながり直した後の、期限の残る依頼への捌く者の答えを受ける（#3606）", async () => {
    const { w, id, reconnect } = await disconnected({ butler: true });
    w.now.ms += 19 * MINUTE;
    await reconnect();
    expect(await w.triages([triage({ action: "answer", word: "reply" as const, option: "足さない" })])).toEqual([{ result: "recorded", question_id: null }]);
    expect(await detail(w, id)).toMatchObject({ state: "answered" });
  });

  it.each([["バトラー", true, 1], ["オーガナイザー", false, 0]] as const)("接続が 1 時間切れたら、%s待ちの依頼を理由 disconnected で人へ出し、つながった後も理由を残して 1 回だけ知らせる（#3606）", async (_name, butler, reports) => {
    const { w, id, counts, reconnect } = await disconnected({ butler });
    w.now.ms += 61.5 * MINUTE - 1;
    expect(await counts()).toEqual({ waiting: 0, stopped: 0 });
    w.now.ms += 1;
    expect(await counts()).toEqual({ waiting: 1, stopped: 0 });
    const item = await detail(w, id);
    expect(item).toMatchObject({ answerable: true, can_answer: true, triage_reason: "disconnected" });
    expect(shapeOf("approvals.get").safeParse({ ok: true, item }).error).toBeUndefined();
    await reconnect();
    await reconnect();
    expect(approvalRow(w, id)).toMatchObject({ triage: "human", triage_reason: "disconnected" });
    expect(w.table.rows("notices")).toHaveLength(1);
    expect((await toldTo(w, "organizer-1")).filter((text) => text.includes("PC の接続が切れていて捌けず人へ出た"))).toHaveLength(reports);
  });

  it("人だけが回答する依頼は、PC の接続が切れても一覧に残る（#3606）", async () => {
    const { w, id } = await held(verifying({ ...VERIFY, acceptance_test_id: "acme-row-1" }), { butler: true });
    w.machine(MCH, OWNER, { last_heartbeat_at: new Date(w.now.ms).toISOString() });
    for (const minutes of [5, 30, 120]) {
      w.now.ms += minutes * MINUTE;
      expect(await listed(w)).toEqual([expect.objectContaining({ approval_id: id, answerable: true, triaged_by: null })]);
    }
  });

  it.each([
    ["要求の承認", { step: "approve_requirement", issue: 12 }],
    ["PR を作らないリリースの承認（#2306）", { step: "release", issue: null }],
  ])("%s など organizerMayAnswer が許さないものは、バトラーが答えても 403 human_only で拒む", async (_name, over) => {
    const { w, id } = await held(asking({ ...over, pr: null, material: MATERIAL, issuer: "referee" }), { butler: true });
    expect(await w.triages([triage({ action: "answer", word: "approved" as const })])).toEqual([{ result: "refused", status: 403, reason: "human_only" }]);
    expect(await detail(w, id)).toMatchObject({ state: "waiting", answerable: false });
  });

  it("バトラーの答えは、答えの行と操作の記録に主体 butler で残り、捌いた結果は 1 つの文でオーガナイザーの会話へ届く", async () => {
    const { w, id } = await held(asking(), { butler: true });
    const second = await w.requestApproval({ ...asking(), digest: CHANGED });
    expect(second).toBe("recorded");
    const answer = triage({ action: "answer", word: "reply" as const, option: "足さない", text: "待ちは 1 日" });
    expect(await w.triages([answer, { ...triage({ action: "escalate", relay: RELAY }), digest: CHANGED }])).toEqual([
      { result: "recorded", question_id: null },
      { result: "recorded", question_id: null },
    ]);
    expect(w.table.rows("decisions").find((r) => String(r["sk"]).includes("#ANSWER#"))).toMatchObject({ answered_by: { kind: "butler", user_id: OWNER } });
    const audits = w.table.rows("audit").filter((r) => r["operation"] === "machine.approval_triages.create");
    expect(audits.map((r) => [(r["actor"] as Record<string, unknown>)["conversation_role"], r["item_index"]])).toEqual([
      ["butler", 0],
      ["butler", 1],
    ]);
    expect(audits[0]?.["target_ids"]).toEqual([MCH, id]);
    const told = await toldTo(w, "organizer-1");
    expect(told).toHaveLength(1);
    expect(told[0]?.split("\n").slice(1)).toEqual([`- acme/web・自分で回答した・${ASK.question}・待ちは 1 日`, `- acme/web・人へ出した・${ASK.question}・${RELAY.title}`]);
    // 応答を失って送り直した返しは、もう一度知らせない
    expect(await w.triages([answer])).toEqual([{ result: "recorded", question_id: null }]);
    expect(await toldTo(w, "organizer-1")).toHaveLength(1);
  });

  describe("まだ渡っていない前の知らせがあるとき（#3601）", () => {
    const notices = async (w: World) => (await readInputs(w.db, MCH, w.now.ms)).filter((r) => r.session_id === "organizer-1" && r.answers[0]?.startsWith("バトラーが") === true);
    const rowsOf = (row: LocalInputRow | undefined) => row?.answers[0]?.split("\n").slice(1);
    const ANSWERED = `- acme/web・自分で回答した・${ASK.question}・待ちは 1 日`;
    const ESCALATED = `- acme/web・人へ出した・${ASK.question}・${RELAY.title}`;
    const answer = () => triage({ action: "answer", word: "reply" as const, option: "足さない", text: "待ちは 1 日" });
    const escalate = () => ({ ...triage({ action: "escalate", relay: RELAY }), digest: CHANGED });
    const twoAsks = async () => {
      const { w } = await held(asking(), { butler: true });
      expect(await w.requestApproval({ ...asking(), digest: CHANGED })).toBe("recorded");
      return w;
    };

    it("別々の返しの結果を、待っている 1 つの文にまとめ、前の文は渡さない", async () => {
      const w = await twoAsks();
      await w.triages([answer()]);
      await w.triages([escalate()]);
      expect((await notices(w)).map((row) => row.state)).toEqual(["withdrawn", "pending"]);
      const { inputs } = (await inputsList(w.db, MCH, { messages: true, origins: true }, w.now.ms))!;
      expect(inputs.filter((i) => i.session_id === "organizer-1").map((i) => i.answers[0]?.split("\n").slice(1))).toEqual([[ANSWERED, ESCALATED]]);
    });

    it("期限切れの知らせも、待っている文にまとめる", async () => {
      const w = await twoAsks();
      await w.triages([answer()]);
      w.now.ms += 10 * 60_000;
      await w.waits([place([DIGEST, CHANGED])]);
      const waiting = (await notices(w)).filter((row) => row.state === "pending");
      expect(waiting.map(rowsOf)).toEqual([[ANSWERED, `- acme/web・期限までに捌かず人へ出た・${ASK.question}`]]);
    });

    it("渡し始めた知らせには足さず、新しい文を作る", async () => {
      const w = await twoAsks();
      await w.triages([answer()]);
      const [first] = await notices(w);
      expect((await writeAtomically(w.db, [moveTo(first!, { state: "claimed", failure: undefined }, "fail")])).ok).toBe(true);
      await w.triages([escalate()]);
      expect((await notices(w)).map((row) => [row.state, rowsOf(row)])).toEqual([["claimed", [ANSWERED]], ["pending", [ESCALATED]]]);
    });

    it("まとめる間に前の知らせを渡し始めたら、読み直して新しい文を作り、結果を失わない", async () => {
      const w = await twoAsks();
      await w.triages([answer()]);
      const [first] = await notices(w);
      const { transactWrite } = w.db;
      let raced = false;
      w.db.transactWrite = async (items) => {
        if (!raced && items.some((item) => "key" in item && item.key["sk"] === `INPUT#${first!.input_id}`)) {
          raced = true;
          w.table.seed("local", { ...w.table.rows("local").find((r) => r["input_id"] === first!.input_id)!, state: "claimed", version: first!.version + 1 });
        }
        return await transactWrite.call(w.db, items);
      };
      await w.triages([escalate()]);
      expect(raced).toBe(true);
      expect((await notices(w)).map((row) => [row.state, rowsOf(row)])).toEqual([["claimed", [ANSWERED]], ["pending", [ESCALATED]]]);
    });

    it("止まっているセッションは、知らせが待っていても再開しない", async () => {
      const w = await twoAsks();
      await w.triages([answer()]);
      const containers = () => w.table.rows("local").filter((r) => String(r["sk"]).startsWith("CONTAINER#") || r["session_id"] === SES);
      const row = containers().find((r) => r["state"] === "running")!;
      w.table.seed("local", { ...row, state: "stopped" });
      const before = containers();
      await w.waits([place([DIGEST, CHANGED])]);
      expect(containers()).toEqual(before);
      expect((await notices(w)).map((r) => r.state)).toEqual(["pending"]);
    });
  });

  it("オーガナイザーがいなければ、バトラーが捌いた結果も期限切れも送らない", async () => {
    const { w } = await held(asking(), { conversation: false, butler: true });
    expect(await w.triages([triage({ action: "withdraw", reason: "自分で決めた" })])).toEqual([{ result: "recorded", question_id: QUESTION }]);
    const late = await held(asking(), { conversation: false, butler: true });
    late.w.now.ms += 10 * 60_000;
    await late.w.waits([place([DIGEST])]);
    for (const world of [w, late.w]) expect((await readInputs(world.db, MCH, world.now.ms)).filter((r) => !r.answers[0]?.includes("nd-approvals"))).toEqual([]);
  });

  it("オーガナイザーの答えは今のとおり主体 organizer で残り、オーガナイザーへ知らせの文を送らない", async () => {
    const { w } = await held();
    expect(await w.triages([triage({ action: "answer", word: "reply" as const, option: "足さない" })])).toEqual([{ result: "recorded", question_id: null }]);
    expect(w.table.rows("audit").filter((r) => r["operation"] === "machine.approval_triages.create").map((r) => (r["actor"] as Record<string, unknown>)["conversation_role"])).toEqual(["organizer"]);
    expect((await toldTo(w, "organizer-1")).filter((text) => text.startsWith("バトラーが"))).toEqual([]);
  });

  it("バトラーが出した `ndf ask` は、すぐ人へ出す", async () => {
    const { w, id, row } = await held(asking({ issuer: "butler" }), { butler: true });
    expect(row).toMatchObject({ answerable: true });
    expect(approvalRow(w, id)).toMatchObject({ issuer: "butler" });
    expect(approvalRow(w, id)["triage"]).toBeUndefined();
  });

  it("ほかのコンテナとほかのマシンからの返しは、依頼が無いものとして 404 で断る", async () => {
    const { w } = await held();
    expect(await w.triages([{ ...triage({ action: "withdraw", reason: "x" }), container_id: `ses_${uuid(0x52)}` }])).toEqual([{ result: "refused", status: 404, reason: "not_found" }]);
    expect(await w.triages([triage({ action: "withdraw", reason: "x" })], MEMBER_MCH, MEMBER)).toEqual([{ result: "refused", status: 404, reason: "not_found" }]);
  });
});

describe("同じ問いへ前の答えを送り直す（#1448）", () => {
  const ASKED = { ...requestOf(), issue: null, pr: null, step: "ask", what: ASK.question, material: { ...MATERIAL, ask: ASK }, issuer: "worker" as const };
  const SES2 = `ses_${uuid(0x52)}` as const;
  let ids = 0x7800;
  const butlerRow = (w: World) =>
    writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: SES, session_id: "butler-1", name: "", role: "butler", started_at: new Date(w.now.ms).toISOString(), files: {}, next_seq: 1, expire_at: Math.floor(w.now.ms / 1000) + 86_400 });
  const approvals = (w: World) => w.table.rows("decisions").filter((r) => String(r["sk"]).startsWith("APPROVAL#") && !String(r["sk"]).includes("#ANSWER#") && r["state"] !== undefined);
  const answerOf = (w: World, approvalId: unknown) => w.table.rows("decisions").find((r) => r["parent_id"] === approvalId && String(r["sk"]).includes("#ANSWER#"));
  const toldButler = async (w: World) => (await readInputs(w.db, MCH, w.now.ms)).filter((r) => r.session_id === "butler-1").map((r) => r.answers[0] ?? "");

  // バトラーのいるセッション。ワーカーが問いを出し、バトラーが答え、nd ランタイムが受け取って待ちが解けるまで
  function butlerWorld() {
    const w = sessionWorld();
    w.table.seed("local", butlerRow(w));
    return w;
  }
  /** 依頼を出す。返すのは作った依頼の行 */
  async function ask(w: World, over: Partial<ApprovalRequest> = {}) {
    const request = { ...ASKED, ...over };
    expect(await w.waits([{ container_id: request.container_id, repository: request.repository, digests: [request.digest] }])).toMatchObject({ approvals_wanted: [{ container_id: request.container_id, digest: request.digest }] });
    const before = new Set(approvals(w).map((r) => r["approval_id"]));
    expect(await w.requestApproval(request)).toBe("recorded");
    return approvals(w).find((r) => !before.has(r["approval_id"]))!;
  }
  /** 答えを nd ランタイムが受け取り、待ちが解ける */
  async function deliver(w: World, over: Partial<ApprovalRequest> = {}) {
    const request = { ...ASKED, ...over };
    const answers = await w.answers();
    await w.waits([{ container_id: request.container_id, repository: request.repository, digests: [] }]);
    return answers;
  }
  const butlerAnswers = (w: World, container_id: string = SES, digest = DIGEST) =>
    w.triages([{ request_id: uuid((ids += 1)), container_id, digest, action: "answer", word: "reply", option: "足さない", text: "待ちは 1 日" }]);

  it("2 回目の依頼には前の答えを主体 system で 1 回だけ送り直し、3 回目は経緯を添えてバトラーへ回す", async () => {
    const w = butlerWorld();
    await ask(w);
    expect(await butlerAnswers(w)).toEqual([{ result: "recorded", question_id: null }]);
    expect(await deliver(w)).toEqual([expect.objectContaining({ kind: "ask", option: "足さない", note: "待ちは 1 日" })]);

    w.now.ms += 60 * 60_000;
    const second = await ask(w);
    expect(second).toMatchObject({ state: "answered", delivery: "pending" });
    expect(second["waiting_since"]).toBeUndefined();
    expect(second["triage"]).toBeUndefined();
    expect(answerOf(w, second["approval_id"])).toMatchObject({ word: "reply", option: "足さない", reason: "待ちは 1 日", answered_by: { kind: "system", user_id: OWNER }, answered_at: new Date(w.now.ms).toISOString() });
    // 人には出さず、知らせず、バトラーにも頼まない
    expect(await listed(w)).toEqual([]);
    expect(w.table.rows("notices")).toEqual([]);
    expect(await w.waits([place([DIGEST])])).toEqual({ has_approval_answers: true });
    expect(await toldButler(w)).toEqual([]);
    expect(await deliver(w)).toEqual([expect.objectContaining({ kind: "ask", question_id: QUESTION, option: "足さない", note: "待ちは 1 日" })]);

    const third = await ask(w);
    expect(third).toMatchObject({ state: "waiting", triage: "butler", repeated: true });
    expect(answerOf(w, third["approval_id"])).toBeUndefined();
    await w.waits([place([DIGEST])]);
    expect(await toldButler(w)).toEqual([expect.stringContaining(TRIAGE_REPEATED_NOTE)]);
  });

  // 送り直した前の答えに、nd ランタイムが launch_failed を返した依頼
  async function resentReturned(w: World) {
    const second = await ask(w);
    const [told] = await w.answers();
    expect(await w.answerFailed({ state: "failed", answer_id: told!.answer_id, container_id: SES, repository: "acme/web", issue: null, digest: DIGEST, reason: "launch_failed", text: null })).toBe("recorded");
    return second["approval_id"];
  }

  it("送り直した答えを渡せずに戻った依頼は、バトラーを待ち、期限を過ぎて人へ出たときに 1 回だけ知らせる（#1978）", async () => {
    const w = butlerWorld();
    await ask(w);
    await butlerAnswers(w);
    await deliver(w);
    const id = await resentReturned(w);
    await w.waits([place([DIGEST])]);
    expect(await listed(w)).toEqual([expect.objectContaining({ approval_id: id, state: "waiting", answerable: false })]);
    expect(await toldButler(w)).toHaveLength(1);
    expect(w.table.rows("notices")).toEqual([]);
    w.now.ms += 10 * 60_000;
    w.machine(MCH);
    await w.waits([place([DIGEST])]);
    await w.waits([place([DIGEST])]);
    expect(await listed(w)).toEqual([expect.objectContaining({ approval_id: id, answerable: true })]);
    expect(w.table.rows("notices").map((row) => row["target_id"])).toEqual([id]);
  });

  it("送り直した答えを渡せずに戻った依頼は、捌く者がいなければすぐ人へ出て 1 回だけ知らせる（#1978）", async () => {
    const w = sessionWorld();
    const first = await ask(w);
    await answerTo(w, first["approval_id"], { answer: "reply", option: "足す" });
    await deliver(w);
    const id = await resentReturned(w);
    await w.waits([place([DIGEST])]);
    await w.waits([place([DIGEST])]);
    expect(await detail(w, id)).toMatchObject({ state: "waiting", answerable: true, triage_reason: "no_organizer" });
    expect(w.table.rows("notices").filter((row) => row["target_id"] === id)).toHaveLength(1);
  });

  it("送り直したことは、操作の記録に主体 system・理由 repeated_question でプロジェクトの区切りに残る", async () => {
    const w = butlerWorld();
    await ask(w);
    await butlerAnswers(w);
    await deliver(w);
    const second = await ask(w);
    const rows = w.table.rows("audit").filter((r) => (r["actor"] as Record<string, unknown>)["kind"] === "system");
    expect(rows).toEqual([expect.objectContaining({ pk: `PROJECT#${PRJ}`, operation: "machine.approvals.create", channel: "machine", project_id: PRJ, target_ids: [second["approval_id"]], result: { outcome: "ok", status: 200, reasons: ["repeated_question"] } })]);
    expect(rows[0]?.["actor"]).toEqual({ kind: "system" });
  });

  it("人の答えも、送り直す", async () => {
    const w = sessionWorld();
    const first = await ask(w);
    expect(await answerTo(w, first["approval_id"], { answer: "reply", option: "足す", reason: "今月だけ" })).toMatchObject({ ok: true });
    await deliver(w);
    const second = await ask(w);
    expect(answerOf(w, second["approval_id"])).toMatchObject({ word: "reply", option: "足す", reason: "今月だけ", answered_by: { kind: "system" } });
  });

  it("送り直した依頼にも、PR の番号と出した役を残す（現状固定）", async () => {
    const w = butlerWorld();
    await ask(w, { pr: 80 });
    await butlerAnswers(w);
    await deliver(w);
    expect(await ask(w, { pr: 80 })).toMatchObject({ state: "answered", pr: 80, issuer: "worker", origin: { repository: "acme/web", container_id: SES } });
  });

  it.each([
    ["24 時間を過ぎた答え", async (w: World) => {
      w.now.ms += 24 * 60 * 60_000;
      return ask(w);
    }],
    ["digest の違う依頼", async (w: World) => ask(w, { digest: CHANGED })],
    ["出所（コンテナ）の違う依頼", async (w: World) => {
      w.session({ session_id: SES2 });
      return ask(w, { container_id: SES2 });
    }],
  ])("%s には送り直さず、ふつうの依頼として捌く者へ回す", async (_name, again) => {
    const w = butlerWorld();
    await ask(w);
    await butlerAnswers(w);
    await deliver(w);
    w.now.ms += 1;
    const next = await again(w);
    expect(next["state"]).toBe("waiting");
    expect(next["repeated"]).toBeUndefined();
    expect(answerOf(w, next["approval_id"])).toBeUndefined();
    expect(w.table.rows("audit").filter((r) => (r["actor"] as Record<string, unknown>)["kind"] === "system")).toEqual([]);
  });

  it("答えを渡せずに閉じた依頼と、答える前に取り消した依頼の問いには、送り直さない", async () => {
    const w = butlerWorld();
    const first = await ask(w);
    await butlerAnswers(w);
    // nd ランタイムが受け取る前に待ちが解けた
    await w.waits([place([])]);
    expect(approvals(w).find((r) => r["approval_id"] === first["approval_id"])).toMatchObject({ delivery: "failed" });
    expect(await ask(w)).toMatchObject({ state: "waiting", triage: "butler" });
    await w.waits([place([])]);
    expect(await ask(w)).toMatchObject({ state: "waiting", triage: "butler" });
  });

  it.each([
    ["要求の承認", { step: "approve_requirement", issue: 12, material: MATERIAL, issuer: "referee" as const }, { answer: "approved" }],
    ["リリースの承認", { step: "approve_merge", issue: 12, material: MATERIAL, issuer: "worker" as const }, { answer: "approved" }],
    ["取り返しのつかない操作（戻し方の無い質問）", { material: { ...MATERIAL, ask: { ...ASK, reversible: null } } }, { answer: "reply", option: "足す" }],
  ])("%s は人に限るので送り直さず、人へ出す", async (_name, over, answer) => {
    // 捌く者のいないセッションでは、依頼はすぐ人へ出る
    const w = sessionWorld();
    const first = await ask(w, over);
    expect(await answerTo(w, first["approval_id"], answer)).toMatchObject({ ok: true });
    await deliver(w, over);
    const second = await ask(w, over);
    expect(second).toMatchObject({ state: "waiting", triage: "human", triage_reason: "no_organizer" });
    expect(second["repeated"]).toBeUndefined();
    expect(answerOf(w, second["approval_id"])).toBeUndefined();
    expect(await listed(w)).toEqual([expect.objectContaining({ approval_id: second["approval_id"], answerable: true })]);
  });
});

describe("承認待ちが変わったと分かる値（#2290。session_containers.list の approvals_mark）", () => {
  const markOf = async (w: World, principal = human(OWNER)) => (await w.read(principal, "session_containers.list", {})).items.find((row) => row["session_id"] === SES)?.["approvals_mark"];

  it("何も変わらない間は同じ値で、依頼が出たときと答えたときに変わる。値を作るときに GitHub へ聞かない", async () => {
    let asked = 0;
    const pullRequest: GithubApp["pullRequest"] = async () => {
      asked += 1;
      return { head_sha: HEAD, changed_files: 1, changed_lines: 1, ci: "success" };
    };
    const w = sessionWorld({ pullRequest });
    w.machine(MCH, OWNER, { containers: "ready" });
    const none = await markOf(w);
    expect(none).toEqual(expect.any(String));
    const { id, answer } = await requested(w);
    const before = asked;
    const waiting = await markOf(w);
    w.now.ms += 60_000;
    expect(await markOf(w)).toBe(waiting);
    expect(waiting).not.toBe(none);
    expect(asked).toBe(before);
    expect(await answer({ answer: "approved" })).toMatchObject({ ok: true });
    expect(id).toBeDefined();
    expect(await markOf(w)).toBe(none);
  });

  it("行が書き換わらなくても、オーガナイザーの捌く期限を過ぎて人へ出たときに変わる", async () => {
    const { w } = await requested();
    // 時刻を進めても PC の接続が切れたことにならないよう、最後のハートビートを先の時刻にする
    w.machine(MCH, OWNER, { containers: "ready", last_heartbeat_at: new Date(w.now.ms + 86_400_000).toISOString() });
    const row = w.table.rows("decisions").find((r) => /^APPROVAL#[^#]+$/.test(String(r["sk"])))!;
    w.table.seed("decisions", { ...row, triage: "organizer", triage_until: new Date(w.now.ms + 20 * 60_000).toISOString() });
    const held = await markOf(w);
    w.now.ms += 20 * 60_000 - 1;
    expect(await markOf(w)).toBe(held);
    w.now.ms += 1;
    expect(await markOf(w)).not.toBe(held);
  });

  it("委任には返さず、待っている印を読めなければ、値を省いて一覧を返す", async () => {
    const { w } = await requested();
    w.machine(MCH, OWNER, { containers: "ready" });
    const owned = delegation(OWNER) as Extract<ReturnType<typeof delegation>, { kind: "delegation" }>;
    const agent = { ...owned, scope: { ...owned.scope, localMachines: true } };
    expect((await w.read(agent, "session_containers.list", {})).items).toEqual([expect.not.objectContaining({ approvals_mark: expect.anything() })]);
    const open = w.table.rows("decisions").find((r) => String(r["sk"]).startsWith("OPEN#"))!;
    w.table.seed("decisions", { ...open, digest: "broken" });
    expect((await w.read(human(OWNER), "session_containers.list", {})).items).toEqual([expect.not.objectContaining({ approvals_mark: expect.anything() })]);
  });
});

describe("答えを受けるかの確かめと、答えに残す欄", () => {
  it("開発者モードの接続の答えには、その印を残す", async () => {
    const { w, id, answer } = await requested();
    expect(await answer({ answer: "approved" }, { ...human(OWNER), developer: { kind: "connected" } } as ReturnType<typeof human>)).toMatchObject({ ok: true });
    expect(w.table.rows("decisions").find((row) => row["parent_id"] === id && row["word"] === "approved")).toMatchObject({ developer_mode: { kind: "connected" } });
  });

  it("認可が通した後に依頼を読めなければ、404 で断る", async () => {
    const ctx = { authz: { projectId: null } } as unknown as HandlerContext;
    expect(await approvalsAnswerHandler(async () => ({ writes: [] }))({ approval_id: "apr_none", answer: "approved" }, ctx)).toEqual({ result: refusal(404, "not_found"), writes: [] });
  });

  it("前の依頼の取り消しが届く前でも、出し直された承認への答えは受けない", async () => {
    const { w, id, answer } = await requested();
    const before = w.table.rows("decisions").filter((row) => row["approval_id"] === id && (row["sk"] === `APPROVAL#${String(id)}` || row["sk"] === `OPEN#${SES}#${DIGEST}`));
    // 同じセッションを別の PC へ移した
    w.session({ machine_id: MCH2 });
    w.now.ms += 60_000;
    expect(await w.requestApproval(requestOf(), MCH2)).toBe("recorded");
    for (const row of before) w.table.seed("decisions", row);
    expect(await detail(w, id)).toMatchObject({ state: "waiting" });
    expect(await answer({ answer: "approved" })).toMatchObject(refusal(409, "state_mismatch"));
  });

  it("呼び名の無い人の回答には、呼び名を添えない", async () => {
    const { w, id } = await requested(sessionWorld(), { issue: null, pr: null, step: "ask", what: ASK.question, material: { ...MATERIAL, summary: null, design_review: null, diff: null, ask: ASK } });
    const user = w.table.rows("users").find((row) => row["user_id"] === OWNER)!;
    w.table.seed("users", { ...user, display_name: "" });
    expect(await answerTo(w, id, { answer: "reply", option: "足さない" })).toMatchObject({ ok: true });
    expect(w.table.rows("decisions").find((row) => row["answer_id"] !== undefined && row["word"] === "reply")).not.toHaveProperty("answered_by_name");
  });
});
