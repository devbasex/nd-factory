import { describe, expect, it } from "vitest";
import type { ListRow } from "../src/app/operations.ts";
import { groupSessions, placementLabel, sessionKey, splitByState, stateAsOf, stateKindOf } from "../src/screens/local/group-sessions.ts";
import { machineNotices } from "../src/screens/local/machine-notices.ts";

// R2 の 3 段のまとめ方と、マシンの状態の文言（#399 の受け入れ条件 1・10・13）

type MachineRow = ListRow<"machines.list">;
type SessionRow = ListRow<"local_sessions.list">;

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201" as MachineRow["machine_id"];
const OTHER = "mch_01935b4e-7c2a-7d10-8f3e-00000000e202" as MachineRow["machine_id"];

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
  paused: false,
  runtime_outdated: false,
  min_runtime_version: "0.1.0",
  quota_state: "none",
  stored_bytes_30d: 0,
  max_stored_bytes: 1,
  lanes: null,
  enabled_team_ids: null,
  places: [],
  ...over,
});

const session = (over: Partial<SessionRow> = {}): SessionRow => ({
  machine_id: MACHINE,
  container_id: "host",
  place: { kind: "host", name: null },
  place_state: "online",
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
  ...over,
});

const inContainer = (id: string, name: string | null, over: Partial<SessionRow> = {}): SessionRow =>
  session({ container_id: id, place: { kind: "container", name }, place_state: "running", ...over });

const NONE: ReadonlyMap<string, string> = new Map();
const placesOf = (sessions: readonly SessionRow[], names = NONE, machines = [machine()]) => groupSessions(machines, sessions, names)[0]!.placements;
const idsOf = (sessions: readonly { row: SessionRow }[]) => sessions.map((s) => s.row.session_id);

describe("会話の状態", () => {
  const AT = "2026-01-02T12:00:00.000Z";
  const NOW = Date.parse(AT);
  const inState = (kind: NonNullable<SessionRow["state"]>["kind"], at = AT) => session({ session_id: kind, state: { kind, at } });

  it("返事待ち・作業中・待機中の順に並べ、状態の無い会話（前の版の nd ランタイムと、前の形の写し）と終わった会話を分ける", () => {
    const { state: _none, ...old } = session({ session_id: "old" });
    const rows = [inState("ended"), session({ session_id: "none" }), inState("waiting"), old as SessionRow, inState("working"), inState("asking")];
    const { live, unknown, ended } = splitByState(rows, (row) => row);
    expect([live, unknown, ended].map((part) => part.map((row) => row.session_id))).toEqual([["asking", "working", "waiting"], ["none", "old"], ["ended"]]);
  });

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

describe("groupSessions", () => {
  it("ホストと 2 つのコンテナのセッションを 3 つの置き場に分け、ホストを先に、ほかは名前の順に置く", () => {
    const places = placesOf([inContainer("b-222222", "beta", { session_id: "b" }), inContainer("a-111111", "alpha", { session_id: "a" }), session({ session_id: "h" })]);
    expect(places.map((p) => [p.containerId, p.kind])).toEqual([
      ["host", "host"],
      ["a-111111", "container"],
      ["b-222222", "container"],
    ]);
  });

  it("置き場の中は、オーガナイザーを先に、レーンを後に、それぞれ最後に受けた時刻の新しい順にする", () => {
    const [host] = placesOf([
      session({ session_id: "lane", role: "conductor", last_chunk_at: "2026-01-02T12:00:00.000Z" }),
      session({ session_id: "old", last_chunk_at: "2026-01-02T09:00:00.000Z" }),
      session({ session_id: "none", last_chunk_at: null }),
      session({ session_id: "new", last_chunk_at: "2026-01-02T11:00:00.000Z" }),
    ]);
    expect(idsOf(host!.sessions)).toEqual(["new", "old", "none", "lane"]);
    expect(host!.lastReceivedAt).toBe("2026-01-02T12:00:00.000Z");
  });

  it("別の置き場の同じ名前のラッパーは別の行になり、どの行もちょうど 1 つの置き場に入る。サブエージェントの会話は行にしない", () => {
    const rows = [
      session({ session_id: "x", name: "same" }),
      inContainer("a-111111", "alpha", { session_id: "x", name: "same" }),
      session({ session_id: "y", name: "same" }),
      session({ session_id: "x", agent_id: "a1b2c3d4e5f6a7b8c" }),
    ];
    const places = placesOf(rows);
    expect(places.map((p) => p.sessions.length)).toEqual([2, 1]);
    expect(places.flatMap((p) => p.sessions.map((s) => s.name))).toEqual(["same", "same", "same"]);
  });

  it("名前の無いラッパーは最後の人の発言を、それも無ければ起動の時刻を名前にする", () => {
    const spoken = session({ session_id: "spoken", name: "", last_chunk_at: "2026-01-02T12:00:00.000Z" });
    const silent = session({ session_id: "silent", name: "" });
    const [host] = placesOf([spoken, silent], new Map([[sessionKey(spoken), "テストを直して"]]));
    expect(host!.sessions.map((s) => [s.name, s.nameIsStartedAt, s.lastHuman])).toEqual([
      ["テストを直して", false, "テストを直して"],
      ["2026-01-02T00:00:00.000Z", true, null],
    ]);
  });

  it("マシンは名前の順にし、会話の行が無いマシンは置き場を持たない", () => {
    const groups = groupSessions([machine({ machine_id: OTHER, name: "z-pc" }), machine({ name: "a-pc" })], [session()], NONE);
    expect(groups.map((g) => [g.machine.name, g.placements.length])).toEqual([
      ["a-pc", 1],
      ["z-pc", 0],
    ]);
  });

  it("止まっているか消えたコンテナは、行かマシンの置き場の状態から止まったと分かる", () => {
    const stoppedByRow = inContainer("a-111111", "alpha", { place_state: "stopped" });
    const stoppedByMachine = inContainer("b-222222", null);
    const places = groupSessions(
      [machine({ places: [{ container_id: "b-222222", container_name: "beta", state: "removed", last_seen_at: "2026-01-02T00:00:00.000Z", removed_at: "2026-01-02T00:00:00.000Z" }] })],
      [stoppedByRow, stoppedByMachine],
      NONE,
    )[0]!.placements;
    expect(places.map((p) => [p.name, p.stopped])).toEqual([
      ["alpha", true],
      ["beta", true],
    ]);
  });

  it("置き場の無い行（古い形）はホストに入る", () => {
    const { place: _place, container_id: _id, ...old } = session();
    const places = placesOf([old as unknown as SessionRow]);
    expect(places.map((p) => [p.kind, p.sessions.length])).toEqual([["host", 1]]);
  });
});

describe("placementLabel", () => {
  it("ホストは「ホスト」の印を、コンテナは名前を返し、名前が無ければ ID の頭 12 字にする", () => {
    expect(placementLabel({ kind: "host" })).toEqual({ text: null, title: "" });
    expect(placementLabel({ kind: "container", id: "dev-1-a1b2c3", name: "dev-1" })).toEqual({ text: "dev-1", title: "dev-1-a1b2c3" });
    expect(placementLabel({ kind: "container", id: "dev-container-a1b2c3", name: null })).toEqual({ text: "dev-containe", title: "dev-container-a1b2c3" });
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

  it("レーンを受けられない理由を、1 つずつの文言にする。前の写しに項目が無ければ何も足さない", () => {
    const lanes = { repos: [{ repo: "acme/web", concurrency: null }], max_lanes: 2 };
    expect(keys({ lanes: { ...lanes, problems: [] } })).toEqual([]);
    expect(keys({ lanes: { ...lanes, problems: ["tmux_missing", "ndf_missing"] } })).toEqual([
      ["lanes", "local.notices.tmuxMissing", "warn"],
      ["lanes", "local.notices.ndfMissing", "warn"],
    ]);
    expect(keys({ lanes: undefined as never })).toEqual([]);
  });

  it("知らない値では何も足さない", () => {
    expect(keys({ collector_state: "paused_by_admin" as never, quota_state: "frozen" as never, state: "frozen" as never })).toEqual([]);
  });
});
