import type { ApprovalRequest, LaneRunItem } from "@nd-factory/contracts/machine-endpoint";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { writeRow } from "@nd-factory/contracts/row-codec";
import type { ApprovalMaterial } from "@nd-factory/contracts/rows/decisions";
import { sessionContainerCodec } from "@nd-factory/contracts/rows/local";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { failMachineLanes } from "../../src/modules/sprints/index.ts";
import { bodyOf, newEnv, register, send, serverNonceOf } from "./machine-harness.ts";
import { delegation, human, INC, MCH, MEMBER, MEMBER_MCH, OUTSIDER, OWNER, PRJ, refusal, TEAM, uuid, world } from "./sprint-world.ts";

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

type World = ReturnType<typeof world>;

// 課題 12（と 13）が設計の承認で止まったレーン
async function waiting(w: World, over: Partial<LaneRunItem> = {}, issues = ["acme/web#12"]) {
  const sprintId = await w.started({ issues });
  const laneId = await w.launch(sprintId);
  const heartbeat = (digest = DIGEST, generation = 1) => w.heartbeat([w.run(laneId, [{ issue: 12, result: "waiting", step: "approve_design", pr: 80, approval_digest: digest, ...over }], { generation })]);
  const told = await heartbeat();
  const request = (more: Partial<ApprovalRequest> = {}): ApprovalRequest => ({ lane_id: laneId as ApprovalRequest["lane_id"], generation: 1, issue: 12, step: "approve_design", what: "設計の方針", digest: DIGEST, material: MATERIAL, ...more });
  return { sprintId, laneId, heartbeat, told, request };
}

const listed = async (w: World, item: object = { state: "waiting" }, principal = human(OWNER)) => (await w.read(principal, "approvals.list", item)).items;
const detail = async (w: World, approval_id: unknown, principal = human(OWNER)) => (await w.read(principal, "approvals.get", { approval_id })).item;

async function requested(w: World, over: Partial<LaneRunItem> = {}, issues?: string[]) {
  const at = await waiting(w, over, issues);
  expect(await w.requestApproval(at.request())).toBe("recorded");
  const [row] = await listed(w);
  const approvalId = row?.["approval_id"] as string;
  const answer = (item: object, principal = human(OWNER)) => w.call(principal, "approvals.answer", { approval_id: approvalId, version: 1, material_digest: DIGEST, ...item });
  return { ...at, approvalId, answer };
}

describe("承認の依頼を作る（F11）", () => {
  it("人を待つ課題の資料を受けて依頼を作り、一覧と 1 件で読める", async () => {
    const pullRequest: GithubApp["pullRequest"] = async (_installation, repository, number) => ({ head_sha: HEAD, changed_files: repository === "acme/Web" && number === 80 ? 3 : 0, changed_lines: 40, ci: "success" });
    const w = world({ pullRequest });
    const { sprintId, laneId, told, request, heartbeat } = await waiting(w);
    expect(told.lanes?.[0]).toMatchObject({ approvals_wanted: [12] });
    // 依頼を作るまでは、一覧に出さない
    expect(await listed(w)).toEqual([]);
    expect(await w.requestApproval(request())).toBe("recorded");
    const rows = await listed(w);
    expect(rows).toEqual([
      expect.objectContaining({ gate: "design", title: "設計の方針", issues: ["acme/Web#12"], project_id: PRJ, sprint_id: sprintId, state: "waiting", waiting_since: new Date(w.now.ms).toISOString(), organizer_id: null, version: 1 }),
    ]);
    const item = await detail(w, rows[0]?.["approval_id"]);
    expect(item).toMatchObject({ lane_id: laneId, can_answer: true, material_digest: DIGEST, material: MATERIAL, delivery: null, answer: null, pull_request: { url: "https://github.com/acme/Web/pull/80", github: { head_sha: HEAD, changed_files: 3, changed_lines: 40, ci: "success" } } });
    // 操作の契約の形に合う
    const shapeOf = (name: string) => OPERATIONS.find((op) => op.name === name)?.result as z.ZodType;
    expect(shapeOf("approvals.get").safeParse({ ok: true, item }).error).toBeUndefined();
    expect(shapeOf("approvals.list").safeParse({ ok: true, items: rows, next_cursor: null }).error).toBeUndefined();
    // 作った後は、もう求めない。応答を失った送り直しでも 2 つにならない
    expect((await heartbeat()).lanes?.[0]).not.toHaveProperty("approvals_wanted");
    expect(await w.requestApproval(request())).toBe("recorded");
    expect(await listed(w)).toHaveLength(1);
    expect(await listed(w, { state: "waiting", project_ids: [PRJ], sprint_id: sprintId })).toHaveLength(1);
  });

  it.each([
    ["approve_design", "design"],
    ["approve_merge", "merge"],
    ["approve_rollout", "other"],
  ])("区分は工程の名前で決める: %s → %s", async (step, gate) => {
    const w = world();
    const at = await waiting(w, { step });
    expect(await w.requestApproval(at.request({ step, what: "設計の承認です" }))).toBe("recorded");
    expect(await listed(w)).toEqual([expect.objectContaining({ gate })]);
  });

  it("前の世代・別の要約値・ほかの人のマシンの資料では作らない", async () => {
    const w = world();
    const { request } = await waiting(w);
    expect(await w.requestApproval(request({ generation: 2 }))).toBe("closed");
    expect(await w.requestApproval(request({ digest: CHANGED }))).toBe("closed");
    expect(await w.requestApproval(request({ issue: 13 }))).toBe("closed");
    expect(await w.requestApproval(request(), MEMBER_MCH)).toBe("closed");
    expect(w.table.rows("decisions")).toEqual([]);
  });

  it("1 行に収まらない資料も分けて置き、そのまま読める", async () => {
    const w = world();
    const { request } = await waiting(w);
    // gzip で縮まない文字の並び
    let seed = 1;
    const diff = Array.from({ length: 1_000_000 }, () => String.fromCharCode(97 + ((seed = (seed * 48271) % 2147483647) % 26))).join("");
    expect(await w.requestApproval(request({ material: { ...MATERIAL, diff, truncated: ["diff"] } }))).toBe("recorded");
    expect(w.table.rows("decisions").filter((r) => String(r["sk"]).startsWith("MATERIAL#")).length).toBeGreaterThan(1);
    expect((await detail(w, (await listed(w))[0]?.["approval_id"]))["material"]).toMatchObject({ diff, truncated: ["diff"] });
  });

  it("秘密の形の値と、載せない URL を替えて置く", async () => {
    const w = world();
    const { request } = await waiting(w);
    const signed = "https://amzn-s3-demo-bucket.example.com/x?sig=1";
    const token = `ghp_${"A1b2".repeat(9)}`;
    await w.requestApproval(request({ what: `${signed} を見る`, material: { ...MATERIAL, summary: `[資料](${signed})`, diff: `+${signed}`, merge: { pulls: [], head: null, into: null, deploys_checked: [], risks: [token], reask: null } } }));
    const item = await detail(w, (await listed(w))[0]?.["approval_id"]);
    expect(item).toMatchObject({ title: "載せない URL を見る", material: { summary: "資料（載せない URL）", diff: "+載せない URL", merge: { risks: ["[redacted]"] } } });
    expect(JSON.stringify(item)).not.toMatch(/sig=1|ghp_/);
  });

  it("GitHub から読めなくても、資料は読める", async () => {
    for (const pullRequest of [async () => "unreadable" as const, async () => Promise.reject(new Error("届かない"))]) {
      const w = world({ pullRequest });
      const { approvalId } = await requested(w);
      expect(await detail(w, approvalId)).toMatchObject({ material: MATERIAL, pull_request: { url: "https://github.com/acme/Web/pull/80", github: null } });
    }
  });

  it("見えない人には、無い依頼と同じ答えを返す（I2）", async () => {
    const w = world();
    const { approvalId, answer } = await requested(w);
    expect(await w.read(human(OUTSIDER), "approvals.get", { approval_id: approvalId })).toMatchObject(refusal(404, "not_found"));
    expect(await w.read(human(OWNER), "approvals.get", { approval_id: `apr_${uuid(0xdead)}` })).toMatchObject(refusal(404, "not_found"));
    expect(await w.read(human(OUTSIDER), "approvals.list", { state: "waiting", project_ids: [PRJ] })).toMatchObject(refusal(404, "not_found"));
    expect(await listed(w, { state: "waiting" }, human(OUTSIDER))).toEqual([]);
    expect(await answer({ answer: "approved" }, human(OUTSIDER))).toMatchObject(refusal(404, "not_found"));
  });
});

describe("承認に答える（F12）", () => {
  it("承認を 1 回だけ確定し、答えと送達の待ちを残す（I4）", async () => {
    const w = world();
    const { answer, approvalId, heartbeat } = await requested(w);
    const results = await Promise.all([answer({ answer: "approved" }), answer({ answer: "request_changes", reason: "直して" })]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok)).toMatchObject(refusal(409, "state_mismatch"));
    expect(await detail(w, approvalId)).toMatchObject({ state: "answered", version: 2, delivery: "pending", can_answer: false, waiting_since: null, answer: { answered_by_name: "acme-dev" } });
    expect(await listed(w)).toEqual([]);
    expect(await listed(w, {})).toEqual([expect.objectContaining({ approval_id: approvalId, state: "answered" })]);
    expect((await w.read(human(OWNER), "waiting_counts.get", {})).item).toEqual({ waiting: 0, stopped: 0 });
    // NDF へ渡るまでは同じ承認で待っているが、もう求めない
    expect((await heartbeat()).lanes?.[0]).not.toHaveProperty("approvals_wanted");
    expect(await listed(w)).toEqual([]);
  });

  it("差し戻しの理由を残す", async () => {
    const w = world();
    const { answer, approvalId } = await requested(w);
    expect(await answer({ answer: "request_changes" })).toMatchObject({ ok: false, status: 400 });
    expect(await answer({ answer: "request_changes", reason: "戻り先を書く" })).toMatchObject({ ok: true, item: { state: "answered", version: 2 } });
    expect(await detail(w, approvalId)).toMatchObject({ answer: { word: "request_changes", reason: "戻り先を書く" } });
  });

  it("委任は答えられない（I4）", async () => {
    const w = world();
    const { answer, approvalId } = await requested(w);
    expect(await answer({ answer: "approved" }, delegation(OWNER))).toMatchObject({ status: 403, reason: "human_only" });
    expect(await detail(w, approvalId)).toMatchObject({ state: "waiting" });
    // 委任は読めるが、答えられるとは示さない
    expect(await detail(w, approvalId, delegation(OWNER))).toMatchObject({ can_answer: false });
  });

  it("マシンの持ち主でなければ、読めるが答えられない", async () => {
    const w = world();
    const { answer, approvalId } = await requested(w);
    expect(await detail(w, approvalId, human(MEMBER))).toMatchObject({ can_answer: false, material: MATERIAL });
    expect(await answer({ answer: "approved" }, human(MEMBER))).toMatchObject(refusal(403, "not_machine_owner"));
  });

  it.each([
    ["端末で先に答えた", (w: World, a: Awaited<ReturnType<typeof requested>>) => w.heartbeat([w.run(a.laneId, [{ issue: 12, result: "running", step: "implement" }])])],
    ["止まった", (w: World, a: Awaited<ReturnType<typeof requested>>) => w.heartbeat([w.run(a.laneId, [{ issue: 12, result: "stopped", reason: "検査が落ちた" }])])],
    ["スプリントを取り消した", async (w: World, a: Awaited<ReturnType<typeof requested>>) => w.call(human(OWNER), "sprints.cancel", { sprint_id: a.sprintId, version: (await w.sprint(a.sprintId))["version"] })],
    ["マシンの登録を解除した", (w: World) => failMachineLanes(w.db, MCH, w.now.ms, w.log)],
  ])("待ちが解けた後の答えは確定しない（I4）: %s", async (_name, release) => {
    const w = world();
    const at = await requested(w);
    await release(w, at);
    expect(await detail(w, at.approvalId)).toMatchObject({ state: "canceled", can_answer: false, waiting_since: null });
    expect(await at.answer({ answer: "approved", version: 2 })).toMatchObject(refusal(409, "state_mismatch"));
    expect(await listed(w)).toEqual([]);
    expect(w.table.rows("decisions").some((r) => String(r["sk"]).includes("#ANSWER#"))).toBe(false);
  });

  it("読んだ後に要約値が変わった承認には、答えを確定しない（I5）", async () => {
    const w = world();
    const at = await requested(w);
    // 読んだ資料の要約値が、依頼の今の要約値と違う
    expect(await at.answer({ answer: "approved", material_digest: CHANGED })).toMatchObject(refusal(409, "version_mismatch"));
    // NDF が別の中身の承認で待つようになった。前の依頼は取り消し、新しい依頼を求める
    const told = await at.heartbeat(CHANGED);
    expect(told.lanes?.[0]).toMatchObject({ approvals_wanted: [12] });
    expect(await at.answer({ answer: "approved", version: 2 })).toMatchObject(refusal(409, "state_mismatch"));
    expect(await w.requestApproval(at.request({ digest: CHANGED }))).toBe("recorded");
    const [fresh] = await listed(w);
    expect(fresh?.["approval_id"]).not.toBe(at.approvalId);
    expect(await detail(w, at.approvalId)).toMatchObject({ state: "canceled", answer: null });
  });

  it("費用が変わっても、同じ承認として答えられる", async () => {
    const w = world();
    const at = await requested(w, { usd: 1 });
    await w.heartbeat([w.run(at.laneId, [{ issue: 12, result: "waiting", step: "approve_design", pr: 80, approval_digest: DIGEST, usd: 9 }])]);
    expect(await at.answer({ answer: "approved" })).toMatchObject({ ok: true });
  });

  it("この課題を外すと、その課題だけを取り消し、ほかは続ける", async () => {
    const w = world();
    const at = await requested(w, {}, ["acme/web#12", "acme/web#13"]);
    await w.heartbeat([w.run(at.laneId, [{ issue: 13, result: "running" }])]);
    expect(await at.answer({ answer: "drop" })).toMatchObject({ ok: true });
    expect(await detail(w, at.approvalId)).toMatchObject({ state: "answered", delivery: null, answer: { word: "drop" } });
    expect(await w.lane(at.sprintId)).toMatchObject({ state: "running", issues: [{ issue: "acme/Web#12", state: "dropped" }, { state: "running" }] });
    expect(await w.events(at.sprintId)).toContainEqual(expect.objectContaining({ kind: "canceled", issue: "acme/Web#12" }));
    // 外した後に届いた進みで戻さない
    await at.heartbeat();
    expect((await w.lane(at.sprintId)).issues[0]).toMatchObject({ state: "dropped" });
    await w.heartbeat([w.run(at.laneId, [{ issue: 13, result: "done" }])]);
    expect(await w.lane(at.sprintId)).toMatchObject({ state: "finished" });
  });

  it("どの課題も外したレーンは取り消しになり、同じ課題をまた始められる", async () => {
    const w = world();
    const at = await requested(w);
    expect(await at.answer({ answer: "drop" })).toMatchObject({ ok: true });
    expect(await w.lane(at.sprintId)).toMatchObject({ state: "canceled" });
    expect(await w.sprint(at.sprintId)).toMatchObject({ state: "canceled", end_reason: "canceled" });
    expect(w.openSprints()).toBe(0);
    await w.started();
  });

  it("起票しない答えは、レーンの承認では受けない", async () => {
    const { answer } = await requested(world());
    expect(await answer({ answer: "rejected" })).toMatchObject(refusal(400, "item_invalid"));
  });
});

describe("答えをマシンへ渡す（#576）", () => {
  async function answered(item: object = { answer: "approved" }) {
    const w = world();
    const at = await requested(w);
    expect(await at.answer(item)).toMatchObject({ ok: true });
    const answer = { kind: "answer", lane_id: at.laneId, generation: 1, repository: "acme/Web", issue: 12, digest: DIGEST };
    return { w, at, answer, delivery: async () => (await detail(w, at.approvalId))["delivery"] };
  }

  it("読んだ承認の要約値を添えた指示を、課題が待たなくなるまで返し、進んだら届いたとする", async () => {
    const { w, at, answer, delivery } = await answered({ answer: "request_changes", reason: "--approve" });
    expect(await at.heartbeat()).toMatchObject({ has_lane_instructions: true });
    const listed = await w.instructions();
    expect(listed).toEqual([{ ...answer, answer_id: expect.any(String) as string, word: "request_changes", reason: "--approve" }]);
    expect(await delivery()).toBe("delivering");
    expect(await w.instructions()).toEqual(listed);
    await w.heartbeat([w.run(at.laneId, [{ issue: 12, result: "running" }])]);
    expect(await delivery()).toBe("delivered");
    expect(await w.instructions()).toEqual([]);
  });

  it("受け取る前に端末で進んだか、レーンを取り消したら、答えは渡っていない", async () => {
    const before = await answered();
    await before.w.heartbeat([before.w.run(before.at.laneId, [{ issue: 12, result: "running" }])]);
    expect(await before.delivery()).toBe("failed");

    const { w, at, delivery } = await answered();
    await w.instructions();
    await w.call(human(OWNER), "sprints.cancel", { sprint_id: at.sprintId, version: (await w.sprint(at.sprintId))["version"] });
    expect(await w.instructions()).toEqual([expect.objectContaining({ kind: "stop" })]);
    await w.report([{ ...w.run(at.laneId, [{ issue: 12, result: "waiting", approval_digest: DIGEST }]), state: "stopped" }]);
    expect(await delivery()).toBe("failed");
  });

  it("渡せなければ理由を添えて待ちに戻し、もう一度答えられる。前の答えの結果は受けない", async () => {
    const { w, at, delivery } = await answered();
    const [instruction] = await w.instructions();
    if (instruction?.kind !== "answer") throw new Error("答えの指示が無い");
    const { lane_id, generation, issue, answer_id } = instruction;
    const failure = { lane_id, generation, issue, answer_id, state: "answer_failed", reason: "answer_unavailable", text: "端末で答える" } as const;
    expect(await w.report([{ ...failure, answer_id: uuid(0xdead) }])).toEqual(["closed"]);
    expect(await w.report([failure])).toEqual(["recorded"]);
    expect(await detail(w, at.approvalId)).toMatchObject({ state: "waiting", can_answer: true, answer: null, delivery: "failed", delivery_reason: "answer_unavailable", delivery_text: "端末で答える" });
    // 文は、マシンの持ち主本人にだけ見せる
    expect(await detail(w, at.approvalId, human(MEMBER))).toMatchObject({ delivery_reason: "answer_unavailable", delivery_text: null });
    expect((await w.read(human(OWNER), "waiting_counts.get", {})).item).toEqual({ waiting: 1, stopped: 0 });
    expect(await w.instructions()).toEqual([]);
    expect(await w.report([failure])).toEqual(["closed"]);
    expect(await at.answer({ answer: "approved", version: (await detail(w, at.approvalId))["version"] })).toMatchObject({ ok: true });
    expect(await detail(w, at.approvalId)).toMatchObject({ delivery: "pending", delivery_reason: null, delivery_text: null });
    expect(await delivery()).toBe("pending");
  });
});

describe("セッションの承認", () => {
  const SES = `ses_${uuid(0x51)}` as const;
  const place = (digests: string[]) => ({ container_id: SES, repository: "acme/web", digests });
  // NDF が新しい項目を知らせる資料
  const TOLD: ApprovalMaterial = {
    ...MATERIAL,
    behavior_change: { state: "known", before: "選べない", after: "https://example.com/x で絞れる" },
    unverified: { state: "unavailable", reason: "回答を読めない", items: [{ what: "本番の量", impact: "遅くなる" }] },
    rollback: { state: "none", detail: "戻す手順が要らない" },
  };
  const requestOf = (over: object = {}) => ({ container_id: SES, repository: "acme/web", issue: 12, pr: 80, step: "approve_merge", what: "本番へのマージ", digest: DIGEST, material: TOLD, ...over }) as Parameters<World["requestApproval"]>[0];
  const answerTo = (w: World, approval_id: unknown, item: object, principal = human(OWNER)) => w.call(principal, "approvals.answer", { approval_id, version: 1, material_digest: DIGEST, ...item });

  function sessionWorld() {
    const w = world();
    const at = new Date(w.now.ms).toISOString();
    w.table.seed("local", writeRow(sessionContainerCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, session_id: SES, project_id: PRJ, team_id: TEAM, repository: "acme/Web", branch: null, state: "running", step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, created_at: at, updated_at: at }));
    return w;
  }
  async function made() {
    const w = sessionWorld();
    expect(await w.waits([place([DIGEST])])).toEqual({ approvals_wanted: [{ container_id: SES, digest: DIGEST }] });
    expect(await w.requestApproval(requestOf())).toBe("recorded");
    const [row] = await listed(w);
    return { w, id: row?.["approval_id"] };
  }

  it("コンテナの中の実行が待つ承認から依頼を 1 つ作り、持ち主にだけ置き場を返す", async () => {
    const { w, id } = await made();
    expect(await w.requestApproval(requestOf())).toBe("recorded");
    expect(await w.waits([place([DIGEST])])).toEqual({});
    const at = { machine_id: MCH, container_id: SES, repository: "acme/web" };
    expect(await listed(w)).toEqual([expect.objectContaining({ gate: "merge", issues: ["acme/web#12"], sprint_id: null, project_id: PRJ, place: at })]);
    const item = await detail(w, id);
    // 値がある・無し・取れなかったを見分けられ、知らせない項目は無いまま。載せない URL は新しい項目からも外す
    expect(item).toMatchObject({ lane_id: null, can_answer: true, place: at, pull_request: { url: "https://github.com/acme/web/pull/80" }, material: { behavior_change: { state: "known", after: "載せない URL で絞れる" }, unverified: TOLD.unverified, rollback: TOLD.rollback } });
    expect(item["material"]).not.toHaveProperty("impact");
    const shape = OPERATIONS.find((op) => op.name === "approvals.get")?.result as z.ZodType;
    expect(shape.safeParse({ ok: true, item }).error).toBeUndefined();
    expect(await detail(w, id, human(MEMBER))).toMatchObject({ place: null, can_answer: false });
    expect((await w.read(human(OWNER), "waiting_counts.get", {})).item).toEqual({ waiting: 1, stopped: 0 });
  });

  it("知らないコンテナと、別のリポジトリの資料では作らない", async () => {
    const w = sessionWorld();
    expect(await w.requestApproval(requestOf({ container_id: `ses_${uuid(0x52)}` }))).toBe("closed");
    expect(await w.requestApproval(requestOf({ repository: "acme/api" }))).toBe("closed");
    expect(await w.requestApproval(requestOf(), MEMBER_MCH, MEMBER)).toBe("closed");
    expect(w.table.rows("decisions")).toEqual([]);
  });

  it("読んだ資料と要約値が違えば受けず、持ち主が答えると、待ちが解けるまで同じ指示を返す", async () => {
    const { w, id } = await made();
    expect(await answerTo(w, id, { answer: "approved", material_digest: CHANGED })).toMatchObject(refusal(409, "version_mismatch"));
    expect(await answerTo(w, id, { answer: "approved" }, human(MEMBER))).toMatchObject(refusal(403, "not_machine_owner"));
    expect(await answerTo(w, id, { answer: "drop" })).toMatchObject(refusal(400, "item_invalid"));
    expect(await answerTo(w, id, { answer: "request_changes", reason: "直して" })).toMatchObject({ ok: true });
    expect(await w.waits([place([DIGEST])])).toEqual({ has_lane_instructions: true });
    const told = await w.instructions();
    expect(told).toEqual([{ kind: "session_answer", answer_id: expect.any(String) as string, container_id: SES, repository: "acme/web", issue: 12, digest: DIGEST, word: "request_changes", reason: "直して" }]);
    expect(await w.instructions()).toEqual(told);
    await w.waits([place([])]);
    expect(await detail(w, id)).toMatchObject({ state: "answered", delivery: "delivered", answer: { word: "request_changes", answered_by_name: "acme-dev" } });
    expect(await w.instructions()).toEqual([]);
  });

  it("渡せなければ理由を添えて待ちに戻し、もう一度答えられる", async () => {
    const { w, id } = await made();
    await answerTo(w, id, { answer: "approved" });
    const [told] = await w.instructions();
    if (told?.kind !== "session_answer") throw new Error("答えの指示が無い");
    const failure = { state: "session_answer_failed", answer_id: told.answer_id, container_id: told.container_id, repository: told.repository, issue: 12, digest: DIGEST, reason: "launch_failed", text: "動いていない" } as const;
    expect(await w.report([{ ...failure, answer_id: uuid(0xdead) }, failure])).toEqual(["closed", "recorded"]);
    const back = await detail(w, id);
    expect(back).toMatchObject({ state: "waiting", can_answer: true, delivery: "failed", delivery_reason: "launch_failed", delivery_text: "動いていない" });
    expect(await answerTo(w, id, { answer: "approved", version: back["version"] })).toMatchObject({ ok: true });
  });

  it.each([
    ["別の承認に替わった", (w: World) => w.waits([place([CHANGED])])],
    ["コンテナが消えた", (w: World) => w.waits([], [])],
    ["マシンの登録を解除した", (w: World) => failMachineLanes(w.db, MCH, w.now.ms, w.log)],
  ])("待ちが解けた依頼は取り消し、答えを受けない（I4）: %s", async (_name, release) => {
    const { w, id } = await made();
    await release(w);
    expect(await detail(w, id)).toMatchObject({ state: "canceled", can_answer: false });
    expect(await answerTo(w, id, { answer: "approved", version: 2 })).toMatchObject(refusal(409, "state_mismatch"));
  });

  it("止まっているか読めなかったコンテナの依頼は、待ったままにする", async () => {
    const { w, id } = await made();
    await w.waits([], [SES]);
    expect(await detail(w, id)).toMatchObject({ state: "waiting", can_answer: true });
  });

  it("リリースの確認は、課題を持たない依頼にする", async () => {
    const w = sessionWorld();
    const material: ApprovalMaterial = { ...MATERIAL, summary: null, design_review: null, diff: null, included_pulls: { state: "known", items: [{ number: 7, title: "直した" }] } };
    expect(await w.requestApproval(requestOf({ issue: null, pr: null, step: "release", what: "2.4.0 を出しますか", material }))).toBe("recorded");
    const [row] = await listed(w);
    expect(row).toMatchObject({ gate: "release", issues: [], title: "2.4.0 を出しますか" });
    expect(await answerTo(w, row?.["approval_id"], { answer: "approved" })).toMatchObject({ ok: true });
    expect(await w.instructions()).toEqual([expect.objectContaining({ kind: "session_answer", issue: null, word: "approved" })]);
  });
});

describe("ndf ask の質問（#629）", () => {
  const SES = `ses_${uuid(0x61)}` as const;
  const QUESTION = "0123456789abcdef0123456789abcdef";
  const place = (digests: string[]) => ({ container_id: SES, repository: "acme/web", digests });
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
  const materialOf = (ask = ASK): ApprovalMaterial => ({ summary: null, design_review: null, diff: null, merge: null, ask, unknown_fields: [], truncated: [] });
  const requestOf = (over: object = {}) =>
    ({ container_id: SES, repository: "acme/web", issue: null, pr: null, step: "ask", what: ASK.question, digest: DIGEST, material: materialOf(), ...over }) as Parameters<World["requestApproval"]>[0];
  const answerTo = (w: World, approval_id: unknown, item: object, principal = human(OWNER)) => w.call(principal, "approvals.answer", { approval_id, version: 1, material_digest: DIGEST, ...item });

  async function asked(ask = ASK) {
    const w = world();
    const at = new Date(w.now.ms).toISOString();
    w.table.seed("local", writeRow(sessionContainerCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, session_id: SES, project_id: PRJ, team_id: TEAM, repository: "acme/Web", branch: null, state: "running", step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, created_at: at, updated_at: at }));
    expect(await w.waits([place([DIGEST])])).toEqual({ approvals_wanted: [{ container_id: SES, digest: DIGEST }] });
    expect(await w.requestApproval(requestOf({ material: materialOf(ask) }))).toBe("recorded");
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
    expect(evidence[1]).toMatchObject({ clipped: true, url: null });
    expect(evidence[1]?.excerpt.split("\n")).toHaveLength(48);
    expect(evidence[2]).toMatchObject({ clipped: true });
    expect(evidence[2]?.excerpt).toHaveLength(4_000);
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

  it("画面の回答を、質問が回答を待たなくなるまで同じ指示で返し、1 回だけ届いたとする。答えた人と時刻を残す", async () => {
    const { w, id } = await asked();
    expect(await answerTo(w, id, { answer: "reply", option: "足さない", reason: "来週に見直す" })).toMatchObject({ ok: true });
    expect(await w.waits([place([DIGEST])])).toEqual({ has_lane_instructions: true });
    const told = await w.instructions();
    expect(told).toEqual([{ kind: "ask_answer", answer_id: expect.any(String) as string, container_id: SES, repository: "acme/web", issue: null, digest: DIGEST, question_id: QUESTION, option: "足さない", note: "来週に見直す", by: "acme-dev" }]);
    // マシンが落ちて起き直しても、同じ指示を受け取り直せる
    expect(await w.instructions()).toEqual(told);
    await w.waits([place([])]);
    expect(await detail(w, id)).toMatchObject({ state: "answered", delivery: "delivered", answer: { word: "reply", option: "足さない", reason: "来週に見直す", answered_by_name: "acme-dev", answered_at: new Date(w.now.ms).toISOString() } });
    expect(await w.instructions()).toEqual([]);
    expect(await w.waits([place([])])).toEqual({});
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
    const [told] = await w.instructions();
    if (told?.kind !== "ask_answer") throw new Error("回答の指示が無い");
    const failure = { state: "session_answer_failed", answer_id: told.answer_id, container_id: SES, repository: "acme/web", issue: null, digest: DIGEST, reason: "approval_changed", text: "取り下げ済み" } as const;
    expect(await w.report([failure])).toEqual(["recorded"]);
    expect(await detail(w, id)).toMatchObject({ state: "waiting", delivery: "failed", delivery_reason: "approval_changed" });
  });

  // セッションの承認の依頼（本番へのマージ）
  async function made() {
    const { w } = await asked();
    const other = "c".repeat(64);
    await w.waits([place([DIGEST, other])]);
    expect(await w.requestApproval(requestOf({ issue: 12, pr: 80, step: "approve_merge", what: "本番へのマージ", digest: other, material: MATERIAL }))).toBe("recorded");
    const row = (await listed(w)).find((r) => r["gate"] === "merge");
    return { w, id: row?.["approval_id"], digest: other };
  }
});

describe("止まった課題の一覧", () => {
  it("見えるプロジェクトの止まった課題を返し、理由の文は持ち主本人にだけ出す", async () => {
    const w = world();
    const sprintId = await w.started();
    const laneId = await w.launch(sprintId);
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "stopped", step: "review", reason: "検査が落ちた" }])]);
    const rows = async (principal = human(OWNER), item: object = {}) => (await w.read(principal, "stopped_issues.list", item)).items;
    expect(await rows()).toEqual([{ issue: "acme/Web#12", project_id: PRJ, sprint_id: sprintId, lane_id: laneId, step: "review", stop_reason: "run_stopped", stop_text: "検査が落ちた", updated_at: new Date(w.now.ms).toISOString() }]);
    expect(await rows(human(MEMBER))).toEqual([expect.objectContaining({ stop_text: null })]);
    expect(await rows(delegation(OWNER))).toEqual([expect.objectContaining({ stop_text: null })]);
    expect(await rows(human(OUTSIDER))).toEqual([]);
    expect(await w.read(human(OUTSIDER), "stopped_issues.list", { project_ids: [PRJ] })).toMatchObject(refusal(404, "not_found"));
  });
});

describe("エンドポイント machine の承認資料の経路", () => {
  it("無いレーンの資料は closed、形の違う本文は 400", async () => {
    const e = await newEnv();
    const first = await register(e);
    const body = { lane_id: `lane_${uuid(1)}`, generation: 1, issue: 12, step: "approve_design", what: "設計の方針", digest: DIGEST, material: MATERIAL };
    const sent = await send(e, { path: "/v1/machine/approvals/create", body, token: first.token, nonce: first.nonce });
    expect([sent.statusCode, bodyOf(sent)]).toEqual([200, { result: "closed", request_interval_seconds: expect.any(Number) as number }]);
    const broken = await send(e, { path: "/v1/machine/approvals/create", body: { ...body, digest: "x" }, token: first.token, nonce: serverNonceOf(sent) });
    expect(broken.statusCode).toBe(400);
  });
});
