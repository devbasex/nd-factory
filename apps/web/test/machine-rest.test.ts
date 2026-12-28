import { describe, expect, it } from "vitest";
import type { ListRow } from "../src/app/operations.ts";
import { gitWaits, isResting, lossesOf, refusesStart, restMinutes, restOf, restStepOf } from "../src/screens/local/machine-rest.ts";
import { RESTED_SESSION, stopOf } from "./support/machine-stop.ts";

// PC を休ませる・終了するの、様子と止める途中の進みの決め方（docs/nd-factory/pc-stop.md）

type Machine = ListRow<"machines.list">;
type Progress = Parameters<typeof lossesOf>[0];
const machine = (stop: unknown) => ({ state: "online", stop }) as unknown as Machine;
const AT = "2026-01-02T12:29:00.000Z";
const session = (over: Partial<Progress["sessions"][number]>): Progress["sessions"][number] => ({ session_id: RESTED_SESSION, step: "settle", git: null, commits: 0, ...over });
const progress = (...sessions: Progress["sessions"]): Progress => ({ sessions, failed: false });

describe("restOf", () => {
  it.each([
    ["休ませていない", { supported: true, quit_supported: true, reported: null, wanted: null }, null, false, false],
    ["前の版が端末に残した写し", undefined, null, false, false],
    ["PC がまだ受けていない休ませる指示", { supported: true, quit_supported: true, reported: null, wanted: { kind: "rest", force: false, at: AT } }, "asked", false, true],
    ["PC がまだ受けていない終了する指示", { supported: true, quit_supported: true, reported: null, wanted: { kind: "quit", force: false, at: AT } }, "askedQuit", false, true],
    ["止めている途中", stopOf({ mark: { phase: "stopping" } }), "stopping", true, true],
    ["休ませ終えた", stopOf(), "rested", true, true],
    ["終了した", stopOf({ mark: { kind: "quit" } }), "quit", true, true],
    ["PC がまだ受けていない戻す指示", stopOf({ wanted: { kind: "start", force: false, at: AT } }), "returning", true, true],
    ["戻している途中", stopOf({ mark: { phase: "starting" } }), "returning", false, false],
    ["操作せずに止まった後の再開", stopOf({ mark: { phase: "starting", from: "os" } }), null, false, false],
  ])("%s", (_name, stop, kind, resting, refuses) => {
    const at = machine(stop);
    expect([restOf(at)?.kind ?? null, isResting(at), refusesStart(at)]).toEqual([kind, resting, refuses]);
  });

  it("失敗は、新しい指示を PC がまだ受けていない間は前の操作のものなので出さない", () => {
    const failed = { sessions: [], failed: true };
    expect(restOf(machine(stopOf({ progress: failed })))).toMatchObject({ hasFailed: true });
    expect(restOf(machine(stopOf({ mark: { phase: "stopping" }, progress: failed, wanted: { kind: "rest", force: false, at: AT } })))).toMatchObject({ hasFailed: false, isHurried: false });
  });
});

describe("止める途中の進み", () => {
  it("段階と残りの見込みは、いちばん遅いセッションに合わせ、進むたびに減る", () => {
    const at = [progress(session({}), session({ step: "stop" })), progress(session({ step: "handoff" })), progress(session({ step: "push" })), progress(session({ step: "stop", git: "git push" })), progress(session({ step: "stop" })), progress()];
    expect(at.map((p) => [restStepOf(p), restMinutes(p)])).toEqual([["settle", 18], ["handoff", 15], ["push", 13], ["stop", 12], ["stop", 2], ["stop", 2]]);
    expect(at.map((p) => gitWaits(p).length)).toEqual([0, 0, 0, 1, 0, 0]);
  });

  it("失われうるものは、支度を終えていないセッションと、Git の書き込みが残るセッションから数える", () => {
    const settling = session({ commits: 2 });
    const handing = session({ step: "handoff", commits: null });
    const writing = session({ step: "stop", git: "git push", commits: null });
    expect(lossesOf(progress(settling, handing, writing))).toEqual({ unsettled: [settling, writing], handoffs: [settling, handing], commits: 2, uncounted: [handing] });
    expect(lossesOf(progress(session({ step: "stop", commits: null })))).toEqual({ unsettled: [], handoffs: [], commits: 0, uncounted: [] });
  });
});
