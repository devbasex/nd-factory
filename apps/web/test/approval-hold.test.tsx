// @vitest-environment jsdom
import approvalsGetDoc from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import approvalsListDoc from "@nd-factory/contracts/generated/dummy/approvals.list.json";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { ListRow, RouteClient } from "../src/app/operations.ts";
import { createI18n } from "../src/i18n/context.ts";
import { bellItems } from "../src/screens/frame/bell-items.ts";
import { NO_FEED, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { AnswerPart, type OpenApproval } from "../src/screens/shared/approval-answer.tsx";
import type { Approval } from "../src/screens/shared/approval-material.tsx";
import { type ProjectsSource, WaitingSide } from "../src/screens/waiting-list.tsx";
import { NOW, render, unmountAll } from "./support/render.tsx";
import { clientOf, io, settle } from "./support/screen-io.ts";

// 待たせている依頼（リポジトリの登録が済むまで回答できない承認）の、一覧・ベル・詳細の出し方（#3493）

type ApprovalRow = ListRow<"approvals.list">;
type Locale = "ja" | "en";

const HOLD = { result: "held", reason: "repository_unregistered", next: "register" } as const;
const LISTED = Object.values((approvalsListDoc as unknown as { byProject: Record<string, { items: ApprovalRow[] }[]> }).byProject)
  .flatMap(([page]) => page!.items)
  .find(({ gate, place, answerable }) => gate === "ask" && place !== null && answerable)!;
const HELD: ApprovalRow = { ...LISTED, gate: "merge", answerable: false, hold: HOLD };
const DETAIL = (approvalsGetDoc as unknown as { normal: { item: Approval }[] }).normal[0]!.item;
const PROJECT = { project_id: LISTED.project_id, team_id: "team_a", name: "acme" };
const SETTINGS = `/p/${LISTED.project_id}/settings?item=repositories`;

afterEach(unmountAll);

/** role は、プロジェクトのチームでの自分の役割。null はチームをまだ読めていない */
const draw = (node: ReactNode, role: string | null, locale: Locale) => {
  const teams = role === null ? null : ([{ team_id: "team_a", name: "A", my_role: role }, { team_id: "team_b", name: "B", my_role: "owner" }] as unknown as typeof NO_FEED.teams);
  const feed = { ...NO_FEED, teams, projects: [PROJECT] as unknown as typeof NO_FEED.projects };
  return render(<SessionFeedContext value={feed}>{node}</SessionFeedContext>, createI18n(locale, "UTC", () => NOW)).host;
};

const drawRow = async (row: ApprovalRow, role: string | null = "owner", locale: Locale = "ja") => {
  const { client } = clientOf({ "approvals.list": () => ({ ok: true, items: [row], next_cursor: null }), "notices.list": () => ({ ok: true, items: [], next_cursor: null }) });
  const projects = (async () => ({ kind: "ok", items: [PROJECT] })) as unknown as ProjectsSource;
  const host = draw(<WaitingSide client={client as unknown as RouteClient<"R16">} io={{ ...io, device: null }} projects={projects} />, role, locale);
  await settle();
  return host.querySelector(`[data-row="${row.approval_id}"]`);
};

const drawDetail = (over: Partial<Approval>, role: string | null = "owner", locale: Locale = "ja") => {
  const decision = { submit: () => {}, locked: false, note: null, left: null, recheck: () => {}, startAnew: () => {}, sends: [], pending: null, withdraw: () => {} };
  const open = { read: { kind: "rows", failedAt: null }, approval: { ...DETAIL, project_id: LISTED.project_id, ...over }, decision } as unknown as OpenApproval;
  return draw(<AnswerPart open={open} io={io} />, role, locale);
};
const HELD_DETAIL = { answerable: false, can_answer: false, cannot_answer_reason: null, hold: HOLD } as const;

const TEXTS = {
  ja: { mark: "登録を待っています", reason: "リポジトリがプロジェクトに登録されていない", open: "リポジトリの設定を開く", ask: "チームのオーナーに登録を頼んでください" },
  en: { mark: "Waiting for registration", reason: "the repository is not registered", open: "Open repository settings", ask: "Ask a team owner to register the repository" },
} as const;

describe.each(["ja", "en"] as const)("待たせている依頼の印・理由・次の一手（%s）", (locale) => {
  const text = TEXTS[locale];

  it.each([
    ["一覧", () => drawRow(HELD, "owner", locale)],
    ["詳細", async () => drawDetail(HELD_DETAIL, "owner", locale)],
  ] as const)("%s: チームのオーナーには、リポジトリの設定を開くリンクを出す", async (_where, drawn) => {
    const host = (await drawn())!;
    expect(host.textContent).toContain(text.mark);
    expect(host.textContent).toContain(text.reason);
    const link = host.querySelector('[data-part="hold-next"] a');
    expect([link?.textContent, link?.getAttribute("href")]).toEqual([text.open, SETTINGS]);
  });

  it.each([
    ["一覧・メンバー", () => drawRow(HELD, "member", locale)],
    ["詳細・メンバー", async () => drawDetail(HELD_DETAIL, "member", locale)],
    ["詳細・役割がまだ分からない", async () => drawDetail(HELD_DETAIL, null, locale)],
  ] as const)("%s: オーナーに頼む文を出し、設定へのリンクは出さない", async (_where, drawn) => {
    const next = (await drawn())!.querySelector('[data-part="hold-next"]')!;
    expect([next.textContent, next.querySelector("a")]).toEqual([text.ask, null]);
  });
});

describe("待たせている依頼の回答と並べ方", () => {
  it("詳細に、回答のボタンも、PC の持ち主でないという文も出さない", () => {
    const host = drawDetail(HELD_DETAIL);
    expect([host.querySelector("button"), host.querySelector("[data-answers]"), host.querySelector("[data-cannot-answer]")]).toEqual([null, null, null]);
  });

  it("登録されて hold が消えると、同じ依頼に回答のボタンが出る", () => {
    const host = drawDetail({ answerable: true, can_answer: true, hold: null });
    expect([host.querySelector("[data-hold]"), host.querySelector("[data-answers] button") !== null]).toEqual([null, true]);
  });

  it.each([null, undefined])("hold が %s の答えられない依頼は、今と同じく一覧に出さない", async (hold) => {
    expect(await drawRow({ ...HELD, hold })).toBeNull();
  });

  it("ベルに数え、hold の無い答えられない依頼は数えない", () => {
    const place = HELD.place!;
    const itemsOf = (row: ApprovalRow) =>
      bellItems({
        rows: [], containers: [], failures: [], confirmations: [], authRequests: [], now: NOW, approvals: [row], teams: [{ team_id: "team_a" }], projects: [PROJECT],
        machines: [{ machine_id: place.machine_id, name: "acme-pc", dev_container_input: true }] as never,
      })!.map(({ about }) => about);
    expect(itemsOf(HELD)).toMatchObject([{ type: "approval", approvalId: HELD.approval_id, hold: HOLD }]);
    expect(itemsOf({ ...HELD, hold: null })).toEqual([]);
  });
});
