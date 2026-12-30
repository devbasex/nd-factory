import type { MachineInput, MessageState } from "@nd-factory/contracts/machine-endpoint";
import { heldInput } from "@nd-factory/contracts/rows/local";
import type { SessionJobParams, SessionJobResult } from "@nd-factory/contracts/runtime-channel";
import { triageReportText } from "@nd-factory/contracts/triage";
import { describe, expect, it } from "vitest";
import { planMessages } from "../src/messages.ts";
import { createRelayedSessions, followSwitches, SWITCH_WAIT_MS } from "../src/relay-switch.ts";
import { createInputWakes, type InputWakesDeps } from "../src/run/input-wakes.ts";
import type { SessionNotice } from "../src/sessions.ts";

// 文を受け取れない会話を起こし、起こせない間の文の扱いを決める部分（#3633）。端末は、頼まれた仕事を記録して決めた答えを返す作り物に替える

type Params = SessionJobParams<"wake_conversation">;
type Result = SessionJobResult<"wake_conversation">;

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const MINUTE = 60_000;
const notice = (sessionId: string, over: Partial<SessionNotice> = {}): SessionNotice => ({
  containerId: SES,
  sessionId,
  name: "app",
  role: "organizer",
  startedAt: "2026-12-10T01:00:00Z",
  transcriptPath: `/nd-relay/${SES}/projects/${sessionId}.jsonl`,
  process: { pid: 42, started: "100" },
  ...over,
});
const input = (over: Partial<MachineInput> = {}): MachineInput => ({ input_id: "inp_0190a0b0-0000-7000-8000-000000000001", container_id: SES, session_id: "a", question_id: null, answers: ["秘密の文"], state: "pending", ...over });
const phase = (session_id: string, value: MessageState["phase"], container_id = SES): MessageState & { container_id: string } => ({ container_id, session_id, phase: value, message: null, handed: null });

function setup(first: { notices?: SessionNotice[]; inputs?: MachineInput[]; answer?: (params: Params) => Result } = {}) {
  let clock = 0;
  let notices = first.notices ?? [notice("a")];
  let answer = first.answer ?? ((): Result => "woken");
  const asked: Params[] = [];
  const logs: Record<string, unknown>[] = [];
  const received = { list: first.inputs ?? [input()], ownerName: null, due: false };
  const readings = {
    collectorOk: true,
    messageStates: [] as (MessageState & { container_id: string })[],
    pausedPlaces: new Set<string>(),
    placeSeen: new Map([[SES, { at: 0, state: "running", changedAt: 0 }]]),
    reportedAll: () => notices,
  };
  const relayed = createRelayedSessions({ follow_switches: async (params) => followSwitches(params) }, () => clock);
  const wakes = createInputWakes({ now: () => clock, log: (msg: string, fields?: object) => void logs.push({ msg, ...fields }) } as never, {
    received,
    relayed,
    readings,
    notices: { isGone: () => false },
    isRefused: () => false,
    jobs: {
      wake_conversation: async (params: Params) => {
        asked.push(params);
        return answer(params);
      },
    },
  } as unknown as InputWakesDeps);
  return {
    asked,
    logs,
    received,
    readings,
    wakes,
    answers: (next: Result | ((params: Params) => Result)): void => void (answer = typeof next === "string" ? () => next : next),
    /** 会話の一覧を読み直す */
    scan: async (next: SessionNotice[], states: typeof readings.messageStates = []): Promise<void> => {
      notices = next;
      readings.messageStates = states;
      await relayed.update(next, states);
    },
    /** `at` の時刻に 1 回見て、サービスへ返す結果と、置く文を決める */
    turn: async (at: number) => {
      clock = at;
      await wakes.run();
      return planMessages(received.list, readings.messageStates, { currentOf: relayed.view().currentOf, closed: wakes.stepOf, toldHeld: () => undefined, lost: () => false });
    },
    at: (ms: number): void => void (clock = ms),
  };
}
const waiting = (reason: Parameters<typeof heldInput>[0]) => [{ input_id: input().input_id, state: "pending", held: heldInput(reason) }];
const failed = (cause: string) => [{ input_id: input().input_id, state: "failed", failure: "not_delivered", cause }];

describe("文を待つ hook の居ない会話", () => {
  it("起こす行を 1 回だけ打ち、動き出すのを待つ間は理由を添えて待たせ、動き出したら渡し始める", async () => {
    const s = setup();
    await s.scan([notice("a")]);
    expect((await s.turn(0)).results).toEqual(waiting("conversation_waking"));
    s.answers("waiting");
    expect((await s.turn(1_000)).results).toEqual(waiting("conversation_waking"));
    s.answers("awake");
    expect((await s.turn(2_000)).results).toEqual([{ input_id: input().input_id, state: "claimed" }]);
    expect(s.asked.map(({ action }) => action)).toEqual(["wake", "look", "look"]);
    expect(s.asked[0]).toEqual({ session_id: SES, conversation_id: "a", process: { pid: 42, started: "100" }, role: "organizer", action: "wake" });
  });

  it("待っている文が何通あっても、打つのは 1 回", async () => {
    const s = setup({ inputs: [input(), input({ input_id: "inp_0190a0b0-0000-7000-8000-000000000002" })] });
    await s.scan([notice("a")]);
    await s.turn(0);
    expect(s.asked).toHaveLength(1);
  });

  it("打ってから 60 秒動き出さなければ、残った起こす行を消し、理由を添えて渡せなかったと返す", async () => {
    const s = setup();
    await s.scan([notice("a")]);
    await s.turn(0);
    s.answers("waiting");
    expect((await s.turn(MINUTE - 1)).results).toEqual(waiting("conversation_waking"));
    expect((await s.turn(2 * MINUTE)).results).toEqual(failed("wake_no_response"));
    expect(s.asked.at(-1)?.action).toBe("clear");
  });

  it("起こした後に会話のプロセスが替わったら、もう一度起こす", async () => {
    const s = setup();
    await s.scan([notice("a")]);
    await s.turn(0);
    await s.scan([notice("a", { process: { pid: 77, started: "900" } })]);
    await s.turn(2 * MINUTE);
    expect(s.asked.map(({ action }) => action)).toEqual(["wake", "wake"]);
  });

  it.each([
    ["draft", "terminal_draft"],
    ["choice", "terminal_choice"],
    ["working", "conversation_waking"],
    ["gone", "conversation_waking"],
  ] as const)("起こせない端末（%s）の間は、何時間でも %s で待たせ、空いたら起こす", async (result, reason) => {
    const s = setup({ answer: () => result });
    await s.scan([notice("a")]);
    expect((await s.turn(0)).results).toEqual(waiting(reason));
    expect((await s.turn(10 * 60 * MINUTE)).results).toEqual(waiting(reason));
    s.answers("woken");
    await s.turn(11 * 60 * MINUTE);
    expect(s.logs.at(-1)?.["msg"]).toBe("conversation_woken");
  });

  it("入力欄を見分けられない間は 10 分まで待たせ、過ぎたら渡せなかったと返す。途中で見分けられたら数え直す", async () => {
    const s = setup({ answer: () => "unreadable" });
    await s.scan([notice("a")]);
    await s.turn(0);
    expect((await s.turn(10 * MINUTE - 1)).results).toEqual(waiting("conversation_waking"));
    s.answers("draft");
    await s.turn(11 * MINUTE);
    s.answers("unreadable");
    expect((await s.turn(12 * MINUTE)).results).toEqual(waiting("conversation_waking"));
    expect((await s.turn(22 * MINUTE)).results).toEqual(failed("terminal_unreadable"));
  });

  it("役の端末の外で動く会話と、端末を持たない開発コンテナの会話は、起こす端末が無いと返す", async () => {
    const outside = setup({ answer: () => "elsewhere" });
    await outside.scan([notice("a")]);
    expect((await outside.turn(0)).results).toEqual(failed("no_terminal"));
    const dev = setup({ inputs: [input({ container_id: "c1" })] });
    await dev.scan([notice("a", { containerId: "c1" })]);
    expect((await dev.turn(0)).results).toEqual(failed("no_terminal"));
    expect(dev.asked).toEqual([]);
  });

  it("バトラーの会話は、バトラーの端末で起こす", async () => {
    const s = setup();
    await s.scan([notice("a", { role: "butler" }), notice("o", { process: { pid: 7, started: "1" } })]);
    await s.turn(0);
    expect(s.asked).toMatchObject([{ role: "butler", action: "wake" }]);
  });

  it("もう hook が受け取った文と、返事の要らない知らせと、一時停止したセッションでは起こさない", async () => {
    const report = triageReportText([{ outcome: "answered", title: "見本", repository: "acme/web", issue: null, reason: null }])!;
    const told = setup({ inputs: [input({ origin: "ask_conversation", answers: [report] })] });
    await told.scan([notice("a")]);
    expect((await told.turn(0)).results).toEqual([]);
    const handed = setup({ inputs: [input({ state: "claimed" })] });
    await handed.scan([notice("a")], [{ ...phase("a", "closed"), handed: input().input_id }]);
    await handed.turn(0);
    const paused = setup();
    await paused.scan([notice("a")]);
    paused.readings.pausedPlaces.add(SES);
    await paused.turn(0);
    expect([...told.asked, ...handed.asked, ...paused.asked]).toEqual([]);
  });
});

describe("会話の切り替え", () => {
  const relayedNotice = (id: string, continues: string[] = [], over: Partial<SessionNotice> = {}) => notice(id, { continues, ...over });

  it("閉じたと見てから 5 分までは打たずに待ち、過ぎても前の会話が残っていれば起こす", async () => {
    const s = setup();
    await s.scan([relayedNotice("a")], [phase("a", "idle")]);
    await s.scan([relayedNotice("a")], [phase("a", "closed")]);
    expect((await s.turn(SWITCH_WAIT_MS - 1)).results).toEqual(waiting("conversation_waking"));
    expect(s.asked).toEqual([]);
    await s.turn(SWITCH_WAIT_MS + 5_000);
    expect(s.asked).toMatchObject([{ conversation_id: "a", action: "wake" }]);
  });

  it("5 分より長くかかっても打たずに待ち、6 分後に始まった続きの会話へ渡す", async () => {
    const s = setup({ inputs: [input({ state: "claimed" })], answer: () => "gone" });
    await s.scan([relayedNotice("a")], [phase("a", "idle")]);
    await s.scan([]);
    for (const at of [0, SWITCH_WAIT_MS + 1, 6 * MINUTE]) {
      s.at(at);
      await s.scan([]);
      expect((await s.turn(at)).results).toEqual(waiting("conversation_waking"));
    }
    await s.scan([relayedNotice("b", ["a"])], [phase("b", "idle")]);
    expect((await s.turn(6 * MINUTE + 5_000)).place).toMatchObject([{ session_id: "b" }]);
    expect(s.asked.every(({ action }) => action === "look")).toBe(true);
  });

  it("前の会話が無く、オーガナイザーの端末で別の会話が動いていれば、渡す先が無いと返す。端末の外の会話だけなら、続きを待つ", async () => {
    for (const [result, expected] of [["waiting", failed("conversation_replaced")], ["awake", failed("conversation_replaced")], ["elsewhere", waiting("conversation_waking")]] as const) {
      const s = setup({ answer: () => result });
      await s.scan([notice("other")]);
      expect((await s.turn(0)).results).toEqual(expected);
      expect(s.asked).toMatchObject([{ conversation_id: "other", action: "look" }]);
    }
  });

  it("同じ Claude Code で後から別の会話が始まっていれば、打たずに、渡す先が無いと返す", async () => {
    const s = setup();
    await s.scan([notice("a"), notice("other", { startedAt: "2026-12-10T02:00:00Z" })]);
    expect((await s.turn(0)).results).toEqual(failed("conversation_replaced"));
    expect(s.asked).toEqual([]);
  });
});

describe("Claude Code だけが終わったセッション", () => {
  it("役の端末が無いのを 10 秒続けて見たら session_stopped で知らせ、再開した会話へ渡す", async () => {
    const s = setup({ answer: () => "ended" });
    await s.scan([]);
    expect((await s.turn(0)).results).toEqual([]);
    expect((await s.turn(10_000)).results).toEqual(waiting("session_stopped"));
    expect(s.asked[0]).toMatchObject({ process: null, role: "organizer", action: "look" });
    await s.scan([notice("a", { continues: [] })], [phase("a", "idle")]);
    expect((await s.turn(20_000)).results).toEqual([{ input_id: input().input_id, state: "claimed" }]);
  });

  it("中継を起こし直すわずかな間は知らせず、コンテナが止まっている間は端末を見に行かない", async () => {
    const s = setup({ answer: () => "ended" });
    await s.scan([]);
    await s.turn(0);
    s.answers("gone");
    await s.turn(5_000);
    s.answers("ended");
    expect((await s.turn(12_000)).results).toEqual([]);
    const stopped = setup({ answer: () => "ended" });
    stopped.readings.placeSeen.clear();
    await stopped.scan([]);
    expect((await stopped.turn(MINUTE)).results).toEqual([]);
    expect(stopped.asked).toEqual([]);
  });
});

describe("診断のログ", () => {
  it("起こしたことと、起こすのを待っている理由を、同じ理由は 1 回だけ、文を含めずに残す", async () => {
    const s = setup({ answer: () => "draft" });
    await s.scan([notice("a")]);
    for (const [at, result] of [[0, "draft"], [MINUTE, "draft"], [2 * MINUTE, "choice"], [3 * MINUTE, "draft"], [4 * MINUTE, "woken"], [5 * MINUTE, "waiting"]] as const) {
      s.answers(result);
      await s.turn(at);
    }
    const place = { session_id: SES, conversation_id: "a" };
    expect(s.logs).toEqual([
      { msg: "conversation_wake_held", ...place, reason: "terminal_draft" },
      { msg: "conversation_wake_held", ...place, reason: "terminal_choice" },
      { msg: "conversation_woken", ...place },
    ]);
  });
});

describe("次に見る時刻", () => {
  it("起こす会話が無ければ起きず、待つ間は 5 秒、打った後は 1 秒で見直す", async () => {
    const s = setup({ answer: () => "draft" });
    await s.scan([notice("a")]);
    expect(s.wakes.nextAtMs()).toBe(Infinity);
    await s.turn(0);
    expect(s.wakes.nextAtMs()).toBe(5_000);
    s.answers("woken");
    await s.turn(5_000);
    expect(s.wakes.nextAtMs()).toBe(6_000);
    s.received.list = [];
    await s.turn(6_000);
    expect(s.wakes.nextAtMs()).toBe(Infinity);
  });
});
