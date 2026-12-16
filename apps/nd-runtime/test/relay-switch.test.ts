import type { MachineInput, MessageState } from "@nd-factory/contracts/machine-endpoint";
import { describe, expect, it } from "vitest";
import { planMessages } from "../src/messages.ts";
import { createRelayedSessions, SWITCH_WAIT_MS } from "../src/relay-switch.ts";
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

describe("切り替えの途中の文", () => {
  const planAt = (relayed: ReturnType<typeof createRelayedSessions>, at: number, one: MachineInput, states = [] as ReturnType<typeof phase>[]) =>
    planMessages([one], states, { ...relayed.view(at), lost: () => false });

  it("中継の会話が閉じてから待つ長さまでは、渡す前のまま待たせ、過ぎたら渡せなかったと返す", () => {
    const relayed = createRelayedSessions();
    relayed.update([notice("a", [])], [phase("a", "idle")], 0);
    relayed.update([], [], 1_000);
    relayed.update([], [], SWITCH_WAIT_MS);
    expect(planAt(relayed, SWITCH_WAIT_MS, input("a")).results).toEqual([]);
    expect(planAt(relayed, SWITCH_WAIT_MS, input("a", "claimed")).results).toMatchObject([{ state: "pending" }]);
    expect(planAt(relayed, SWITCH_WAIT_MS + 1_000, input("a")).results).toMatchObject([{ state: "failed", failure: "not_delivered" }]);
  });

  it("中継の外の会話が閉じたら、待たずに渡せなかったと返す", () => {
    const relayed = createRelayedSessions();
    relayed.update([notice("a")], [phase("a", "idle")], 0);
    relayed.update([], [], 1_000);
    expect(planAt(relayed, 1_000, input("a")).results).toMatchObject([{ state: "failed" }]);
  });

  it("続けて切り替わっても、古い会話への文を今の会話へ渡す。次の切り替えの途中でも待たせる", () => {
    const relayed = createRelayedSessions();
    relayed.update([notice("b", ["a"])], [phase("b", "idle")], 0);
    relayed.update([], [], 1_000);
    expect(planAt(relayed, 1_000, input("a")).results).toEqual([]);
    relayed.update([notice("c", ["a", "b"], "2026-12-10T02:00:00Z")], [phase("c", "idle")], 2_000);
    expect(planAt(relayed, 2_000, input("a", "claimed"), [phase("c", "idle")]).place).toMatchObject([{ session_id: "c" }]);
  });

  describe("セッションのコンテナが止まっている間（#849）", () => {
    const at = (value: MessageState["phase"], id = "b") => ({ ...phase(id, value), container_id: SES });
    const to = (id: string, state?: MachineInput["state"]) => ({ ...input(id, state), container_id: SES });
    const DAY = 24 * 60 * 60 * 1000;

    it("何時間止まっていても渡す前のまま待たせ、再開した会話へ渡す。止まる前に切り替わった会話への文も渡す", () => {
      const relayed = createRelayedSessions();
      relayed.update([notice("a", [], undefined, SES)], [at("busy", "a")], 0);
      relayed.update([notice("b", ["a"], undefined, SES)], [at("busy")], 1_000);
      relayed.update([], [], 2_000);
      relayed.update([], [], DAY);
      expect(planAt(relayed, DAY, to("b")).results).toEqual([]);
      expect(planAt(relayed, DAY, to("b", "claimed")).results).toEqual([{ input_id: to("b").input_id, state: "pending" }]);
      // 再開した中継は、前の会話とのつながりを持たずに始まる。文を待つ hook が始まるまでの間も、渡せなかったことにしない
      relayed.update([notice("b", [], undefined, SES)], [], DAY + 1_000);
      expect(planAt(relayed, DAY + 1_000, to("b")).results).toEqual([]);
      relayed.update([notice("b", [], undefined, SES)], [at("idle")], DAY + 2_000);
      for (const id of ["a", "b"]) expect(planAt(relayed, DAY + 2_000, to(id, "claimed"), [at("idle")]).place).toMatchObject([{ session_id: "b" }]);
    });

    it("同じコンテナで別の会話が始まっていれば、届いていないと返す", () => {
      const relayed = createRelayedSessions();
      relayed.update([notice("other", [], undefined, SES)], [at("idle", "other")], 0);
      expect(planAt(relayed, 0, to("a"), [at("idle", "other")]).results).toMatchObject([{ state: "failed", failure: "not_delivered" }]);
    });
  });
});
