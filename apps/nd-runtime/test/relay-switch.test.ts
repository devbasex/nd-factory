import type { MachineInput, MessageState } from "@nd-factory/contracts/machine-endpoint";
import { triageReportText } from "@nd-factory/contracts/triage";
import { describe, expect, it } from "vitest";
import { type ConversationView, planMessages } from "../src/messages.ts";
import { createRelayedSessions, followSwitches, SWITCH_WAIT_MS } from "../src/relay-switch.ts";
import type { SessionNotice } from "../src/sessions.ts";

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const notice = (sessionId: string, continues?: string[], startedAt = "2026-12-10T01:00:00Z", containerId = "c1"): SessionNotice => ({
  containerId,
  sessionId,
  name: "app",
  role: "organizer",
  startedAt,
  transcriptPath: `/nd-relay/c1/projects/${sessionId}.jsonl`,
  ...(continues === undefined ? {} : { continues }),
});
const input = (session_id: string, state: MachineInput["state"] = "pending"): MachineInput => ({
  input_id: "inp_0190a0b0-0000-7000-8000-000000000001",
  container_id: "c1",
  session_id,
  question_id: null,
  answers: ["続けて"],
  state,
});
const phase = (session_id: string, value: MessageState["phase"]): MessageState & { container_id: string } => ({ container_id: "c1", session_id, phase: value, message: null, handed: null });

/** 時刻を渡して使う、続きの見分け。仕事の答えが返るまでに `jobMs` かかる */
const watch = (jobMs = 0) => {
  let clock = 0;
  const jobs = {
    follow_switches: async (params: Parameters<typeof followSwitches>[0]) => {
      clock += jobMs;
      return followSwitches(params);
    },
  };
  const relayed = createRelayedSessions(jobs, () => clock);
  return {
    update: async (notices: SessionNotice[], states: ReturnType<typeof phase>[], at: number) => {
      clock = at;
      await relayed.update(notices, states);
    },
    view: (at: number) => {
      clock = at;
      return relayed.view();
    },
  };
};

/** 続きを待つ間だけ待たせ、過ぎた会話の文は渡せなかったとする、文の扱い。起こす部分は input-wakes.test.ts で確かめる */
const viewOf = ({ awaited, currentOf }: ReturnType<ReturnType<typeof watch>["view"]>): ConversationView => ({
  currentOf,
  closed: (conversation) => (awaited(conversation) ? {} : { cause: "conversation_replaced" }),
  toldHeld: () => undefined,
  lost: () => false,
});

describe("切り替えの途中の文", () => {
  const planAt = (relayed: ReturnType<typeof watch>, at: number, one: MachineInput, states = [] as ReturnType<typeof phase>[]) =>
    planMessages([one], states, viewOf(relayed.view(at)));

  it("中継の会話が閉じてから待つ長さまでは、渡す前のまま待たせ、過ぎたら渡せなかったと返す", async () => {
    const relayed = watch();
    await relayed.update([notice("a", [])], [phase("a", "idle")], 0);
    await relayed.update([], [], 1_000);
    await relayed.update([], [], SWITCH_WAIT_MS);
    expect(planAt(relayed, SWITCH_WAIT_MS, input("a")).results).toEqual([]);
    expect(planAt(relayed, SWITCH_WAIT_MS, input("a", "claimed")).results).toMatchObject([{ state: "pending" }]);
    expect(planAt(relayed, SWITCH_WAIT_MS + 1_000, input("a")).results).toMatchObject([{ state: "failed", failure: "not_delivered" }]);
  });

  it("見分けの答えを待つ間は、待つ長さに数えない。答えないコンテナの部分を待った後も、渡せなかったことにしない", async () => {
    const JOB_MS = 600_000;
    const relayed = watch(JOB_MS);
    await relayed.update([notice("a", [])], [phase("a", "idle")], 0);
    await relayed.update([], [], JOB_MS);
    expect(planAt(relayed, 2 * JOB_MS, input("a")).results).toEqual([]);
    expect(planAt(relayed, 2 * JOB_MS + SWITCH_WAIT_MS, input("a")).results).toMatchObject([{ state: "failed", failure: "not_delivered" }]);
  });

  it("中継の外の会話が閉じたら、待たずに渡せなかったと返す", async () => {
    const relayed = watch();
    await relayed.update([notice("a")], [phase("a", "idle")], 0);
    await relayed.update([], [], 1_000);
    expect(planAt(relayed, 1_000, input("a")).results).toMatchObject([{ state: "failed" }]);
  });

  it("続けて切り替わっても、古い会話への文を今の会話へ渡す。次の切り替えの途中でも待たせる", async () => {
    const relayed = watch();
    await relayed.update([notice("b", ["a"])], [phase("b", "idle")], 0);
    await relayed.update([], [], 1_000);
    expect(planAt(relayed, 1_000, input("a")).results).toEqual([]);
    await relayed.update([notice("c", ["a", "b"], "2026-12-10T02:00:00Z")], [phase("c", "idle")], 2_000);
    expect(planAt(relayed, 2_000, input("a", "claimed"), [phase("c", "idle")]).place).toMatchObject([{ session_id: "c" }]);
  });

  describe("返事の要らない知らせ（#3601）", () => {
    const report = triageReportText([{ outcome: "answered", title: "見本", repository: "acme/web", issue: null, reason: null }])!;
    const told = (state: MachineInput["state"] = "pending", over: Partial<MachineInput> = {}): MachineInput => ({ ...input("a", state), input_id: "inp_0190a0b0-0000-7000-8000-000000000002", origin: "ask_conversation", answers: [report], ...over });
    const plan = (inputs: MachineInput[], states: ReturnType<typeof phase>[]) => planMessages(inputs, states, viewOf(watch().view(0)));

    it("会話が文を受け取れない間は、失敗にせず渡す前のまま待たせ、受け取れるようになったら渡す", () => {
      for (const states of [[], [phase("a", "closed")]]) {
        expect(plan([told()], states)).toEqual({ results: [], place: [] });
        expect(plan([told("claimed")], states)).toEqual({ results: [{ input_id: told().input_id, state: "pending" }], place: [] });
      }
      expect(plan([told()], [phase("a", "idle")]).results).toEqual([{ input_id: told().input_id, state: "claimed" }]);
      expect(plan([told("claimed")], [phase("a", "idle")]).place).toEqual([told("claimed")]);
    });

    it("対処を頼む文・人の文・別のセッションから届いた文は、今までどおり渡せなかったと返す", () => {
      for (const one of [told("pending", { answers: ["対処してください"] }), told("pending", { origin: undefined }), told("pending", { origin: "session_message" })]) {
        expect(plan([one], []).results).toEqual([{ input_id: one.input_id, state: "failed", failure: "not_delivered", cause: "conversation_replaced" }]);
      }
    });

    it("待っている知らせは、同じ会話の後の文を止めない", () => {
      expect(plan([told(), input("a")], []).results).toEqual([{ input_id: input("a").input_id, state: "failed", failure: "not_delivered", cause: "conversation_replaced" }]);
    });
  });

  describe("セッションのコンテナが止まっている間（#849）", () => {
    const at = (value: MessageState["phase"], id = "b") => ({ ...phase(id, value), container_id: SES });
    const to = (id: string, state?: MachineInput["state"]) => ({ ...input(id, state), container_id: SES });
    const DAY = 24 * 60 * 60 * 1000;

    it("何時間止まっていても渡す前のまま待たせ、再開した会話へ渡す。止まる前に切り替わった会話への文も渡す", async () => {
      const relayed = watch();
      await relayed.update([notice("a", [], undefined, SES)], [at("busy", "a")], 0);
      await relayed.update([notice("b", ["a"], undefined, SES)], [at("busy")], 1_000);
      await relayed.update([], [], 2_000);
      await relayed.update([], [], DAY);
      expect(planAt(relayed, DAY, to("b")).results).toEqual([]);
      expect(planAt(relayed, DAY, to("b", "claimed")).results).toEqual([{ input_id: to("b").input_id, state: "pending" }]);
      // 再開した中継は、前の会話とのつながりを持たずに始まる。文を待つ hook が始まるまでの間も、渡せなかったことにしない
      await relayed.update([notice("b", [], undefined, SES)], [], DAY + 1_000);
      expect(planAt(relayed, DAY + 1_000, to("b")).results).toEqual([]);
      await relayed.update([notice("b", [], undefined, SES)], [at("idle")], DAY + 2_000);
      for (const id of ["a", "b"]) expect(planAt(relayed, DAY + 2_000, to(id, "claimed"), [at("idle")]).place).toMatchObject([{ session_id: "b" }]);
    });

    it("同じコンテナで別の会話が始まっていれば、届いていないと返す", async () => {
      const relayed = watch();
      await relayed.update([notice("other", [], undefined, SES)], [at("idle", "other")], 0);
      expect(planAt(relayed, 0, to("a"), [at("idle", "other")]).results).toMatchObject([{ state: "failed", failure: "not_delivered" }]);
    });
  });
});
