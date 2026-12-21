import { describe, expect, it } from "vitest";
import type { ListRow } from "../src/app/operations.ts";
import { collectedPlaces, placementLabel, stateAsOf, stateKindOf } from "../src/screens/local/group-sessions.ts";
import { machineNotices } from "../src/screens/local/machine-notices.ts";
import { lostOnForce, minutesLeft, restedSessions, restOf, stopStepOf } from "../src/screens/local/machine-rest.ts";

// 集めている置き場のまとめ方と、会話の状態の時刻と、マシンの状態の文言（#399 の受け入れ条件 1・10・13）

type MachineRow = ListRow<"machines.list">;
type SessionRow = ListRow<"local_sessions.list">;

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201" as MachineRow["machine_id"];

const machine = (over: Partial<MachineRow> = {}): MachineRow => ({
  machine_id: MACHINE,
  name: "acme-pc",
  state: "online",
  last_heartbeat_at: "2026-01-02T23:59:00.000Z",
  key_storage: "secure_enclave",
  collector_state: "running",
  suspended_reason: null,
  runtime_version: "0.1.0",
  clock_skew_seconds: 0,
  response_unverified_at: null,
  container_concurrency: null,
  machine_concurrency: null,
  dev_container_input: false,
  input_images: false,
  runtime_update: { available_version: null, supported: true, auto: true, state: null },
  stop: { supported: true, mark: null, progress: null, wanted: null },
  paused: false,
  runtime_outdated: false,
  cloud_tokens: true,
  handoff: true,
  min_runtime_version: "0.1.0",
  quota_state: "none",
  stored_bytes_30d: 0,
  max_stored_bytes: 1,
  enabled_team_ids: null,
  containers: "ready",
  free_memory_bytes: null,
  places: [],
  ...over,
});

const session = (over: Partial<SessionRow> = {}): SessionRow => ({
  machine_id: MACHINE,
  container_id: "dev-0",
  place: { name: "dev-0" },
  place_state: "running",
  session_id: "s-1",
  agent_id: null,
  parent_file_id: null,
  tool_use_id: null,
  name: "acme-organizer",
  role: "organizer",
  started_at: "2026-01-02T00:00:00.000Z",
  last_chunk_at: "2026-01-02T10:00:00.000Z",
  status: null,
  status_received_at: null,
  open_questions: [],
  state: null,
  continues: null,
  ndf_version: null,
  commands: null,
  ...over,
});

const inContainer = (id: string, name: string | null, over: Partial<SessionRow> = {}): SessionRow =>
  session({ container_id: id, place: { name }, place_state: "running", ...over });

const placesOf = (sessions: readonly SessionRow[], over: Partial<MachineRow> = {}) => collectedPlaces(machine(over), sessions);

describe("会話の状態", () => {
  const AT = "2026-01-02T12:00:00.000Z";
  const NOW = Date.parse(AT);
  const inState = (kind: NonNullable<SessionRow["state"]>["kind"], at = AT) => session({ session_id: kind, state: { kind, at } });

  it("マシンとつながらない間と一時停止の間は、最後の状態を変えずに、確かめた時刻を添える", () => {
    for (const kind of ["asking", "working", "waiting"] as const) {
      for (const over of [{ state: "offline" }, { paused: true }] as const) {
        expect(stateAsOf(machine(over), inState(kind), NOW + 86_400_000)).toBe(AT);
        expect(stateKindOf(inState(kind))).toBe(kind);
      }
      expect(stateAsOf(machine(), inState(kind), NOW + 70_000)).toBeNull();
    }
    // つながっていても、開発コンテナの分だけを確かめられないとき
    expect(stateAsOf(machine(), inState("working"), NOW + 600_000)).toBe(AT);
    expect(stateAsOf(machine(), inState("ended"), NOW + 600_000)).toBeNull();
    expect(stateAsOf(machine({ state: "offline" }), session(), NOW)).toBeNull();
  });
});

describe("collectedPlaces", () => {
  it("3 つのコンテナのセッションを 3 つの置き場に分け、名前の順に置く", () => {
    const places = placesOf([inContainer("b-222222", "beta", { session_id: "b" }), inContainer("a-111111", "alpha", { session_id: "a" }), session({ session_id: "h" })]);
    expect(places.map((p) => p.containerId)).toEqual(["a-111111", "b-222222", "dev-0"]);
  });

  it("別の置き場の同じ名前のラッパーは別の行になり、どの行もちょうど 1 つの置き場に入る。サブエージェントの会話は行にしない", () => {
    const rows = [
      session({ session_id: "x", name: "same" }),
      inContainer("a-111111", "alpha", { session_id: "x", name: "same" }),
      session({ session_id: "y", name: "same" }),
      session({ session_id: "x", agent_id: "a1b2c3d4e5f6a7b8c" }),
    ];
    const places = placesOf(rows);
    expect(places.map((p) => p.sessions.length)).toEqual([1, 2]);
    expect(places.flatMap((p) => p.sessions.map((s) => s.name))).toEqual(["same", "same", "same"]);
  });

  it("止まっているか消えたコンテナは、行かマシンの置き場の状態から止まったと分かる", () => {
    const stoppedByRow = inContainer("a-111111", "alpha", { place_state: "stopped" });
    const stoppedByMachine = inContainer("b-222222", null);
    const places = placesOf([stoppedByRow, stoppedByMachine], {
      places: [{ container_id: "b-222222", container_name: "beta", state: "removed", last_seen_at: "2026-01-02T00:00:00.000Z", removed_at: "2026-01-02T00:00:00.000Z" }],
    });
    expect(places.map((p) => [p.name, p.stopped])).toEqual([
      ["alpha", true],
      ["beta", true],
    ]);
  });
});

describe("placementLabel", () => {
  it("コンテナの名前を返し、名前が無ければ ID の頭 12 字にする", () => {
    expect(placementLabel("dev-1-a1b2c3", "dev-1")).toBe("dev-1");
    expect(placementLabel("dev-container-a1b2c3", null)).toBe("dev-containe");
  });
});

describe("machineNotices", () => {
  const keys = (over: Partial<MachineRow>) => machineNotices(machine(over)).map((n) => [n.kind, n.key, n.tone]);

  it("状態の問題が無ければ何も出さない", () => {
    expect(keys({})).toEqual([]);
    expect(keys({ collector_state: "not_used" })).toEqual([]);
    expect(keys({ collector_state: null })).toEqual([]);
  });

  it("つながっていない・一時停止・量の上限・版・収集コンテナの文言を返す", () => {
    expect(keys({ state: "offline" })).toEqual([["offline", "local.notices.offline", "note"]]);
    expect(machineNotices(machine({ state: "offline" }))[0]!.values).toEqual({ at: "2026-01-02T23:59:00.000Z" });
    expect(keys({ state: "offline", last_heartbeat_at: null })).toEqual([["offline", "local.notices.offlineNever", "note"]]);
    expect(keys({ paused: true })).toEqual([["paused", "local.notices.paused", "note"]]);
    expect(keys({ quota_state: "storage_full" })).toEqual([["quota", "local.notices.quota", "warn"]]);
    expect(keys({ quota_state: "requests_limited" })).toEqual([["quota", "local.notices.quota", "warn"]]);
    expect(keys({ runtime_outdated: true, min_runtime_version: "0.2.0" })).toEqual([["outdated", "local.notices.outdated", "warn"]]);
    expect(machineNotices(machine({ runtime_outdated: true, min_runtime_version: "0.2.0" }))[0]!.values).toEqual({ version: "0.2.0" });
    expect(keys({ response_unverified_at: "2026-01-02T00:00:00.000Z" })).toEqual([["unverified", "local.notices.responseUnverified", "warn"]]);
    expect(keys({ response_unverified_at: undefined as never })).toEqual([]);
    expect(keys({ collector_state: "not_running" })).toEqual([["collector", "local.notices.collectorNotRunning", "warn"]]);
    expect(keys({ collector_state: "docker_unavailable" })).toEqual([["collector", "local.notices.dockerUnavailable", "warn"]]);
  });

  it("重なれば、版を先に、つながっていないを次に、続けて一時停止・量の上限・収集コンテナの順に返す", () => {
    expect(keys({ state: "offline", paused: true, quota_state: "storage_full", runtime_outdated: true, collector_state: "not_running" }).map(([kind]) => kind)).toEqual([
      "outdated",
      "offline",
      "paused",
      "quota",
      "collector",
    ]);
  });

  it("利用者が休ませている間は、つながっていない・一時停止・収集コンテナ・Docker の知らせを出さず、休止中と止めた時刻を出す（#1769）", () => {
    const mark: NonNullable<MachineRow["stop"]["mark"]> = { kind: "rest", generation: 2, stopped_at: "2026-01-02T12:30:00.000Z", from: "front", sessions: [], phase: "stopped", left: [] };
    const rested: Partial<MachineRow> & { stop: MachineRow["stop"] } = { state: "offline", paused: true, collector_state: "docker_unavailable", stop: { supported: true, mark, progress: null, wanted: null } };
    expect(keys(rested)).toEqual([["rested", "local.notices.rested", "note"]]);
    expect(machineNotices(machine(rested))[0]!.values).toEqual({ at: "2026-01-02T12:30:00.000Z" });
    // 止めている途中も知らせを止め、量の上限と版の食い違いは出し続ける
    expect(keys({ ...rested, quota_state: "storage_full", runtime_outdated: true, stop: { ...rested.stop, mark: { ...mark, phase: "stopping" } } }).map(([kind]) => kind)).toEqual(["outdated", "resting", "quota"]);
    // 戻している途中と、PC がまだ受けていない間は、ふだんどおりに知らせる
    expect(keys({ ...rested, stop: { ...rested.stop, mark: { ...mark, phase: "starting" } } }).map(([kind]) => kind)).toEqual(["offline", "paused", "collector"]);
    expect(keys({ state: "offline", stop: { supported: true, mark: null, progress: null, wanted: "rest" } }).map(([kind]) => kind)).toEqual(["offline"]);
    // 前の版が端末に置いた写しには stop が無い
    expect(keys({ state: "offline", stop: undefined as never }).map(([kind]) => kind)).toEqual(["offline"]);
  });

  it("知らない値では何も足さない", () => {
    expect(keys({ collector_state: "paused_by_admin" as never, quota_state: "frozen" as never, state: "frozen" as never })).toEqual([]);
  });
});

describe("休ませる流れ（#1769）", () => {
  const A = "ses_01935b4e-7c2a-7d10-8f3e-0000000000a1";
  const B = "ses_01935b4e-7c2a-7d10-8f3e-0000000000b1";
  const mark = { kind: "rest", generation: 2, stopped_at: "2026-01-02T12:30:00.000Z", from: "front", sessions: [A], phase: "stopped", left: [] } as const;
  const stop = (over: object): MachineRow["stop"] => ({ supported: true, mark: null, progress: null, wanted: null, ...over }) as MachineRow["stop"];
  const phaseOf = (over: object) => restOf(machine({ stop: stop(over) })).phase;

  it("押してから戻すまでの段を、指示と印から決める", () => {
    expect(phaseOf({})).toBe("running");
    expect(phaseOf({ wanted: "rest" })).toBe("asking");
    expect(phaseOf({ mark: { ...mark, phase: "stopping" } })).toBe("stopping");
    // 止めている途中に今すぐ止めるを押しても、止めている途中のまま
    expect(phaseOf({ wanted: "rest", mark: { ...mark, phase: "stopping" } })).toBe("stopping");
    expect(phaseOf({ mark })).toBe("rested");
    expect(phaseOf({ wanted: "start", mark })).toBe("starting");
    expect(phaseOf({ mark: { ...mark, phase: "starting" } })).toBe("starting");
    expect(restOf(machine({ stop: undefined as never })).phase).toBe("running");
  });

  it("休ませ終えた間だけ、止めたセッションを返す", () => {
    expect([...restedSessions(machine({ stop: stop({ mark }) }))]).toEqual([A]);
    expect([...restedSessions(machine({ stop: stop({ mark: { ...mark, phase: "starting" } }) }))]).toEqual([]);
  });

  it("段は一番遅れたセッションに合わせ、残りの見込みは残っている段の上限の和で出す", () => {
    expect([stopStepOf(null), minutesLeft(null)]).toEqual([2, 17]);
    const progress = (sessions: object[]) => ({ sessions, failed: false }) as NonNullable<MachineRow["stop"]["progress"]>;
    const pushing = progress([{ session_id: A, step: "push", git: null, commits: 2 }, { session_id: B, step: "stop", git: "git push", commits: null }]);
    expect([stopStepOf(pushing), minutesLeft(pushing)]).toEqual([4, 12]);
    const done = progress([{ session_id: A, step: "stop", git: null, commits: null }]);
    expect([stopStepOf(done), minutesLeft(done)]).toEqual([5, 1]);
    expect(stopStepOf(progress([]))).toBe(5);
    const settling = progress([{ session_id: A, step: "settle", git: null, commits: 3 }, { session_id: B, step: "stop", git: "git push", commits: null }]);
    expect(lostOnForce(settling)).toEqual({ unsettled: [A], git: [{ sessionId: B, command: "git push" }], commits: 3 });
  });
});
