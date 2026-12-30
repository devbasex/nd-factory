// @vitest-environment jsdom
import { heldInput, type InputHeld } from "@nd-factory/contracts/rows/local";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTranslator } from "../src/i18n/translate.ts";
import { MessageComposer, type MessageComposerProps } from "../src/screens/local/message-composer.tsx";
import { blockReasonOf, delayReasonOf, isClaudeEnded, refusalOf, stoppedNoteOf, type WaitFacts } from "../src/screens/local/message-delay.ts";
import { placeSent } from "../src/screens/local/sent-rows.ts";
import { buttonNamed, click, render, typeInto, unmountAll } from "./support/render.tsx";

// 停止中の会話の入力欄と、文を待たせている理由（held）・渡せなかった理由（cause）の出し方（#3634。issues/3599/design.md の「フロントの変更」）。
// 文言は、承認を受けた設計のとおりかを確かめる

afterEach(unmountAll);

type Input = MessageComposerProps["inputs"][number];
type Container = NonNullable<Parameters<typeof stoppedNoteOf>[0]>;
type Machine = NonNullable<Parameters<typeof blockReasonOf>[0]["machine"]>;
type Row = Record<string, unknown>;

const AT = "2026-01-02T00:00:00.000Z";
const NOW = Date.parse(AT);
const t = createTranslator("ja");
const NO_WAIT: WaitFacts = { block: null, refusal: null };
const input = (over: Row = {}) => ({ input_id: "inp_1", question_id: null, answers: ["続きをお願い"], state: "pending", created_at: AT, ...over }) as unknown as Input;
const waiting = (reason: InputHeld["reason"], over: Row = {}) => input({ held: heldInput(reason), ...over });
const failed = (over: Row = {}) => input({ state: "failed", failure: "not_delivered", ...over });
const container = (state: string, problem: Row | null = null) => ({ state, problem }) as unknown as Container;
const machine = (over: Row = {}) => ({ state: "online", paused: false, ...over }) as unknown as Machine;
const OFFLINE: WaitFacts = { block: blockReasonOf({ machine: machine({ state: "offline" }), held: false }), refusal: null };
const PAUSED: WaitFacts = { block: blockReasonOf({ machine: machine(), held: true }), refusal: null };

function open(over: Partial<MessageComposerProps> = {}) {
  const withdraw = vi.fn<MessageComposerProps["withdraw"]>((_id, _done, onWithdrawn) => onWithdrawn?.());
  const props: MessageComposerProps = {
    inputs: [], landed: new Set(), history: () => [], online: true, busy: false, takesImages: true, working: false, stopped: true, stoppedNote: "local.message.stoppedSend", resumable: true, now: NOW,
    delayReason: "local.message.delay.unknown", send: vi.fn(), withdraw, approvalPath: null, stop: null, stopState: null, resume: <button type="button">再開</button>, ...over,
  };
  const { host } = render(<MessageComposer {...props} />);
  return { host, withdraw, box: host.querySelector("textarea"), line: host.querySelector('form > [data-part="sent"]')?.textContent ?? "" };
}

/** 会話の流れの、文の下に添える注記 */
const noteOf = (inputs: Input[], wait = NO_WAIT, stopped = false) => {
  const placed = placeSent([], inputs, false, null, { now: NOW, working: false, stopped, held: false, delayReason: "local.message.delay.unknown", wait, keys: new Map() });
  return placed.tail.map(({ mark }) => (mark.note === null ? null : t(mark.note)));
};

describe("停止中の会話の入力欄", () => {
  it("入力欄と「送ると再開して渡します」と「再開」を出し、画像も添えられる", () => {
    const { host, box } = open();
    expect(box).not.toBeNull();
    expect(host.querySelector('[data-part="composer-resume"]')?.textContent).toBe("停止中です。送ると再開して渡します再開");
    expect(host.querySelector('input[type="file"]')).not.toBeNull();
  });

  it.each<[string, Partial<MessageComposerProps>]>([
    ["別の PC へ移したセッション", { movedAway: true }],
    ["同じセッションで別の会話が動いている", { runningPath: "/sessions/next" }],
    ["送っても渡らないセッション", { stoppedNote: null }],
  ])("%s では、入力欄を出さず、送れなかった文を欄へ戻す口も出さない", (_name, over) => {
    const { host, box } = open({ ...over, inputs: [failed()] });
    expect(box).toBeNull();
    expect(buttonNamed(host, "もう一度送る")).toBeUndefined();
  });

  it("送れなかった文は、停止中でも欄へ戻せる", () => {
    const { host, box } = open({ inputs: [failed()] });
    click(buttonNamed(host, "もう一度送る"));
    expect(box!.value).toBe("続きをお願い");
  });

  it("待っている文があっても、書いた文の誤りを先に出す", () => {
    const { host, box } = open({ inputs: [waiting("session_resuming")] });
    typeInto(box, "あ".repeat(4_002));
    click(buttonNamed(host, "送る"));
    expect(host.querySelector('form > [role="alert"]')?.textContent).toBe("メッセージが長すぎます");
    expect(host.querySelector('form > [data-part="sent"]')).toBeNull();
  });

  it.each<[string, Container | null, Input[], string | null]>([
    ["停止中", container("stopped"), [], "停止中です。送ると再開して渡します"],
    ["始めるのに失敗した", container("failed", { code: "claude_failed", text: "" }), [], "停止中です。送ると再開して渡します"],
    ["再開している", container("resuming"), [], "再開しています。始まると渡します"],
    ["再開を断られた", container("stopped"), [waiting("resume_refused")], "停止中のセッションです。再開すると会話を続けられます"],
    ["コンテナは動いている", container("running"), [], "停止中のセッションです。再開すると会話を続けられます"],
    ["止めるのに失敗した", container("failed", { code: "stop_failed", text: "" }), [], null],
    ["削除している", container("deleting"), [], null],
    ["消えた", null, [], null],
  ])("欄に添える案内は、セッションが「%s」なら %#", (_name, at, inputs, note) => {
    const key = stoppedNoteOf(at, inputs);
    expect(key === null ? null : t(key)).toBe(note);
  });
});

describe("待っている理由", () => {
  it.each<[InputHeld["reason"], string]>([
    ["terminal_draft", "ターミナルに書きかけの文があります。送るか消すと渡します"],
    ["terminal_choice", "Claude Code が確認の表示で止まっています。ターミナルで回答すると渡します"],
    ["conversation_waking", "会話を起こしています"],
  ])("動いている会話で待っている（%s）なら、送った直後から文の下に出し、取り下げられる", (reason, text) => {
    expect(noteOf([waiting(reason)])).toEqual([text]);
    const { host, withdraw } = open({ stopped: false, stoppedNote: null, inputs: [waiting(reason)] });
    click(buttonNamed(host, "送信を取り消す"));
    expect(withdraw).toHaveBeenCalledOnce();
  });

  it("前の文だけに理由があれば、最後の文の下に出す。両方にあれば、その文の理由を出す", () => {
    expect(noteOf([waiting("terminal_draft"), input({ input_id: "inp_2" })])).toEqual([null, "ターミナルに書きかけの文があります。送るか消すと渡します"]);
    expect(noteOf([waiting("terminal_draft"), waiting("conversation_waking", { input_id: "inp_2" })])).toEqual([null, "会話を起こしています"]);
  });

  it("停止中に送った文が再開を待つ間は、「再開しています。始まると渡します」を出し、取り下げると文が欄へ戻る", () => {
    const { host, box, line, withdraw } = open({ inputs: [waiting("session_resuming")] });
    expect(line).toContain("再開しています。始まると渡します");
    click(buttonNamed(host.querySelector<HTMLElement>('[data-part="sent"]')!, "送信を取り消す"));
    expect(withdraw).toHaveBeenCalledOnce();
    expect(box!.value).toBe("続きをお願い");
  });

  it("人が書いたものではない依頼が、止まっているセッションで待つ間は、「再開すると渡します」を出す", () => {
    const fromSession = waiting("session_stopped", { origin: "session_message", from_short_id: 12 });
    expect(open({ inputs: [fromSession] }).line).toContain("再開すると渡します");
    expect(noteOf([fromSession])[0]).toContain("再開すると渡します");
  });

  it("一時停止中と、PC がつながっていない間は、ほかの理由より先に出す", () => {
    expect(noteOf([waiting("terminal_draft")], PAUSED)[0]).toContain("再開すると渡します");
    expect(noteOf([waiting("terminal_draft")], OFFLINE)[0]).toContain("PC がつながると渡します");
    // PC が戻れば再開する文には、API は理由を返さない
    expect(open({ inputs: [input()], wait: OFFLINE }).line).toContain("PC がつながると渡します");
    expect(t(delayReasonOf({ machine: machine({ state: "offline" }), session: null, held: false }))).toContain("PC がつながると渡します");
  });
});

describe("自動の再開が断られたとき", () => {
  it.each<[string, string]>([
    ["state_mismatch", "前と同じシークレットを渡せないので、再開していません"],
    ["team_not_enabled", "チームがオフです"],
    ["acme_unknown", "自動で再開できませんでした"],
  ])("断られた理由（%s）と「再開」を出す", (text, shown) => {
    const refused = container("stopped", { code: "resume_refused", text });
    const inputs = [waiting("resume_refused")];
    const { host, line } = open({ inputs, wait: { block: null, refusal: refusalOf(refused) }, stoppedNote: stoppedNoteOf(refused, inputs) });
    expect(line).toContain(shown);
    expect(buttonNamed(host.querySelector<HTMLElement>('[data-part="composer-resume"]')!, "再開")).toBeDefined();
    expect(host.querySelector('[data-part="composer-resume"]')?.textContent).not.toContain("送ると再開して");
  });

  it("コンテナが動いたまま Claude Code だけが終わったことは、待っている文の理由で見分ける", () => {
    expect(isClaudeEnded(container("running"), [waiting("resume_refused")])).toBe(true);
    expect(isClaudeEnded(container("running"), [waiting("session_stopped")])).toBe(true);
    expect(isClaudeEnded(container("running"), [waiting("terminal_draft"), input()])).toBe(false);
    expect(isClaudeEnded(container("stopped"), [waiting("session_stopped")])).toBe(false);
  });
});

describe("渡せなかった理由", () => {
  it.each<[string, string]>([
    ["wake_no_response", "動き出さなかった"],
    ["terminal_unreadable", "ターミナルの入力欄を見分けられず"],
    ["no_terminal", "nd-factory から起こせません"],
    ["conversation_replaced", "別の会話に替わっていて"],
    ["wait_expired", "渡す期限が過ぎた"],
  ])("%s は、何で止まったかを、会話の流れと、開いた 1 行に出す", (cause, text) => {
    const inputs = [failed({ cause }), input({ input_id: "inp_2" })];
    expect(noteOf(inputs)[0]).toContain(text);
    expect(open({ stopped: false, inputs }).host.querySelector('[data-message="failed"]')?.textContent).toContain(text);
  });

  it("期限の過ぎた人の文は、停止中の会話でも消えずに「送れませんでした」と出る", () => {
    const expired = failed({ cause: "wait_expired" });
    expect(noteOf([expired], NO_WAIT, true)).toHaveLength(1);
    expect(open({ inputs: [expired] }).line).toContain("送れませんでした");
  });
});

describe("held と cause の無い行", () => {
  it("今までと同じ文言と操作のまま出す", () => {
    expect(noteOf([input()])).toEqual([null]);
    expect(noteOf([failed()])).toEqual([null]);
    expect(open({ inputs: [input()] }).line).toContain("再開すると渡します。送ってから 24 時間たつと消えます");
    const { host } = open({ stopped: false, inputs: [failed()] });
    expect(host.querySelector('[data-message="failed"]')?.textContent).toBe("続きをお願い✕会話がメッセージを受け取れなかったため、Claude に届いていませんもう一度送る消す");
  });
});
