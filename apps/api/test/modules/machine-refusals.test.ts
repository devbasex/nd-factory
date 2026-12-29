import { describe, expect, it } from "vitest";
import { createRefusalCounts, type Refusal } from "../../src/modules/machines/refusals.ts";
import { MCH, NOW, OWNER } from "./machine-harness.ts";

// 照合を通った後に断った要求を、件数にまとめる決まり（どの行を書くか）

const refusal = (over: Partial<Refusal> = {}): Refusal => ({ userId: OWNER, machineId: MCH, operation: "machine.heartbeats.create", status: 429, reasons: ["request_limit"], requestId: "req-1", at: new Date(NOW).toISOString(), ...over });

function recorder() {
  const counts = createRefusalCounts();
  const rows: { requestId: string; count: number }[] = [];
  const state = { writable: true };
  const refuse = (nowMs: number, over: Partial<Refusal> = {}) =>
    counts.record(refusal(over), nowMs, async (first, count) => {
      if (state.writable) rows.push({ requestId: first.requestId, count });
      return state.writable;
    });
  return { rows, state, refuse };
}

describe("createRefusalCounts", () => {
  it("初めの 1 件をすぐ書き、続く分は 1 分後の 1 行に、最初の要求と件数でまとめる", async () => {
    const { rows, refuse } = recorder();
    await refuse(NOW, { requestId: "a" });
    await refuse(NOW + 1, { requestId: "b" });
    await refuse(NOW + 59_999, { requestId: "c" });
    expect(rows).toEqual([{ requestId: "a", count: 1 }]);
    await refuse(NOW + 60_000, { requestId: "d" });
    expect(rows).toEqual([{ requestId: "a", count: 1 }, { requestId: "b", count: 3 }]);
  });

  it.each([
    ["マシン", { machineId: "mch_01890a5d-ac96-774b-bcce-000000000002" }],
    ["操作", { operation: null }],
    ["状態", { status: 400 }],
    ["理由", { reasons: ["storage_limit"] }],
  ] satisfies [string, Partial<Refusal>][])("%sの違う要求は、1 行に混ぜずにすぐ書く", async (_what, over) => {
    const { rows, refuse } = recorder();
    await refuse(NOW);
    await refuse(NOW + 1, { ...over, requestId: "other" });
    expect(rows).toEqual([{ requestId: "req-1", count: 1 }, { requestId: "other", count: 1 }]);
  });

  it("書けなかった分は失わず、次に断ったときの行に数える", async () => {
    const { rows, state, refuse } = recorder();
    state.writable = false;
    await refuse(NOW, { requestId: "a" });
    state.writable = true;
    await refuse(NOW + 1, { requestId: "b" });
    expect(rows).toEqual([{ requestId: "a", count: 2 }]);
  });
});
