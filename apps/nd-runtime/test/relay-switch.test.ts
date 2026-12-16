import type { MachineInput, MessageState } from "@nd-factory/contracts/machine-endpoint";
import { describe, expect, it } from "vitest";
import { planMessages } from "../src/messages.ts";
import { createRelayedSessions, SWITCH_WAIT_MS } from "../src/relay-switch.ts";
import type { SessionNotice } from "../src/sessions.ts";

const notice = (sessionId: string, continues?: string[], startedAt = "2026-12-10T01:00:00Z"): SessionNotice => ({
  containerId: "c1",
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
    planMessages([one], states, { knows: () => true, ...relayed.view(at) });

  it("中継の会話が閉じてから待つ長さまでは、渡す前のまま待たせ、過ぎたら渡せなかったと返す", () => {
    const relayed = createRelayedSessions();
    relayed.update([notice("a", [])], [phase("a", "idle")], 0);
    relayed.update([], [], 1_000);
    relayed.update([], [], SWITCH_WAIT_MS);
    expect(planAt(relayed, SWITCH_WAIT_MS, input("a")).results).toEqual([]);
    expect(planAt(relayed, SWITCH_WAIT_MS, input("a", "claimed")).results).toMatchObject([{ state: "pending" }]);
    expect(planAt(relayed, SWITCH_WAIT_MS + 1_000, input("a")).results).toMatchObject([{ state: "failed" }]);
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
});
