// @vitest-environment jsdom
import approvalsGetDoc from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import approvalsListDoc from "@nd-factory/contracts/generated/dummy/approvals.list.json";
import { act, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FrameState, ListRow, RouteClient, ScreenIo } from "../src/app/operations.ts";
import { approvalKey, type BellItem, bellItems, countedItems } from "../src/screens/frame/bell-items.ts";
import { WaitingLink } from "../src/screens/frame/waiting-link.tsx";
import { NO_FEED, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import type { Approval } from "../src/screens/shared/approval-material.tsx";
import { useDecision } from "../src/screens/shared/decision.tsx";
import { ApprovalWaiting } from "../src/screens/waiting-detail.tsx";
import { createDetailMarks, DetailMarksContext } from "../src/screens/shared/detail-marks.ts";
import { type ProjectsSource, WaitingSide } from "../src/screens/waiting-list.tsx";
import { buttonNamed, click, NOW, render, unmountAll } from "./support/render.tsx";
import { clientOf, io, settle } from "./support/screen-io.ts";

// 確かめられない依頼の欄と、同じ承認を待つ依頼を 1 枚にまとめて両方へ答えること（#3610）

type ApprovalRow = ListRow<"approvals.list">;

const LISTED = Object.values((approvalsListDoc as unknown as { byProject: Record<string, { items: ApprovalRow[] }[]> }).byProject)
  .flatMap(([page]) => page!.items)
  .find(({ gate, place, answerable }) => gate === "ask" && place !== null && answerable)!;
const DETAIL = (approvalsGetDoc as unknown as { normal: { item: Approval }[] }).normal.map(({ item }) => item).find(({ gate }) => gate === "design")!;
const PLACE = LISTED.place!;
const PROJECT = { project_id: LISTED.project_id, team_id: "team_a", name: "acme" };
const DIGEST = DETAIL.material_digest;

const FIRST: ApprovalRow = { ...LISTED, approval_id: "apr_01935b4e-7c2a-7d10-8f3e-00000000f001" as never, gate: "design", title: "設計の承認", version: 3, pr: 12, material_digest: DIGEST, waiting_since: "2026-01-02T01:00:00.000Z" };
const SECOND: ApprovalRow = { ...FIRST, approval_id: "apr_01935b4e-7c2a-7d10-8f3e-00000000f002" as never, version: 5, waiting_since: "2026-01-02T02:00:00.000Z", place: { ...PLACE, container_id: "dev-9-b1c2d3" } };
const UNCONFIRMED: ApprovalRow = { ...FIRST, answerable: false, unconfirmed: [{ reason: "origin_unreadable", count: 2 }] };

// 書きかけの文の印。枠の代わりに持つ
let marks = createDetailMarks();

beforeEach(() => {
  marks = createDetailMarks();
  // jsdom には無いロック。いつも取れるものにする
  const locks = { request: (_name: string, ...rest: unknown[]) => (rest.at(-1) as (lock: object) => Promise<unknown>)({}), query: async () => ({ held: [] }) };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
});
afterEach(unmountAll);

const bellOf = (rows: readonly ApprovalRow[]): readonly BellItem[] =>
  bellItems({
    rows: [], containers: [], failures: [], confirmations: [], now: NOW, approvals: rows, teams: [{ team_id: "team_a" }], projects: [PROJECT],
    machines: [{ machine_id: PLACE.machine_id, name: "acme-pc", dev_container_input: true }] as never,
  })!;

const draw = (node: ReactNode, rows: readonly ApprovalRow[], path?: string) =>
  render(<SessionFeedContext value={{ ...NO_FEED, kind: "ready", bell: bellOf(rows) }}><DetailMarksContext value={marks}>{node}</DetailMarksContext></SessionFeedContext>, undefined, path).host;

async function drawList(rows: readonly ApprovalRow[], path?: string) {
  const { client } = clientOf({ "approvals.list": () => ({ ok: true, items: rows, next_cursor: null }), "notices.list": () => ({ ok: true, items: [], next_cursor: null }) });
  const projects = (async () => ({ kind: "ok", items: [PROJECT] })) as unknown as ProjectsSource;
  const host = draw(<WaitingSide client={client as unknown as RouteClient<"R16">} io={{ ...io, device: null }} projects={projects} />, rows, path);
  await settle();
  const idsIn = (section: string) => [...host.querySelectorAll(`[data-section="${section}"] [data-row]`)].map((row) => row.getAttribute("data-row"));
  return { host, idsIn };
}

/** 詳細を開く。rows は枠が読んだ一覧で、answers は approvals.answer の答え（無ければ確定） */
async function drawDetail(row: ApprovalRow, rows: readonly ApprovalRow[], over: Partial<Approval> = {}, answers: (item: Record<string, unknown>) => unknown = (item) => ({ ok: true, item: { approval_id: item["approval_id"], state: "answered", version: 9 } })) {
  const { triaged_by: _triaged, ...shared } = row;
  const approval = { ...DETAIL, ...shared, can_answer: true, cannot_answer_reason: null, relay: null, ...over };
  const { client, calls } = clientOf({ "approvals.get": () => ({ ok: true, item: approval }), "approvals.answer": answers });
  const frame = { projectNames: new Map(), projectTeams: null } as unknown as FrameState;
  const host = draw(<ApprovalWaiting client={client as unknown as RouteClient<"R16">} io={{ ...io, device: null }} frame={frame} approvalId={row.approval_id} projectId={row.project_id} onSettled={() => {}} />, rows);
  await settle();
  const sent = () => calls.filter(({ name }) => name === "approvals.answer").map(({ item }) => item);
  return { host, sent };
}

async function approve(host: HTMLElement) {
  click(buttonNamed(host, "承認"));
  await settle();
}

const countOf = (rows: readonly ApprovalRow[]) => draw(<WaitingLink items={bellOf(rows)} side={null} />, rows).querySelector("[data-count]")?.textContent ?? null;

describe("確かめられない依頼", () => {
  it("承認待ちと分けた欄に、理由と件数と一緒に出す", async () => {
    const { host, idsIn } = await drawList([UNCONFIRMED, SECOND]);
    expect([idsIn("waiting"), idsIn("unconfirmed")]).toEqual([[SECOND.approval_id], [UNCONFIRMED.approval_id]]);
    const reason = host.querySelector('[data-section="unconfirmed"] [data-reason="origin_unreadable"]');
    expect(reason?.textContent).toContain("2 件");
  });

  it("理由が届いていない依頼も、同じ欄に出す", async () => {
    const { host, idsIn } = await drawList([{ ...UNCONFIRMED, unconfirmed: [] }]);
    expect(idsIn("unconfirmed")).toEqual([UNCONFIRMED.approval_id]);
    expect(host.querySelector('[data-row] [data-part="unconfirmed"]')?.textContent).toBe("確認できない理由は届いていません");
  });

  it("確かめられない依頼が無ければ、欄を出さない", async () => {
    expect((await drawList([FIRST])).host.querySelector('[data-section="unconfirmed"]')).toBeNull();
  });

  it.each([null, { result: "held", reason: "repository_unregistered", next: "register" } as const])("承認待ちの数に入れない（hold が %o）", (hold) => {
    expect(countOf([{ ...UNCONFIRMED, hold }])).toBeNull();
  });

  it("開くと中身と理由を読めるが、回答の欄は出さない", async () => {
    const { host } = await drawDetail(UNCONFIRMED, [], { can_answer: false, cannot_answer_reason: "unconfirmed" });
    expect(host.textContent).toContain("サインインは外部の IdP に任せます");
    expect(host.querySelector('[data-cannot-answer="unconfirmed"] [data-reason="origin_unreadable"]')).not.toBeNull();
    expect([host.querySelector("[data-answers]"), buttonNamed(host, "承認")]).toEqual([null, undefined]);
  });
});

describe("同じ承認を待つ依頼", () => {
  it("1 枚にまとめ、1 件と数える", async () => {
    const { host, idsIn } = await drawList([SECOND, FIRST]);
    expect(idsIn("waiting")).toEqual([FIRST.approval_id]);
    expect(host.querySelector('[data-row] [data-part="twins"]')?.textContent).toContain("2 件");
    expect(countOf([SECOND, FIRST])).toBe("1");
  });

  it("まとめた依頼の URL から開いても、まとめた行を選ぶ", async () => {
    const { host } = await drawList([FIRST, SECOND], `/approvals?item=approval:${SECOND.approval_id}`);
    expect(host.querySelector('[aria-current="true"]')?.closest("[data-row]")?.getAttribute("data-row")).toBe(FIRST.approval_id);
  });

  it("1 回の回答を、それぞれの版で両方へ届ける", async () => {
    const { host, sent } = await drawDetail(FIRST, [FIRST, SECOND]);
    expect(host.querySelector('[data-part="twins"]')).not.toBeNull();
    await approve(host);
    expect(sent()).toMatchObject([
      { approval_id: FIRST.approval_id, answer: "approved", version: 3, material_digest: DIGEST },
      { approval_id: SECOND.approval_id, answer: "approved", version: 5, material_digest: DIGEST },
    ]);
    expect(new Set(sent().map((item) => item["idempotency_key"])).size).toBe(2);
  });

  it("もう一方へ届かなければ、残った依頼から回答するよう知らせる", async () => {
    const { host } = await drawDetail(FIRST, [FIRST, SECOND], {}, (item) => (item["approval_id"] === FIRST.approval_id ? { ok: true, item: { approval_id: FIRST.approval_id, state: "answered", version: 4 } } : { ok: false, status: 409, reason: "version_mismatch" }));
    await approve(host);
    expect(host.textContent).toContain("一覧に残っていたら、開いてもう一度回答してください");
  });

  it("もう一方の返事を待つ間も、開いた依頼はこの端末から答えたと覚える", async () => {
    const { host, sent } = await drawDetail(FIRST, [FIRST, SECOND], {}, (item) => (item["approval_id"] === FIRST.approval_id ? { ok: true, item: { approval_id: FIRST.approval_id, state: "answered", version: 4 } } : new Promise(() => {})));
    await approve(host);
    expect(sent()).toHaveLength(2);
    expect(marks.of(approvalKey(FIRST.approval_id)).answers.get(FIRST.approval_id)?.answeredHere).toBe(true);
  });

  it("開いた依頼が回答を受けなければ、もう一方へも届けない", async () => {
    const { host, sent } = await drawDetail(FIRST, [FIRST, SECOND], {}, () => ({ ok: false, status: 409, reason: "version_mismatch" }));
    await approve(host);
    expect(sent().map((item) => item["approval_id"])).toEqual([FIRST.approval_id]);
  });
});

// 2 件目の違い。base は 1 件目と 2 件目に共通で当てる値
const APART: [string, Partial<ApprovalRow>, Partial<ApprovalRow>][] = [
  ["持ち主が違う（ほかの人の PC の依頼は、置き場が届かない）", {}, { place: null }],
  ["PR が違う", {}, { pr: 13 }],
  ["PR の番号は同じでも、リポジトリが違う", {}, { place: { ...PLACE, repository: "acme/other" } }],
  ["資料の要約値が違う", {}, { material_digest: "f".repeat(64) }],
  ["承認の区分が違う", {}, { gate: "requirement" }],
  ["PR が無い", { pr: null }, {}],
  ["リリースの承認（本番へのマージ）", { gate: "merge" }, {}],
  ["リリースの承認（リリースの確認）", { gate: "release" }, {}],
  ["リリースの承認（リリースの PR のマージ）", { gate: "release_pull" }, {}],
];

describe.each(APART)("まとめない依頼: %s", (_name, base, over) => {
  const first = { ...FIRST, ...base };
  const second = { ...SECOND, ...base, ...over };

  it("別の行に出す", async () => {
    const { host } = await drawList([first, second]);
    expect([...host.querySelectorAll("[data-row]")].map((row) => row.getAttribute("data-row"))).toEqual([first.approval_id, second.approval_id]);
  });

  it("1 回の回答は、開いた依頼だけへ届ける", async () => {
    const { host, sent } = await drawDetail(first, [first, second]);
    await approve(host);
    expect(sent().map((item) => item["approval_id"])).toEqual([first.approval_id]);
  });
});

it("リリースの承認は、すべて同じでも 1 件ずつ数える", () => {
  expect(countedItems(bellOf([{ ...FIRST, gate: "merge" }, { ...SECOND, gate: "merge" }]))).toHaveLength(2);
});

it("つながらない間の回答は両方を確定待ちに置き、取り下げると両方を取り下げる", async () => {
  const pressed: string[] = [];
  const withdraw = vi.fn(async (_tag: string) => "removed" as const);
  const device = {
    ...io.device,
    press: async ({ targetId }: { targetId: string }) => (pressed.push(targetId), `tag-${targetId}`),
    pendingOf: async (id: string) => (pressed.includes(id) ? { answerTag: `tag-${id}`, deadline: "2026-01-02T06:00:00.000Z" } : null),
    // 端末の列が変わった知らせの代わりに、登録した確かめを後で呼ぶ
    watch: (check: () => void) => ((notify = check), () => {}),
    withdraw,
  };
  let notify = () => {};
  const offline = { ...io, online: () => false, device } as unknown as ScreenIo;
  const { client } = clientOf({});
  const twins = [{ ids: { approval_id: SECOND.approval_id }, targetId: SECOND.approval_id, version: 5 }];
  const reload = () => {};
  function Probe() {
    const decision = useDecision({ client: client as unknown as RouteClient<"R6">, io: offline, op: "approvals.answer", ids: { approval_id: FIRST.approval_id }, targetId: FIRST.approval_id, projectId: FIRST.project_id, returnTo: "/", reload, twins, onConfirmed: () => {} });
    return (
      <>
        <button type="button" onClick={() => decision.submit({ answer: "approved" }, { version: 3, material_digest: DIGEST }, [])}>答える</button>
        {decision.pending === null ? null : <button type="button" onClick={decision.withdraw}>取り下げる</button>}
      </>
    );
  }
  const { host } = render(<Probe />);
  click(buttonNamed(host, "答える"));
  await settle();
  expect(pressed).toEqual([FIRST.approval_id, SECOND.approval_id]);
  await act(async () => notify());
  click(buttonNamed(host, "取り下げる"));
  await settle();
  expect(withdraw.mock.calls.map(([tag]) => tag)).toEqual([`tag-${FIRST.approval_id}`, `tag-${SECOND.approval_id}`]);
});
