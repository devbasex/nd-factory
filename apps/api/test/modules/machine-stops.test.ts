import type { MachineRow, MachineStopMark, MachineStopOrder } from "@nd-factory/contracts/rows/local";
import { describe, expect, it } from "vitest";
import { bodyOf, heartbeatBody, machineRowNow, newEnv, register, send, serverNonceOf } from "./machine-harness.ts";

// PC を休ませる・戻す指示の受け渡し（#1769。docs/nd-factory/pc-stop.md）。指示を作る操作はまだ無いので、マシンの行に指示を置いて、ハートビートを通す。表は偽

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const REST: MachineStopOrder = { kind: "rest", order_id: "0193a000-0000-7000-8000-000000000001", force: false };
const OTHER_ORDER = "0193a000-0000-7000-8000-000000000002";
const AT = "2026-12-11T03:00:00.000Z";

const mark = (over: Partial<MachineStopMark> = {}): MachineStopMark => ({ kind: "rest", generation: 7, stopped_at: AT, from: "front", sessions: [SES], phase: "stopped", left: [], ...over });

/** 指示を置いた、つないでいる PC */
async function connected(machine: Partial<MachineRow> = {}) {
  const e = await newEnv({ machine });
  let { token, nonce } = await register(e);
  const heartbeat = async (over: Record<string, unknown> = {}) => {
    const response = await send(e, { body: heartbeatBody(over), token, nonce });
    expect(response.statusCode).toBe(200);
    nonce = serverNonceOf(response) || nonce;
    const replied = bodyOf(response);
    if (typeof replied["token"] === "string") token = replied["token"];
    return replied;
  };
  return { heartbeat, row: () => machineRowNow(e) };
}

describe("指示の受け渡し", () => {
  it("PC が受けたと返すまで毎回渡し、返したら行から消す", async () => {
    const at = await connected({ stop_wanted: { order: REST, at: AT } });
    expect((await at.heartbeat())["stop_wanted"]).toEqual(REST);
    // 前の指示を受けた知らせでは消さない
    expect((await at.heartbeat({ stop_taken: OTHER_ORDER }))["stop_wanted"]).toEqual(REST);
    expect(await at.heartbeat({ stop: mark({ phase: "stopping" }), stop_taken: REST.order_id })).not.toHaveProperty("stop_wanted");
    expect(at.row()).not.toHaveProperty("stop_wanted");
    expect(await at.heartbeat({ stop: mark() })).not.toHaveProperty("stop_wanted");
  });

  it("戻す指示は、押したときに見えていた印の世代を付けて渡す", async () => {
    const start: MachineStopOrder = { kind: "start", order_id: OTHER_ORDER, generation: 7 };
    const at = await connected({ stop_wanted: { order: start, at: AT } });
    expect((await at.heartbeat({ stop: mark() }))["stop_wanted"]).toEqual(start);
  });

  it("指示が無ければ、応答に載せない", async () => {
    const at = await connected();
    expect(await at.heartbeat()).not.toHaveProperty("stop_wanted");
  });
});

describe("印の写し", () => {
  it("止める途中の進みと並べて行に置き、進みの無い回で進みを消し、印の無い回で写しを消す", async () => {
    const at = await connected();
    const stopping = mark({ phase: "stopping" });
    const progress = { sessions: [{ session_id: SES, step: "push", git: "git push", commits: 2 }], failed: false };
    await at.heartbeat({ stop: stopping, stop_progress: progress });
    expect(at.row()).toMatchObject({ stop: { mark: stopping, progress, received_at: expect.any(String) } });
    await at.heartbeat({ stop: mark() });
    expect(at.row()).toMatchObject({ stop: { mark: mark(), progress: null } });
    await at.heartbeat();
    expect(at.row()).not.toHaveProperty("stop");
  });
});
