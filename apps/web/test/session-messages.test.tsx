// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import { MessageComposer } from "../src/screens/local/message-composer.tsx";
import type { LocalInput } from "../src/screens/local/question-answer.tsx";
import { NO_FEED, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { FromSession } from "../src/screens/local/from-session.tsx";
import { SessionMessages } from "../src/screens/local/session-messages.tsx";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";

// 別のセッションへ送った指示の、送り元と送り先の会話での見え方（docs/nd-factory/detail/session-messages.md の「両方の会話での見え方」）

type Row = Record<string, unknown>;
const OWNER = { userId: "usr_example-a", fingerprint: "fp-a" };
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const [FROM, TO] = ["ses_01935b4e-7c2a-7d10-8f3e-00000000e421", "ses_01935b4e-7c2a-7d10-8f3e-00000000e422"];
const TEXT = "#12 を次に流してください\n終わったら知らせてください";

const io = {
  online: () => true,
  readTime: async () => null,
  device: null,
  auth: { current: () => OWNER, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => Date.now() },
} as unknown as ScreenIo;

const messageRow = (n: number, over: Row = {}): Row => ({ machine_id: MACHINE, container_id: TO, session_id: "organizer-1", input_id: `inp_01935b4e-7c2a-7d10-8f3e-00000000000${n}`, to: { short_id: 2, name: "開発" }, text: TEXT, state: "pending", dismissed: false, created_at: "2026-01-02T00:00:00.000Z", ...over });

async function open(rows: Row[]) {
  const client = {
    call: async () => ({ kind: "response", status: 200, result: { ok: true, results: [{ ok: true, items: rows, next_cursor: null }] }, retryAfter: null, date: null, owner: OWNER }),
  } as unknown as RouteClient<"R17">;
  const view = render(<SessionMessages client={client} io={io} machineId={MACHINE} sessionId={FROM!} returnTo="/" />);
  await act(async () => await vi.advanceTimersByTimeAsync(0));
  return view.host;
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
});

describe("送り元の会話", () => {
  it("送った文が無ければ、何も出さない", async () => {
    expect((await open([])).innerHTML).toBe("");
  });

  it("全文・送り先・状態を出し、送り先の会話を開ける", async () => {
    const host = await open([messageRow(1)]);
    const message = host.querySelector('section[data-state="pending"]');
    expect(message?.textContent).toContain("別のセッションへ送った指示: S2「開発」");
    expect(message?.querySelector(".nd-plain")?.textContent).toBe(TEXT);
    expect(message?.querySelector(".nd-badge")?.textContent).toContain("渡す前");
    expect(message?.querySelector("a")?.getAttribute("href")).toBe(`/m/${MACHINE}/c/${TO}/sessions/organizer-1`);
  });

  it.each([
    ["渡す前", { state: "pending" }, ["取り下げる"]],
    ["渡している途中", { state: "claimed" }, []],
    ["渡せなかった", { state: "failed", failure: "not_delivered" }, ["閉じる"]],
    ["渡せたか分からない", { state: "failed", failure: "unconfirmed" }, ["閉じる"]],
  ])("%s文は全文を出し、その状態でできる操作だけを付ける", async (_name, over, buttons) => {
    const host = await open([messageRow(1, over)]);
    expect(host.querySelector(`section[data-state="${over.state}"] .nd-plain`)?.textContent).toBe(TEXT);
    expect([...host.querySelectorAll("button")].map((button) => button.textContent)).toEqual(buttons);
  });

  const DONE = [messageRow(1, { state: "delivered" }), messageRow(2, { state: "withdrawn" }), messageRow(3, { state: "failed", failure: "not_delivered", dismissed: true })];
  it("渡し終えた文・取り下げた文・閉じた文だけなら、枠ごと出さない", async () => {
    expect((await open(DONE)).innerHTML).toBe("");
  });

  it("渡し終えた文・取り下げた文・閉じた文は、残りの文と一緒でも出さない", async () => {
    const host = await open([...DONE, messageRow(4)]);
    expect([...host.querySelectorAll(".nd-session-message")].map((message) => message.getAttribute("data-state"))).toEqual(["pending"]);
  });

  it("送り先を見られなくなっても、全文は出し、行き先は出さない", async () => {
    const host = await open([messageRow(1, { to: null })]);
    expect(host.textContent).toContain("見られなくなったセッションへ送った指示");
    expect(host.querySelector(".nd-plain")?.textContent).toBe(TEXT);
    expect(host.querySelector("a")).toBeNull();
  });
});

describe("送り先の会話", () => {
  it("送り元が枠の一覧にあれば、名前と行き先を添える", () => {
    const feed = {
      ...NO_FEED,
      containers: [{ machine_id: MACHINE, session_id: FROM, short_id: 12, name: "来期の方針" }],
      rows: [{ row: { machine_id: MACHINE, container_id: FROM, session_id: "organizer-1", agent_id: null, role: "organizer", started_at: "2026-01-02T00:00:00.000Z", last_chunk_at: null, state: null, continues: null } }],
    } as never;
    const { host } = render(
      <SessionFeedContext value={feed}>
        <FromSession shortId={12} />
      </SessionFeedContext>,
    );
    expect(host.textContent).toContain("別のセッションから届いた依頼: S12「来期の方針」");
    expect(host.querySelector("a")?.getAttribute("href")).toBe(`/m/${MACHINE}/c/${FROM}/sessions/organizer-1`);
  });

  const received = (state: string, over: Row = {}) => ({ input_id: "inp_1", question_id: null, answers: [TEXT], origin: "session_message", from_short_id: 12, state, created_at: "2026-01-02T00:00:00.000Z", ...over }) as unknown as LocalInput;
  const composer = (input: LocalInput) => {
    const withdraw = vi.fn((_id: string, _done: string, onWithdrawn?: () => void) => onWithdrawn?.());
    const { host } = render(
      <MessageComposer inputs={[input]} landed={new Set()} history={() => []} online busy={false} takesImages={false} working={false} stopped={false} now={0} delayReason="local.message.delay.unknown" send={vi.fn()} withdraw={withdraw} stop={null} stopState={null} resumable approvalPath={null} />,
    );
    return { host, withdraw };
  };

  it("渡す前の文を取り下げても、人の書きかけとして入力欄へ戻さない", () => {
    const { host, withdraw } = composer(received("pending"));
    click(buttonNamed(host, "送信を取り消す"));
    expect(withdraw).toHaveBeenCalledWith("inp_1", "local.message.withdrawn", expect.anything());
    expect(host.querySelector("textarea")?.value).toBe("");
  });

  it("渡せなかった文は消せるだけで、人の文として送り直す口を出さない", () => {
    const labels = (input: LocalInput) => [...composer(input).host.querySelectorAll(".nd-sent-actions button")].map((button) => button.textContent);
    const human = labels(received("failed", { origin: undefined, from_short_id: undefined }));
    const fromSession = labels(received("failed"));
    expect(fromSession.length).toBeGreaterThan(0);
    expect(fromSession.length).toBeLessThan(human.length);
  });
});
