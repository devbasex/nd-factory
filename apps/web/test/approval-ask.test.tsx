// @vitest-environment jsdom
import approvalsGetDoc from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import { act, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FrameState, RouteClient, ScreenIo } from "../src/app/operations.ts";
import { type TalkRequest, TalkRequestContext } from "../src/screens/frame/talk-request.ts";
import { ApprovalPanel } from "../src/screens/local/approval-panel.tsx";
import { type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { type Approval, Material } from "../src/screens/shared/approval-material.tsx";
import { ApprovalWaiting } from "../src/screens/waiting-detail.tsx";
import { buttonNamed, click, NOW, render, unmountAll, until } from "./support/render.tsx";

// 質問の ID と「質問する」の問い合わせの文（#3489。docs/nd-factory/detail/decisions.md の「質問を会話の中で受ける」）。値はどれも作り物

afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

const PLACE = { machine_id: "mch_1", container_id: "dev-0", repository: "acme/api" } as unknown as NonNullable<Approval["place"]>;
const sampleOf = (gate: Approval["gate"], change: Partial<Approval> = {}): Approval => ({
  ...(approvalsGetDoc as unknown as { normal: { item: Approval }[] }).normal.map((s) => s.item).find((a) => a.gate === gate && a.relay === null)!,
  state: "waiting",
  can_answer: true,
  place: PLACE,
  ...change,
});

const SESSION = { userId: "usr_1", fingerprint: "fp" };
const io = {
  online: () => true,
  readTime: async () => null,
  device: null,
  auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => NOW },
} as unknown as ScreenIo;
const FRAME = { projectNames: new Map(), projectTeams: new Map() } as unknown as FrameState;
const clientOf = (approval: Approval) =>
  ({
    call: async (_name: string, items: readonly unknown[]) => ({ kind: "response", status: 200, result: { ok: true, results: items.map(() => ({ ok: true, item: approval })) }, retryAfter: null, date: null, owner: SESSION }),
  }) as unknown as RouteClient<"R16"> & RouteClient<"R17">;

async function shown(node: ReactNode, at?: string): Promise<HTMLElement> {
  const { host } = render(node, {}, at);
  await until(() => expect(buttonNamed(host, "質問する")).toBeDefined());
  return host;
}

const openPanel = (approval: Approval, onAsk: (draft: string) => void) =>
  shown(<ApprovalPanel client={clientOf(approval)} io={io} frame={FRAME} onAsk={onAsk} onSettled={() => {}} />, `/?panel=question&id=${approval.approval_id}`);

/** 会話の横のパネルで「質問する」を押したときの、入力欄へ入れる文 */
async function panelDraft(approval: Approval): Promise<string | undefined> {
  const onAsk = vi.fn<(draft: string) => void>();
  click(buttonNamed(await openPanel(approval, onAsk), "質問する"));
  return onAsk.mock.lastCall?.[0];
}

/** 「承認待ち・問い合わせ」の詳細で「質問する」を押したときの、入力欄へ入れる文 */
async function detailDraft(approval: Approval): Promise<string | undefined> {
  const send = vi.fn<(next: TalkRequest | null) => void>();
  const feed = {
    rows: [{ row: { machine_id: PLACE.machine_id, container_id: PLACE.container_id, session_id: "organizer-1", role: "organizer", state: "running", last_event_at: "2026-01-02T05:00:00.000Z" } }],
    machines: [{ machine_id: PLACE.machine_id, state: "online", dev_container_input: true, places: [] }],
    containers: [],
    reload: () => {},
  } as unknown as SessionFeed;
  const host = await shown(
    <SessionFeedContext value={feed}>
      <TalkRequestContext value={[null, send]}>
        <ApprovalWaiting client={clientOf(approval)} io={io} frame={FRAME} approvalId={approval.approval_id} onSettled={() => {}} />
      </TalkRequestContext>
    </SessionFeedContext>,
  );
  click(buttonNamed(host, "質問する"));
  const sent = send.mock.lastCall?.[0];
  return sent != null && "draft" in sent ? sent.draft : undefined;
}

const ASK_ID = "0123456789abcdef0123456789abcdef";
const VERIFY_ID = "fedcba9876543210fedcba9876543210";
const draftOf = (approval: Approval, id: string, kind: string, target: string) =>
  [`「${approval.title}」の承認資料について質問です。`, `- ID: ${id}（全文は \`ndf ask show ${id}\` で読めます）`, `- 区分: ${kind}`, `- 対象: ${target}`].join("\n");

describe("「質問する」の問い合わせの文", () => {
  it.each([
    ["Issue のある質問", sampleOf("ask", { issues: ["acme/api#34"] }), ASK_ID, "質問", "acme/api#34"],
    ["Issue の無い質問は、リポジトリを対象にする", sampleOf("ask", { issues: [] }), ASK_ID, "質問", "acme/api"],
    ["検証依頼", sampleOf("verify", { issues: ["acme/api#123"] }), VERIFY_ID, "検証依頼", "acme/api#123"],
    ["Issue の無い検証依頼は、材料の対象の番号を使う", sampleOf("verify", { issues: [] }), VERIFY_ID, "検証依頼", "acme/api#123"],
  ])("%s: ID・区分・対象が入り、会話の横のパネルと承認待ちの詳細で同じ文になる", async (_name, approval, id, kind, target) => {
    const expected = draftOf(approval, id, kind, target);
    expect(await panelDraft(approval)).toBe(expected);
    expect(await detailDraft(approval)).toBe(expected);
  });

  it("質問の ID を持たない承認では、題だけの文にし、ID の欄を出さない", async () => {
    const merge = sampleOf("merge");
    expect(await panelDraft(merge)).toBe(`「${merge.title}」の承認資料について質問です。`);
    expect((await openPanel(merge, () => {})).textContent).not.toContain("質問の ID");
  });
});

describe("質問の ID", () => {
  it.each([
    ["質問", sampleOf("ask"), ASK_ID],
    ["検証依頼", sampleOf("verify"), VERIFY_ID],
  ])("%sの資料に出て、押すと写せる", async (_name, approval, id) => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const host = await openPanel(approval, () => {});
    const copy = host.querySelector(`button[aria-label="質問の ID ${id} をコピー"]`);
    expect(copy?.textContent).toBe(id);
    await act(async () => click(copy));
    expect(writeText).toHaveBeenCalledWith(id);
    expect(copy?.textContent).toBe("コピーしました");
  });
});

describe("承認が、確定のカードを出さずにプロジェクトを作る根拠になること（#3675）", () => {
  const LABEL = "承認すると、AI が今と同じチームに、確定のカードを出さずにプロジェクトを作成できるリポジトリ";
  const textOf = (targets: string[] | undefined): string => {
    const ask = sampleOf("ask");
    const design = targets === undefined ? {} : { design: { issue: 12, targets } };
    return render(<Material approval={{ ...ask, material: { ...ask.material!, ask: { ...ask.material!.ask!, ...design } } }} />).host.textContent;
  };

  it("移す先のリポジトリのある設計の承認では、答える前に、そのリポジトリを出す", () => {
    const text = textOf(["acme/notify", "acme/notify-ui"]);
    expect(text).toContain(LABEL);
    expect(text).toContain("acme/notify, acme/notify-ui");
  });

  it.each([["移す先の無い設計の承認", []], ["ほかの質問", undefined]])("%s では出さない", (_name, targets) => {
    expect(textOf(targets)).not.toContain(LABEL);
  });
});
