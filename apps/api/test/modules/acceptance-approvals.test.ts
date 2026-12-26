import { type ApprovalRequest, approvalAnswersResponse } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import type { ApprovalMaterial } from "@nd-factory/contracts/rows/decisions";
import { acceptanceStartCodec, type AcceptanceStartRow, acceptanceTestCodec, acceptanceTestsCodec } from "@nd-factory/contracts/rows/local/acceptance-tests";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { readinessOf } from "../../src/modules/notices/deliver.ts";
import { featureFlagsOf } from "../../src/modules/saas/index.ts";
import { human, INC, MCH, MEMBER, OWNER, PRJ, SES, uuid, world } from "./world.ts";

// 始めた受け入れテストの検証依頼（#2687。docs/nd-factory/human-checks.md の「人の番」「この環境で代える」）

const AT = "2026-12-01T00:00:00.000Z";
const EXPIRE_AT = 1_900_000_000;
const DIGEST = "a".repeat(64);
const TEST_ID = "acme-row-1";
const REQUIRED = { place: "phone", os: null, note: null } as const;
const ACTUAL = { device: "pc", os: "macos", browser: "Chrome" } as const;
const VERIFY: NonNullable<ApprovalMaterial["verify"]> = {
  question_id: "fedcba9876543210fedcba9876543210",
  title: "通知を押すと、その承認待ちが開くこと",
  target: { ref: "#42", title: "通知から承認待ちを開く", version: "0.14.0" },
  purpose: "済むと #42 を閉じられる",
  why_you: "スマートフォンの実機が要る",
  cost: "約 5 分",
  preparation: "無し",
  steps: [{ open: "通知", do: "押す", expect: "承認待ちが開く" }],
  rollback: "無し",
  asked_at: AT,
};
const startRow = (over: Partial<AcceptanceStartRow> = {}) =>
  writeRow(acceptanceStartCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, github: "Acme/Web", test_id: TEST_ID, start_id: uuid(0x72), kind: "test", machine_id: MCH, session_id: SES, input_id: `inp_${uuid(0x71)}`, required: REQUIRED, actual: ACTUAL, substituted: true, same_chrome: false, requested_at: AT, delivered_at: AT, expire_at: EXPIRE_AT, ...over });

type Setup = { readonly start?: ReturnType<typeof startRow> | null; readonly testId?: string | null; readonly isOn?: boolean };

/** 一覧に行が 1 つあり、その行の ID を付けた検証依頼をセッションが待っている */
async function asked({ start = startRow(), testId = TEST_ID, isOn = true }: Setup = {}) {
  const w = world();
  w.session();
  w.machine(MCH, OWNER, { containers: "ready" });
  w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "acceptance_tests", on: isOn, updated_at: AT }));
  const common = { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, session_id: SES as Id<"ses">, github: "acme/web", expire_at: EXPIRE_AT } as const;
  const url = "https://github.com/acme/web/issues/42";
  w.table.seed("local", writeRow(acceptanceTestCodec, { ...common, test_id: TEST_ID, issue: 42, title: "通知", url, check: VERIFY.title, environment: REQUIRED, steps: null, document: null, waiting: null, truncated: [] }));
  w.table.seed("local", writeRow(acceptanceTestsCodec, { ...common, digest: DIGEST, read_at: AT, total: 1, url, test_ids: [TEST_ID] }));
  if (start !== null) w.table.seed("local", start);
  const material: ApprovalMaterial = { summary: null, design_review: null, diff: null, merge: null, verify: { ...VERIFY, ...(testId === null ? {} : { acceptance_test_id: testId }) }, unknown_fields: [], truncated: [] };
  const request: ApprovalRequest = { container_id: SES, repository: "acme/web", issue: 42, pr: null, step: "ask_verification", what: VERIFY.title, digest: DIGEST, material };
  expect(await w.requestApproval(request)).toBe("recorded");
  const waits = () => w.waits([{ container_id: SES, repository: "acme/web", digests: [DIGEST] }]);
  await waits();

  const rows = async () => (await w.read(human(OWNER), "approvals.list", { state: "waiting" })).items;
  const id = String((await rows())[0]?.["approval_id"]);
  const detail = async () => (await w.read(human(OWNER), "approvals.get", { approval_id: id })).item;
  const flags = featureFlagsOf(w.db, w.clock, w.log);
  return {
    w,
    id,
    waits,
    detail,
    test: async () => ((await w.read(human(OWNER), "acceptance_tests.list", { machine_id: MCH, session_id: SES })).items[0]?.["tests"] as Record<string, unknown>[])[0],
    answer: async (item: object) => w.call(human(OWNER), "approvals.answer", { approval_id: id, version: Number((await detail())["version"]), material_digest: DIGEST, ...item }),
    // フロントの承認待ちの一覧とベルは、answerable が偽の行を並べない
    shown: async () => ({
      answerable: [(await rows())[0]?.["answerable"], (await detail())["answerable"]],
      waiting: (await w.read(human(OWNER), "waiting_counts.get", {})).item["waiting"],
      notices: w.table.rows("notices").length,
    }),
    readiness: () => readinessOf({ db: w.db, github: null, clock: w.clock, flags }, { project_id: PRJ, target_id: id }),
    mark: async () => (await w.read(human(OWNER), "session_containers.list", {})).items.find((row) => row["session_id"] === SES)?.["approvals_mark"],
    startRows: () => w.table.rows("local").filter((row) => String(row["sk"]).startsWith("ACCEPTANCE_START#")),
  };
}

const HIDDEN = { answerable: [false, false], waiting: 0, notices: 0 };
const SHOWN = { answerable: [true, true], waiting: 1, notices: 1 };

describe("始めた受け入れテストの検証依頼を、承認待ちから外す", () => {
  it("始めたテストの依頼は、件数・ベル・通知・承認待ちの一覧に出ない", async () => {
    const at = await asked();
    expect(await at.shown()).toEqual(HIDDEN);
  });

  it.each<[string, Setup]>([
    ["始めていないテストの行の ID を付けた依頼", { start: null }],
    ["別のテストを始めた", { start: startRow({ test_id: "acme-row-2" }) }],
    ["ほかの利用者が始めた", { start: startRow({ user_id: MEMBER }) }],
    ["「このテストは要らない」の記録だけがある", { start: startRow({ kind: "drop" }) }],
    ["始めたセッションが削除された", { start: startRow({ session_id: `ses_${uuid(0x98)}` }) }],
    ["行の ID の無い検証依頼", { testId: null }],
    ["トグルが Off で、答える詳細が無い", { isOn: false }],
  ])("%s: 今までどおり出る", async (_name, setup) => {
    expect(await (await asked(setup)).shown()).toEqual(SHOWN);
  });

  it("依頼が出た後に始めても外れ、まだ送っていない通知を待たせ、フロントが読み直す値が変わる", async () => {
    const at = await asked({ start: null });
    const before = await at.mark();
    expect(await at.readiness()).toBe("ready");
    at.w.table.seed("local", startRow());
    expect(await at.shown()).toEqual({ ...HIDDEN, notices: 1 });
    expect(await at.readiness()).toBe("later");
    expect(await at.mark()).not.toBe(before);
  });

  it("始めた記録の期限が切れると、次のハートビートで 1 回だけ知らせる", async () => {
    const at = await asked({ start: startRow({ expire_at: Date.parse("2026-12-10T04:00:00.000Z") / 1000 }) });
    expect(await at.shown()).toEqual(HIDDEN);
    at.w.now.ms = Date.parse("2026-12-10T05:00:00.000Z");
    await at.waits();
    await at.waits();
    expect(await at.shown()).toEqual(SHOWN);
  });
});

describe("始めた受け入れテストに答える", () => {
  it("依頼の ID が acceptance_tests.list で分かり、approvals.answer で答えると、一覧の依頼の ID が消える", async () => {
    const at = await asked();
    expect(await at.test()).toMatchObject({ started: { start_id: uuid(0x72) }, approval_id: at.id });
    expect(await at.detail()).toMatchObject({ can_answer: true });
    expect(await at.answer({ answer: "as_expected" })).toMatchObject({ ok: true });
    expect(await at.test()).toMatchObject({ started: { start_id: uuid(0x72) }, approval_id: null });
  });

  it("始めていないテストの依頼の ID も分かり、行の ID の無い依頼は添えない", async () => {
    const at = await asked({ start: null });
    expect(await at.test()).toMatchObject({ started: null, approval_id: at.id });
    expect(await (await asked({ testId: null })).test()).toMatchObject({ approval_id: null });
  });

  it.each([
    ["期待どおり", { answer: "as_expected" }],
    ["期待と違う", { answer: "different", step: 1, reason: "開かない" }],
    ["できない（後で）", { answer: "cannot", reason: "後で" }],
  ])("%s の答えに、代えたこと（要る環境と実際の環境）を添えて渡す", async (_name, item) => {
    const at = await asked();
    expect(await at.answer(item)).toMatchObject({ ok: true });
    const answers = await at.w.answers();
    expect(answers).toEqual([expect.objectContaining({ kind: "ask", substitution: { required: REQUIRED, actual: ACTUAL } })]);
    expect(approvalAnswersResponse.safeParse({ answers, request_interval_seconds: 60 }).error).toBeUndefined();
  });

  it.each<[string, Setup]>([
    ["代えずに始めたテスト", { start: startRow({ substituted: false }) }],
    ["始めていないテスト", { start: null }],
    ["行の ID の無い検証依頼", { testId: null }],
  ])("%sの答えには、代えたことの項目を付けない", async (_name, setup) => {
    const at = await asked(setup);
    expect(await at.answer({ answer: "as_expected" })).toMatchObject({ ok: true });
    const [answer] = await at.w.answers();
    expect(Object.keys(answer ?? {}).sort()).toEqual(["answer_id", "by", "container_id", "digest", "issue", "kind", "note", "option", "question_id", "repository"]);
  });

  it("「後で」と答えると、始めた記録が消え、まだ始めていない状態へ戻る", async () => {
    const at = await asked();
    expect(await at.answer({ answer: "cannot", reason: "後で" })).toMatchObject({ ok: true });
    expect(at.startRows()).toEqual([]);
    expect(await at.test()).toMatchObject({ started: null, delivery: null, approval_id: null });
  });

  it.each<[string, Setup, object]>([
    ["始めたテストに「期待どおり」", {}, { answer: "as_expected" }],
    ["行の ID の無い検証依頼に「後で」", { testId: null }, { answer: "cannot", reason: "後で" }],
  ])("%sと答えても、始めた記録は残る", async (_name, setup, item) => {
    const at = await asked(setup);
    expect(await at.answer(item)).toMatchObject({ ok: true });
    expect(at.startRows()).toHaveLength(1);
  });
});
