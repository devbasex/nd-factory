import type { ApprovalRequest } from "@nd-factory/contracts/machine-endpoint";
import type { ApprovalMaterial } from "@nd-factory/contracts/rows/decisions";
import type { SessionContainerRow } from "@nd-factory/contracts/rows/local";
import type { NoticeRow } from "@nd-factory/contracts/rows/notices";
import { dispatch } from "@nd-factory/core/dispatch";
import { describe, expect, it } from "vitest";
import { noticeMessage } from "../../src/modules/notices/deliver.ts";
import { delegation, human, MCH, MEMBER, MEMBER_MCH, mission, OWNER, PRJ, refusal, SES, TEAM, uuid, world } from "./world.ts";

// プロジェクトに登録していないリポジトリで出した質問と検証依頼（#3487）。セッションのプロジェクトの依頼として受け、マシンの持ち主本人のほかには無いものとして扱う。
// ほかの承認は held-approvals.test.ts で確かめる

const DIGEST = "a".repeat(64);
const QUESTION = "0123456789abcdef0123456789abcdef";
const UNREGISTERED = "acme/new-app";
const TITLE = "新しいリポジトリの置き場をどこにするか";

const BASE: ApprovalMaterial = { summary: null, design_review: null, diff: null, merge: null, unknown_fields: [], truncated: [] };
const ASK: ApprovalMaterial = {
  ...BASE,
  ask: {
    question_id: QUESTION,
    source: "ndf-ask:place",
    question: TITLE,
    blocked: "作り始められない",
    findings: ["環境は 1 つ（src/env.ts:10-12）"],
    evidence: [{ kind: "file", ref: "src/env.ts:10-12", command: null, note: null, url: null, excerpt: "const ENVIRONMENTS = 1;", clipped: false, redacted: false }],
    options: [
      { label: "足す", changes: "費用が増える", compare: [{ name: "費用", value: "増える" }], sample: null },
      { label: "足さない", changes: "待つ", compare: [{ name: "費用", value: "変わらない" }], sample: null },
    ],
    recommendation: { option: "足さない", reason: "待ちは 1 日" },
    changes_if: null,
    reversible: "後から足せる",
    asked_at: "2026-12-10T03:00:00.000Z",
  },
};

const requestOf = (over: Partial<ApprovalRequest> = {}): ApprovalRequest => ({ container_id: SES, repository: UNREGISTERED, issue: 7, pr: null, step: "ask", what: TITLE, digest: DIGEST, material: ASK, ...over });
const place = (digests: string[]) => ({ container_id: SES, repository: UNREGISTERED, digests });
const REPLY = { answer: "reply", option: "足さない" };

const DEVELOPMENT: Partial<SessionContainerRow> = {};
const MISSION: Partial<SessionContainerRow> = { branch: `mission/${SES}`, consultation: { theme_id: `thm_${uuid(0x71)}`, web: true, mission: true } } as Partial<SessionContainerRow>;

function setup(session: Partial<SessionContainerRow> = DEVELOPMENT) {
  const w = world({ notices: { send: async () => "sent", secrets: { put: async () => {}, remove: async () => {} } } });
  w.session(session);
  const approvals = async (principal = human(OWNER), item: object = {}) => (await w.read(principal, "approvals.list", item)).items;
  const waitingCount = async (principal = human(OWNER)) => (await w.read(principal, "waiting_counts.get", {})).item["waiting"];
  const answer = async (approval_id: unknown, principal = human(OWNER)) => {
    const version = w.table.rows("decisions").find((r) => r["sk"] === `APPROVAL#${String(approval_id)}`)?.["version"];
    return w.call(principal, "approvals.answer", { approval_id, version, material_digest: DIGEST, ...REPLY });
  };
  const notices = () => w.table.rows("notices").filter((r) => String(r["sk"]).startsWith("NOTICE#")) as unknown as NoticeRow[];
  return { ...w, approvals, waitingCount, answer, notices };
}

async function asked(over: Partial<ApprovalRequest> = {}) {
  const s = setup();
  expect(await s.requestApproval(requestOf(over))).toBe("recorded");
  const [row] = await s.approvals();
  return { ...s, id: row?.["approval_id"] };
}

describe("登録していないリポジトリの質問を受ける", () => {
  it.each([
    ["開発", DEVELOPMENT],
    ["ミッション", MISSION],
  ])("%sのセッションで出した質問が、セッションのプロジェクトの依頼として持ち主に出て、答えが会話に届く", async (_name, session) => {
    const s = setup(session);
    expect(await s.waits([place([DIGEST])])).toEqual({ approvals_wanted: [{ container_id: SES, digest: DIGEST }] });
    expect(await s.requestApproval(requestOf())).toBe("recorded");
    const [row] = await s.approvals(human(OWNER), { state: "waiting" });
    expect(row).toMatchObject({ gate: "ask", title: TITLE, project_id: PRJ, issues: [`${UNREGISTERED}#7`], answerable: true, place: { machine_id: MCH, container_id: SES, repository: UNREGISTERED } });
    expect(await s.waitingCount()).toBe(1);
    expect((await s.read(human(OWNER), "approvals.get", { approval_id: row?.["approval_id"] })).item).toMatchObject({ can_answer: true, material: ASK });

    expect(await s.answer(row?.["approval_id"])).toMatchObject({ ok: true });
    expect(await s.waits([place([DIGEST])])).toEqual({ has_approval_answers: true });
    expect(await s.answers()).toEqual([expect.objectContaining({ kind: "ask", container_id: SES, repository: UNREGISTERED, question_id: QUESTION, option: "足さない" })]);
  });

  it("検証依頼も受ける", async () => {
    const verify: NonNullable<ApprovalMaterial["verify"]> = {
      question_id: QUESTION,
      title: TITLE,
      target: { ref: "#7", title: TITLE, version: "0.1.0" },
      purpose: "済むと #7 を閉じられる",
      why_you: "本人のアカウントが要る",
      cost: "約 5 分",
      preparation: "無し",
      steps: [{ open: "設定", do: "保存する", expect: "1 行増える" }],
      rollback: "行を削除する",
      asked_at: "2026-12-10T03:00:00.000Z",
    };
    const s = setup();
    expect(await s.requestApproval(requestOf({ step: "ask_verification", material: { ...BASE, verify } }))).toBe("recorded");
    expect(await s.approvals()).toEqual([expect.objectContaining({ gate: "verify" })]);
    expect(await s.approvals(human(MEMBER))).toEqual([]);
  });
});

describe("持ち主本人のほかには無いものとして扱う", () => {
  it.each([
    ["ほかのメンバー", human(MEMBER)],
    ["ほかのメンバーの委任", delegation(MEMBER)],
    ["持ち主の委任", delegation(OWNER)],
    ["持ち主のミッションの AI", mission(OWNER)],
  ])("%sには、待っている間も答えた後も、一覧・詳細・件数・通知に出ない", async (_name, reader) => {
    const s = await asked();
    const missing = `apr_${uuid(0xdead)}`;
    const expectHidden = async () => {
      for (const item of [{}, { state: "waiting" }, { state: "answered" }, { project_ids: [PRJ] }]) expect(await s.approvals(reader, item)).toEqual([]);
      // 無い依頼を指したときと同じ応答にし、あることを伝えない
      expect(await s.read(reader, "approvals.get", { approval_id: s.id })).toEqual(refusal(404, "not_found"));
      expect(await s.read(reader, "approvals.get", { approval_id: missing })).toEqual(refusal(404, "not_found"));
      expect((await s.read(reader, "waiting_counts.get", {})).item).toEqual({ waiting: 0, stopped: 0 });
      expect((await s.read(reader, "notices.list", {})).items).toEqual([]);
    };
    await expectHidden();
    expect(await s.answer(s.id)).toMatchObject({ ok: true });
    await expectHidden();
    expect(await s.approvals(human(OWNER), { state: "answered" })).toHaveLength(1);
  });

  it("ほかのメンバーは回答できず、無い依頼への回答と同じに断られる", async () => {
    const s = await asked();
    expect(await s.answer(s.id, human(MEMBER))).toEqual(refusal(404, "not_found"));
    expect(await s.answers()).toEqual([]);
  });

  it("ほかの人に見えない依頼が挟まっても、一覧の 1 ページの件数は減らない", async () => {
    const s = setup();
    for (const [n, repository] of ["acme/web", "acme/api", UNREGISTERED].entries()) {
      s.now.ms += 1000;
      await s.requestApproval(requestOf({ repository, digest: String(n).repeat(64) }));
    }
    const page = await s.read(human(MEMBER), "approvals.list", { limit: 2 });
    expect(page.items.map((r) => r["issues"])).toEqual([["acme/api#7"], ["acme/web#7"]]);
    expect(page.next_cursor).toBeNull();
  });

  it("別の持ち主が同じ中身の質問を後から出しても、前の質問を取り消さない", async () => {
    const s = await asked();
    s.session({ machine_id: MEMBER_MCH });
    s.now.ms += 1000;
    expect(await s.requestApproval(requestOf(), MEMBER_MCH, MEMBER)).toBe("recorded");
    expect(await s.approvals(human(OWNER), { state: "waiting" })).toEqual([expect.objectContaining({ approval_id: s.id, answerable: true })]);
    expect(await s.approvals(human(MEMBER), { state: "waiting" })).toHaveLength(1);
  });
});

describe("持ち主だけが読める依頼の通知", () => {
  it("持ち主だけに作り、題と番号を通知先へ送る文に載せない", async () => {
    const s = await asked();
    expect(s.notices()).toEqual([expect.objectContaining({ user_id: OWNER, kind: "question", target_id: s.id })]);
    expect((await s.read(human(OWNER), "notices.list", {})).items).toHaveLength(1);
    for (const detailed of [false, true]) {
      const message = await noticeMessage({ db: s.db, webOrigin: "https://app.example.com" }, s.notices()[0]!, detailed);
      expect(message).toMatchObject({ kind: "question", tag: s.id, issues: [], details: { project: undefined, title: undefined, subject: undefined } });
    }
  });

  it("持ち主が席を失っていたら、チームの持ち主へ回さない", async () => {
    const s = setup();
    s.session({ machine_id: MEMBER_MCH });
    await s.unseat(TEAM, MEMBER);
    expect(await s.requestApproval(requestOf(), MEMBER_MCH, MEMBER)).toBe("recorded");
    expect(s.notices()).toEqual([]);
    expect(await s.approvals(human(OWNER))).toEqual([]);
  });
});

it("登録したリポジトリの質問は、今のとおりほかのメンバーも読める", async () => {
  const s = await asked({ repository: "acme/api" });
  expect(await s.approvals(human(MEMBER))).toEqual([expect.objectContaining({ approval_id: s.id, title: TITLE, place: null })]);
  expect((await s.read(human(MEMBER), "approvals.get", { approval_id: s.id })).item).toMatchObject({ can_answer: false, cannot_answer_reason: "not_owner" });
});

// 監査の行（#3796）。依頼を出した PC の持ち主を、チームの持ち主でないメンバーにして確かめる
describe("持ち主だけが読める依頼の、操作の記録", () => {
  const [ASKER, TEAM_OWNER] = [human(OWNER), human(MEMBER)];
  const REGISTERED = "acme/web";
  const OTHER_DIGEST = "b".repeat(64);

  async function recorded(...requests: Partial<ApprovalRequest>[]) {
    const s = setup();
    s.seat(TEAM, OWNER, "member");
    s.seat(TEAM, MEMBER, "owner");
    const ids: string[] = [];
    for (const over of requests) {
      expect(await s.requestApproval(requestOf(over))).toBe("recorded");
      ids.push(String((await s.approvals(ASKER, { state: "waiting" })).find((r) => !ids.includes(String(r["approval_id"])))?.["approval_id"]));
    }
    const records = async (reader = ASKER, item: object = {}) => (await s.read(reader, "audit_records.list", { team_id: TEAM, ...item })).items;
    const rowsIn = (pk: string) => s.table.rows("audit").filter((r) => r["pk"] === pk);
    return { ...s, ids, records, shared: () => rowsIn(`PROJECT#${PRJ}`), own: () => rowsIn(`USER#${OWNER}`) };
  }

  it.each([
    ["回答", {}, { outcome: "ok", status: 200, reasons: [] }],
    ["断り", { version: 99 }, { outcome: "partial", status: 200, reasons: ["version_mismatch"] }],
  ])("%sは、チームの持ち主の記録に出ず、本人の記録に出る", async (_name, over, result) => {
    const s = await recorded({});
    const version = s.table.rows("decisions").find((r) => r["sk"] === `APPROVAL#${s.ids[0]}`)?.["version"];
    await s.call(ASKER, "approvals.answer", { approval_id: s.ids[0], version, material_digest: DIGEST, ...REPLY, ...over });
    expect(s.shared()).toEqual([]);
    expect(await s.records(TEAM_OWNER)).toEqual([]);
    const own = [expect.objectContaining({ operation: "approvals.answer", actor: expect.objectContaining({ user_id: OWNER }) as unknown, result })];
    expect(await s.records()).toEqual(own);
    expect(await s.records(ASKER, { project_id: PRJ })).toEqual(own);
  });

  it.each([
    ["委任", delegation(OWNER)],
    ["ミッションの AI", mission(OWNER)],
  ])("本人の%sの読む記録には出ない", async (_name, reader) => {
    const s = await recorded({});
    expect(await s.answer(s.ids[0])).toMatchObject({ ok: true });
    expect((await s.records(reader)).filter((r) => r["operation"] === "approvals.answer")).toEqual([]);
  });

  it("本人の区切りにある、ほかの操作の行は返さない", async () => {
    const s = await recorded({});
    await s.call(ASKER, "teams.create", { name: "acme-2", currency: "JPY" });
    expect(s.own()).not.toEqual([]);
    expect(await s.records()).toEqual([]);
  });

  it.each([
    ["登録していないリポジトリの質問では、本人だけ", UNREGISTERED, false, true],
    ["登録済みのリポジトリの質問では、今のとおりチームの持ち主", REGISTERED, true, false],
  ])("前の答えを送り直した記録を読めるのは、%s", async (_name, repository, toTeamOwner, toAsker) => {
    const s = await recorded({ repository });
    expect(await s.answer(s.ids[0])).toMatchObject({ ok: true });
    expect(await s.answers()).toHaveLength(1);
    await s.waits([{ ...place([]), repository }]);
    s.now.ms += 60_000;
    expect(await s.requestApproval(requestOf({ repository }))).toBe("recorded");
    const isResentShown = async (reader: typeof ASKER) => (await s.records(reader)).some((r) => r["operation"] === "machine.approvals.create");
    expect([await isResentShown(TEAM_OWNER), await isResentShown(ASKER)]).toEqual([toTeamOwner, toAsker]);
  });

  it("登録済みのリポジトリの依頼への回答は、今のとおりプロジェクトの区切りに置く", async () => {
    const s = await recorded({ repository: REGISTERED });
    expect(await s.answer(s.ids[0])).toMatchObject({ ok: true });
    expect(s.own()).toEqual([]);
    // 要素の行と要約の行
    expect(s.shared()).toHaveLength(2);
    expect(await s.records(TEAM_OWNER)).toEqual([expect.objectContaining({ operation: "approvals.answer" })]);
  });

  it("両方の依頼が混ざった要求では、チームの持ち主の記録に、本人だけの依頼の ID も断った理由も入らない", async () => {
    const s = await recorded({}, { repository: REGISTERED, digest: OTHER_DIGEST });
    const [hidden, open] = s.ids;
    const version = s.table.rows("decisions").find((r) => r["sk"] === `APPROVAL#${open}`)?.["version"];
    const items = [
      { approval_id: hidden, version: 99, material_digest: DIGEST, ...REPLY, idempotency_key: uuid(0x9001) },
      { approval_id: open, version, material_digest: OTHER_DIGEST, ...REPLY, idempotency_key: uuid(0x9002) },
    ];
    const answered = await dispatch({ endpoint: "user", channel: "screen", operation: "approvals.answer", token: null, principal: ASKER, items, requestId: "req-1", remainingMs: () => 10_000 }, s.deps);
    expect(answered).toMatchObject({ kind: "items", items: [{ ok: false, reason: "version_mismatch" }, { ok: true }] });
    expect(JSON.stringify(s.shared())).not.toMatch(new RegExp(`${hidden}|version_mismatch`));
    expect(await s.records(TEAM_OWNER)).toEqual([expect.objectContaining({ operation: "approvals.answer", result: { outcome: "ok", status: 200, reasons: [] } })]);
    // 本人には、1 つの要求として、断った分も合わせて見える
    expect(await s.records()).toEqual([expect.objectContaining({ result: { outcome: "partial", status: 200, reasons: ["version_mismatch"] } })]);
    expect(s.own()).toEqual([expect.objectContaining({ item_index: 0, owner_id: OWNER })]);
  });

  it("記録の行を書けなければ、503 で断って回答を確定しない", async () => {
    const s = await recorded({});
    const { transactWrite } = s.db;
    Object.assign(s.db, {
      transactWrite: async (items: Parameters<typeof transactWrite>[0]) => {
        if (items.some((i) => i.table === "audit")) throw Object.assign(new Error("Service unavailable"), { name: "InternalServerError" });
        await transactWrite(items);
      },
    });
    expect(await s.answer(s.ids[0])).toMatchObject({ kind: "problem", status: 503, reason: "audit_unavailable" });
    expect(await s.approvals(ASKER, { state: "waiting" })).toHaveLength(1);
  });
});
