// @vitest-environment jsdom
import approvalsGetDoc from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FrameState, RouteClient } from "../src/app/operations.ts";
import { ApprovalDetailScreen } from "../src/screens/approval-detail.tsx";
import { ApprovalPanel } from "../src/screens/local/approval-panel.tsx";
import { NO_FEED, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import type { Approval } from "../src/screens/shared/approval-material.tsx";
import { ApprovalWaiting } from "../src/screens/waiting-detail.tsx";
import { buttonNamed, click, render, typeInto, unmountAll, until } from "./support/render.tsx";
import { clientOf, io } from "./support/screen-io.ts";

// 検証依頼に答えられるページと依頼の条件の組で、3 つの答えを選べること（#3970）。受け入れテストの詳細は acceptance-actions.test.tsx が見る。値はどれも作り物

beforeEach(() => {
  const locks = { request: async (name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn({ name }) };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
});
afterEach(unmountAll);

const VERIFY = (approvalsGetDoc as unknown as { normal: { item: Approval }[] }).normal.map((s) => s.item).find((a) => a.gate === "verify" && a.relay === null)!;
const RELAY: NonNullable<Approval["relay"]> = {
  language: "ja",
  title: "ログインの確認",
  decide: "ログインできるか",
  points: ["あなたのアカウントが要る"],
  options: [
    { label: "ログインできた", description: "確認が終わる", word: "as_expected" },
    { label: "今は確かめられない", description: "後で確かめる", word: "cannot" },
  ],
  recommendation: { option: "ログインできた", reason: "手順は 2 つだけ" },
  free_text: true,
  evidence: [],
};
const FRAME = { projectNames: new Map(), projectTeams: new Map(), teams: null, role: () => "unknown" } as unknown as FrameState;

const PAGES = {
  承認の詳細: (approval: Approval, client: unknown) => (
    <SessionFeedContext value={{ ...NO_FEED, kind: "ready" }}>
      <ApprovalDetailScreen client={client as RouteClient<"R6">} io={io} frame={FRAME} role="unknown" self={null} params={{ projectId: approval.project_id ?? "", approvalId: approval.approval_id }} />
    </SessionFeedContext>
  ),
  "承認待ち・問い合わせ": (approval: Approval, client: unknown) => <ApprovalWaiting client={client as RouteClient<"R16">} io={io} frame={FRAME} approvalId={approval.approval_id} onSettled={() => {}} />,
  会話の横のパネル: (_: Approval, client: unknown) => <ApprovalPanel client={client as RouteClient<"R17">} io={io} frame={FRAME} onAsk={() => {}} onSettled={() => {}} />,
};
const LATER = ["期待どおり", "期待と違う", "できない・後で"];
const CASES: [string, Partial<Approval>, { acceptance_test_id?: string; has_condition?: boolean }, string[]][] = [
  ["ふつうの依頼", {}, {}, LATER],
  ["着手の条件の無い受け入れテストの依頼", {}, { acceptance_test_id: "acme-row-1", has_condition: false }, ["済んだ", "期待と違う", "できない"]],
  ["取り次ぎの資料が付いた依頼", { relay: RELAY, relay_by: "organizer" }, {}, LATER],
];

describe.each(Object.entries(PAGES))("%s", (_page, pageOf) => {
  it.each(CASES)("%sは、3 つの答えを選べ、期待と違うを手順の番号と一緒に送れる", async (_name, over, fields, names) => {
    const approval: Approval = { ...VERIFY, state: "waiting", can_answer: true, answer: null, ...over, material: { ...VERIFY.material!, verify: { ...VERIFY.material!.verify!, ...fields } } };
    const { client, calls } = clientOf({ "approvals.get": () => ({ ok: true, item: approval }), "approvals.answer": () => ({ ok: true, item: { approval_id: approval.approval_id } }) });
    const { host } = render(pageOf(approval, client), {}, `/?panel=verification&id=${approval.approval_id}`);
    await until(() => expect(buttonNamed(host, "期待と違う")).toBeDefined());
    const shown = [...host.querySelectorAll(".nd-answer-bar button")].map((b) => b.textContent ?? "");
    expect(shown.filter((name) => name !== "質問する")).toEqual(names);
    expect([...host.querySelectorAll("[data-outline-option]")].map((e) => e.getAttribute("data-outline-option"))).toEqual(names);

    click(buttonNamed(host, "期待と違う"));
    click(host.querySelector('[data-verify-answer] input[type="radio"][value="1"]'));
    typeInto(host.querySelector("[data-verify-answer] textarea"), "一覧に行が増えない");
    click(buttonNamed(host, "期待と違うと回答する"));
    await until(() => expect(calls.filter((c) => c.name === "approvals.answer").map((c) => c.item)).toMatchObject([{ answer: "different", step: 1, reason: "一覧に行が増えない" }]));
  });
});

it("取り次ぎの資料が推す選択肢は、回答のボタンと同じ名前で示す", async () => {
  const approval: Approval = { ...VERIFY, state: "waiting", can_answer: true, answer: null, relay: RELAY, relay_by: "organizer" };
  const { client } = clientOf({ "approvals.get": () => ({ ok: true, item: approval }) });
  const { host } = render(PAGES["承認の詳細"](approval, client));
  await until(() => expect(host.querySelector('[data-outline-option="期待どおり"]')?.textContent).toContain("推奨"));
});
