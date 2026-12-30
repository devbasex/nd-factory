// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouteClient } from "../src/app/operations.ts";
import { heldInput } from "@nd-factory/contracts/rows/local";
import { MessageComposer } from "../src/screens/local/message-composer.tsx";
import type { LocalInput } from "../src/screens/local/question-answer.tsx";
import { NO_FEED, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { FromSession } from "../src/screens/local/from-session.tsx";
import { SessionMessages } from "../src/screens/local/session-messages.tsx";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";
import { clientOf, digested, io } from "./support/screen-io.ts";

// 別のセッションへ送った指示の、送り元と送り先の会話での見え方（docs/nd-factory/detail/session-messages.md の「両方の会話での見え方」）

type Row = Record<string, unknown>;
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const [FROM, TO] = ["ses_01935b4e-7c2a-7d10-8f3e-00000000e421", "ses_01935b4e-7c2a-7d10-8f3e-00000000e422"];
const TEXT = "#12 を次に流してください\n終わったら知らせてください";

const messageRow = (n: number, over: Row = {}): Row => ({ machine_id: MACHINE, container_id: TO, session_id: "organizer-1", input_id: `inp_01935b4e-7c2a-7d10-8f3e-00000000000${n}`, to: { short_id: 2, name: "開発" }, text: TEXT, state: "pending", dismissed: false, created_at: "2026-01-02T00:00:00.000Z", ...over });

// 送る前の要約値の計算は、偽の時計の外で解ける
const settle = async () => {
  for (let i = 0; i < 5; i += 1) {
    await digested();
    await act(async () => await vi.advanceTimersByTimeAsync(0));
  }
};

/** rows を書き換えれば、次の読み直しで届く。answers は、取り下げと「閉じる」への答え */
async function open(rows: Row[], answers: Record<string, (item: Row) => unknown> = {}, feed: Row = {}) {
  const { client: made, calls } = clientOf({ "session_messages.list": () => ({ ok: true, items: [...rows], next_cursor: null }), ...answers });
  const client = made as unknown as RouteClient<"R17">;
  const view = render(
    <SessionFeedContext value={{ ...NO_FEED, ...feed } as never}>
      <SessionMessages client={client} io={io} machineId={MACHINE} sessionId={FROM!} returnTo="/" />
    </SessionFeedContext>,
  );
  await settle();
  return Object.assign(view.host, { calls });
}

beforeEach(() => {
  vi.useFakeTimers();
  // 送信中の記録のロック。jsdom に無い
  Object.defineProperty(navigator, "locks", { configurable: true, value: { request: async (name: string, _o: unknown, fn: (lock: unknown) => unknown) => fn({ name }) } });
});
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

  it("渡している途中の文は、渡し終えると、次の読み直しで枠ごと消える", async () => {
    const rows = [messageRow(1, { state: "claimed" })];
    const host = await open(rows);
    expect(host.textContent).toContain("渡しています");
    rows[0] = messageRow(1, { state: "delivered" });
    await act(async () => await vi.advanceTimersByTimeAsync(15_000));
    expect(host.innerHTML).toBe("");
  });

  it.each([
    ["取り下げる", "local_inputs.withdraw", {}, { state: "withdrawn" }],
    ["閉じる", "session_messages.dismiss", { state: "failed", failure: "not_delivered" }, { dismissed: true }],
    ["閉じる", "session_messages.dismiss", { state: "failed", failure: "unconfirmed" }, { dismissed: true }],
  ])("「%s」は確かめずに %s を 1 回送り、その文だけを消す（%j）", async (label, operation, before, after) => {
    const rows = [messageRow(1, before), messageRow(2, { text: "次の指示", state: "claimed" })];
    const accept = (item: Row) => {
      rows[0] = messageRow(1, { ...before, ...after });
      return { ok: true, item: { input_id: item["input_id"] } };
    };
    const host = await open(rows, { [operation]: accept });
    click(buttonNamed(host, label));
    await settle();
    expect(document.querySelector("dialog, [role=dialog]")).toBeNull();
    expect(host.calls.filter(({ name }) => name === operation)).toEqual([{ name: operation, item: expect.objectContaining({ machine_id: MACHINE, input_id: rows[0]!["input_id"] }) }]);
    expect([...host.querySelectorAll(".nd-plain")].map((text) => text.textContent)).toEqual(["次の指示"]);
  });

  it("取り下げが間に合わずに渡し終えた文は消え、取り下げられなかった知らせは残る", async () => {
    const rows = [messageRow(1)];
    const late = () => {
      rows[0] = messageRow(1, { state: "delivered" });
      return { ok: false, status: 409, reason: "already_delivered" };
    };
    const host = await open(rows, { "local_inputs.withdraw": late });
    click(buttonNamed(host, "取り下げる"));
    await settle();
    expect([host.querySelectorAll(".nd-session-message").length, host.querySelectorAll('[role="alert"]').length]).toEqual([0, 1]);
  });

  describe("待っている理由と、渡せなかった理由（#3634）", () => {
    const reasonsOf = (host: HTMLElement) => [...host.querySelectorAll('[data-part="reason"]')].map((note) => note.textContent);
    const place = (state: string, machine: Row = {}) => ({ containers: [{ machine_id: MACHINE, session_id: TO, state }], machines: [{ machine_id: MACHINE, state: "online", paused: false, ...machine }] });

    it.each<[string, Row, Row, string]>([
      ["止まっている", { held: heldInput("session_stopped") }, place("stopped"), "再開すると渡します"],
      ["一時停止中", {}, place("paused"), "再開すると渡します"],
      ["PC がつながっていない", {}, place("running", { state: "offline" }), "PC がつながると渡します"],
      ["別の会話に替わった", { state: "failed", failure: "not_delivered", cause: "conversation_replaced" }, place("running"), "別の会話に替わっていて"],
    ])("送り先が「%s」なら、その理由を出す", async (_name, over, feed, text) => {
      const reasons = reasonsOf(await open([messageRow(1, over)], {}, feed));
      expect(reasons).toHaveLength(1);
      expect(reasons[0]).toContain(text);
    });

    it("理由の無い文には、何も足さない", async () => {
      const host = await open([messageRow(1), messageRow(2, { state: "failed", failure: "not_delivered" }), messageRow(3, { state: "failed", failure: "unconfirmed" })], {}, place("running"));
      expect(reasonsOf(host)).toEqual([]);
    });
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
