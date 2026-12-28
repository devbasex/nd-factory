import { SESSION_CONTAINERS_MAX } from "@nd-factory/contracts/rows/local";
import { describe, expect, it } from "vitest";
import type { ListRow } from "../src/app/operations.ts";
import type { MachineAuth } from "../src/screens/local/new-session.ts";
import { chosenOf, leftBehind, leftOn, moveChoices, movePhase, needsHandoff } from "../src/screens/local/session-move.ts";

// 別の PC で再開するときの判定（#2250。docs/nd-factory/session-move.md の「フロント」「始める前の確認」）。フロントの操作は e2e（session-move.spec.ts）で確かめる

type MachineRow = ListRow<"machines.list">;
type ContainerRow = ListRow<"session_containers.list">;

const machine = (id: string, over: Record<string, unknown> = {}) =>
  ({ machine_id: id, name: id, state: "online", paused: false, runtime_outdated: false, containers: "ready", enabled_team_ids: null, session_move: true, ...over }) as unknown as MachineRow;
const container = (over: Record<string, unknown> = {}) =>
  ({ machine_id: "a", session_id: "ses_1", state: "stopped", step: null, problem: null, updated_at: "2026-01-02T00:00:00.000Z", carry: { expires_at: "2026-01-05T00:00:00.000Z", recipients: ["b", "c"], omitted: 0 }, ...over }) as unknown as ContainerRow;

const choicesOf = ({ row = container(), machines = [machine("a"), machine("b")], containers = [], auth = "ready" as MachineAuth }: { row?: ContainerRow; machines?: MachineRow[]; containers?: ContainerRow[]; auth?: MachineAuth } = {}) =>
  moveChoices({ container: row, machines, containers: [row, ...containers], teamId: "team_a", authOf: () => auth });
const blockOfB = (given: Parameters<typeof choicesOf>[0]) => choicesOf(given).find((c) => c.machine.machine_id === "b")?.block;

describe("再開する PC の選択肢", () => {
  it("元の PC を先頭に、選べる PC・選べない PC の順で並べる", () => {
    const found = choicesOf({ machines: [machine("c", { state: "offline" }), machine("b"), machine("a")] });
    expect(found.map((c) => [c.machine.machine_id, c.isSource, c.block])).toEqual([["a", true, null], ["b", false, null], ["c", false, "offline"]]);
  });

  it.each<[string, Parameters<typeof choicesOf>[0]]>([
    ["所有PC が 1 台", { machines: [machine("a")] }],
    ["もう 1 台は登録が終わっていない", { machines: [machine("a"), machine("b", { state: "pending" })] }],
    ["動いている", { row: container({ state: "running" }) }],
    ["失敗している", { row: container({ state: "failed" }) }],
    ["移す準備の途中", { row: container({ moving_to: "b" }) }],
  ])("選ばせない: %s", (_name, given) => {
    expect(choicesOf(given)).toEqual([]);
  });

  const full = (session_id: string) => Array.from({ length: SESSION_CONTAINERS_MAX }, (_, i) => container({ machine_id: "b", session_id: i === 0 ? session_id : `ses_x${i}`, state: "moved" }));
  it.each<[string, Parameters<typeof choicesOf>[0], string | null]>([
    ["つながっていない", { machines: [machine("a"), machine("b", { state: "offline" })] }, "offline"],
    ["休止中", { machines: [machine("a"), machine("b", { paused: true })] }, "paused"],
    ["Docker が無い", { machines: [machine("a"), machine("b", { containers: "docker_unavailable" })] }, "dockerUnavailable"],
    ["使用するチームに入っていない", { machines: [machine("a"), machine("b", { enabled_team_ids: [] })] }, "teamOff"],
    ["認証が無い", { auth: "missing" }, "authMissing"],
    ["受け取れない nd ランタイム", { machines: [machine("a"), machine("b", { session_move: false })] }, "moveUnsupported"],
    ["前の版が端末に残した写し", { machines: [machine("a"), machine("b", { session_move: undefined })] }, "moveUnsupported"],
    ["セッションが 64 個", { containers: full("ses_x0") }, "sessionsFull"],
    ["64 個のうちに、このセッションの前の行がある", { containers: full("ses_1") }, null],
    ["コピーが無い", { row: container({ carry: undefined }) }, "carryMissing"],
    ["コピーの宛先でない", { row: container({ carry: { expires_at: "2026-01-05T00:00:00.000Z", recipients: ["c"], omitted: 0 } }) }, "carryNotForMachine"],
  ])("選べない理由: %s", (_name, given, expected) => {
    expect(blockOfB(given)).toBe(expected);
  });

  it("元の PC は、認証の不足とコピーの有無では止めない", () => {
    expect(choicesOf({ row: container({ carry: undefined }), auth: "missing" })[0]).toMatchObject({ isSource: true, block: null });
  });
});

describe("引継ぎ文書から始めるしかないか", () => {
  const OFFLINE = [machine("a", { state: "offline" }), machine("b")];
  it.each<[string, Parameters<typeof choicesOf>[0] & { row: ContainerRow }, boolean]>([
    ["元の PC が切れていて、コピーも無い", { row: container({ carry: undefined }), machines: OFFLINE }, true],
    ["コピーがある", { row: container(), machines: OFFLINE }, false],
    ["元の PC がつながっている", { row: container({ carry: undefined }) }, false],
    ["停止中でない", { row: container({ carry: undefined, state: "running" }), machines: OFFLINE }, false],
    ["ほかに所有PC が無い", { row: container({ carry: undefined }), machines: OFFLINE.slice(0, 1) }, false],
  ])("%s", (_name, given, expected) => {
    expect(needsHandoff(given.row, choicesOf(given))).toBe(expected);
  });
});

describe("選んでおく PC", () => {
  const chosen = (machines: MachineRow[], picked: string | null = null) => chosenOf(choicesOf({ machines }), picked)?.machine.machine_id;
  it("初めは元の PC で、切れていれば使える別の PC にする。使える PC が無ければ元の PC のままにする", () => {
    expect(chosen([machine("a"), machine("b")])).toBe("a");
    expect(chosen([machine("a", { state: "offline" }), machine("b")])).toBe("b");
    expect(chosen([machine("a", { state: "offline" }), machine("b", { paused: true })])).toBe("a");
    // つながっているが使えないだけなら、黙って別の PC へ移さない
    expect(chosen([machine("a", { containers: "docker_unavailable" }), machine("b")])).toBe("a");
  });
  it("人が選んだ PC を使い、使えなくなったら戻す", () => {
    expect(chosen([machine("a"), machine("b")], "b")).toBe("b");
    expect(chosen([machine("a"), machine("b", { state: "offline" })], "b")).toBe("a");
  });
});

describe("移している様子", () => {
  const target = (over: Record<string, unknown>) => container({ machine_id: "b", carry: undefined, ...over });
  it.each([["image", "receive"], ["container", "receive"], ["repository", "restore"], ["carry", "restore"], ["secrets", "restore"], ["claude", "wake"]])("移す先の段階 %s を %s と出す", (step, stage) => {
    expect(movePhase(container({ moving_to: "b" }), [target({ state: "resuming", step })])).toEqual({ kind: "moving", machineId: "b", stage, cancellable: true });
  });
  it("移す先の行がまだ読めていなければ、初めの段階にする", () => {
    expect(movePhase(container({ moving_to: "b" }), [])).toMatchObject({ kind: "moving", stage: "receive" });
  });
  it("元の行が移動済みになった後は取りやめられず、動いたら移した先を示す", () => {
    const moved = container({ state: "moved", moved_to: "b" });
    expect(movePhase(moved, [target({ state: "resuming", step: "claude" })])).toEqual({ kind: "moving", machineId: "b", stage: "wake", cancellable: false });
    expect(movePhase(moved, [target({ state: "running" })])).toMatchObject({ kind: "moved", machineId: "b" });
    expect(movePhase(moved, [])).toEqual({ kind: "moved", machineId: "b", target: null });
  });
  it("失敗は、元の行と同じ理由を持つ最後の移す先で出す。ほかの理由で止まったものは移した失敗にしない", () => {
    const problem = { code: "repo_not_writable", text: "" };
    const retired = (machine_id: string, updated_at: string) => target({ machine_id, state: "moved", moved_to: "a", problem, updated_at });
    const rows = [retired("b", "2026-01-02T00:00:00.000Z"), retired("c", "2026-01-03T00:00:00.000Z")];
    expect(movePhase(container({ problem }), rows)).toEqual({ kind: "failed", machineId: "c", code: "repo_not_writable" });
    expect(movePhase(container({ problem: { code: "restart_cancelled", text: "" } }), rows)).toBeNull();
    expect(movePhase(container(), rows)).toBeNull();
  });
  it("移ってきた会話は、動いてから止めた後まで、受け取ったコピーを出す。まだ起こしていない間は出さない", () => {
    const carried = { created_at: "2026-01-02T00:00:00.000Z", omitted: 3, receiving: true };
    const arrived = (over: Record<string, unknown>) => movePhase(target({ moved_from: "a", carried, ...over }), [container({ state: "moved", moved_to: "b" })]);
    for (const state of ["running", "stopping", "stopped"]) expect(arrived({ state })).toEqual({ kind: "arrived", machineId: "b", carried });
    expect(arrived({ state: "resuming" })).toBeNull();
    expect(arrived({ state: "running", carried: undefined })).toBeNull();
    // さらに別の PC へ移すときは、その段階を出す
    expect(arrived({ state: "stopped", moving_to: "c" })).toMatchObject({ kind: "moving", machineId: "c" });
  });
});

describe("元の PC に残る分", () => {
  const moved = (id: string, to: string, settled?: boolean, over: Record<string, unknown> = {}) => container({ machine_id: id, state: "moved", moved_to: to, carry: undefined, ...(settled === undefined ? {} : { carry_settled: settled }), ...over });
  const here = container({ machine_id: "c", state: "running", moved_from: "b" });
  // a → b → c と移し、d へ移しかけて取りやめた
  const containers = [moved("a", "b", true), moved("b", "c", false), here, moved("d", "c"), moved("a", "b", true, { session_id: "ses_2", state: "deleting" })];
  const ids = (rows: readonly ContainerRow[]) => rows.map((c) => [c.machine_id, c.session_id]);

  it("今のセッションから、移してきた元の PC の行だけを引く。取りやめた移す先と、元の行からは引かない", () => {
    expect(ids(leftBehind({ containers, followsMoves: true }, here))).toEqual([["a", "ses_1"], ["b", "ses_1"]]);
    expect(leftBehind({ containers, followsMoves: true }, containers[1]!)).toEqual([]);
  });

  it("PC ごとに、削除の途中を含めて並べる", () => {
    expect(ids(leftOn({ containers, followsMoves: true }, "a"))).toEqual([["a", "ses_1"], ["a", "ses_2"]]);
    expect(leftOn({ containers, followsMoves: true }, "d")).toEqual([]);
  });

  it("フィーチャートグルが Off の間は、写しに印が残っていても出さない", () => {
    expect([...leftOn({ containers, followsMoves: false }, "a"), ...leftBehind({ containers, followsMoves: false }, here)]).toEqual([]);
  });
});
