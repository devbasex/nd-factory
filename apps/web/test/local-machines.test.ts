import { describe, expect, it } from "vitest";
import type { ListRow } from "../src/app/operations.ts";
import { createTranslator, reasonKey } from "../src/i18n/translate.ts";
import { collectedPlaces, placementLabel, stateAsOf, stateKindOf } from "../src/screens/local/group-sessions.ts";
import { machineNotices } from "../src/screens/local/machine-notices.ts";
import { STOPPED_AT, stopOf } from "./support/machine-stop.ts";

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
  storage: null,
  reserve_missing: false,
  offline_reason: null,
  storage_alert: null,
  storage_silence: null,
  machine_concurrency: null,
  dev_container_input: false,
  input_images: false,
  input_cancel: false,
  editor_rename: false,
  pc_diagnosis: true,
  runtime_update: { available_version: null, supported: true, auto: true, state: null },
  paused: false,
  runtime_outdated: false,
  cloud_tokens: true, cloud_setup: true,
  handoff: true,
  session_move: true,
  secret_check: false,
  settings_backup: false,
  session_carry: true,
  min_runtime_version: "0.1.0",
  quota_state: "none",
  stored_bytes_30d: 0,
  max_stored_bytes: 1,
  enabled_team_ids: null,
  containers: "ready",
  free_memory_bytes: null,
  storage_unmeasured: false,
  node_switch_problem: null,
  own_service: null,
  malformed_asks: [],
  terminals: null,
  stop: { supported: true, quit_supported: true, reported: null, wanted: null },
  detach: { supported: false, progress: null },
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
    expect(keys({ storage_unmeasured: true })).toEqual([["storage", "local.notices.storageUnmeasured", "warn"]]);
    expect(keys({ storage_unmeasured: undefined as never })).toEqual([]);
    expect(keys({ node_switch_problem: "rolled_back" })).toEqual([["node", "local.notices.nodeSwitch.rolled_back", "warn"]]);
    expect(keys({ node_switch_problem: undefined as never })).toEqual([]);
  });

  it("起動の設定を自分で管理している PC には、替える先のパスか、置けない理由を出し、インストールし直す手順を添えない（#2202）", () => {
    const path = "/Users/acme/Library/Application Support/nd-runtime/node/current/bin/node";
    const node = (over: Partial<MachineRow>) => machineNotices(machine(over));
    expect(node({ node_switch_problem: "service_missing", own_service: { node_path: path } })).toEqual([{ kind: "node", key: "local.notices.ownService.switchPath", tone: "warn", values: { path } }]);
    for (const problem of ["fetch_failed", "digest_mismatch", "start_failed", "replace_failed", "rolled_back"] as const) {
      const notices = node({ node_switch_problem: problem, own_service: { node_path: null } });
      expect(notices.map((n) => [n.kind, n.steps, n.values])).toEqual([["node", undefined, undefined]]);
      expect(createTranslator("ja")(notices[0]!.key)).not.toContain("インストールし直し");
      expect(createTranslator("en")(notices[0]!.key)).not.toMatch(/reinstall/i);
    }
    // 同梱の Node.js で動いていれば何も出さない
    expect(node({ own_service: { node_path: null } })).toEqual([]);
    // 見分けない前の版と、前の写しでは、今の案内のまま
    for (const own_service of [null, undefined as never]) {
      expect(node({ node_switch_problem: "service_missing", own_service })).toEqual([{ kind: "node", key: "local.notices.nodeSwitch.service_missing", tone: "warn", steps: true }]);
    }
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

  it("休ませた・終了した PC では、オフラインと Docker・収集コンテナの停止を出さず、止めた時刻と戻し方を出す。ストレージの知らせは残す（#1924）", () => {
    for (const collector_state of ["not_running", "docker_unavailable"] as const) {
      const away = { state: "offline", collector_state, storage_unmeasured: true } as const;
      expect(keys(away).map(([kind]) => kind)).toEqual(["offline", "collector", "storage"]);
      for (const kind of ["rest", "quit"] as const) {
        const notices = machineNotices(machine({ ...away, stop: stopOf({ mark: { kind } }) }));
        expect(notices.map((n) => n.kind)).toEqual(["rest", "storage"]);
        expect(notices[0]).toMatchObject({ key: `local.notices.rest.${kind === "rest" ? "rested" : "quit"}`, tone: "note", values: { at: STOPPED_AT } });
      }
      // 戻している途中に止まったものは、異常として出す
      expect(keys({ ...away, stop: stopOf({ mark: { phase: "starting" } }) }).map(([kind]) => kind)).toEqual(["rest", "offline", "collector", "storage"]);
    }
  });

  it("休ませた PC で始める操作が断られた案内に、「戻す」と PC で打つコマンドの両方を、日本語と英語で出す（#1924）", () => {
    for (const [locale, button] of [["ja", "所有PC」で「戻す」"], ["en", '"Bring back" under "Your machines"']] as const) {
      const text = createTranslator(locale)(reasonKey("machine_stopped"));
      expect(text).toContain(button);
      expect(text).toContain("node nd-runtime.mjs start");
    }
  });

  it("知らない値では何も足さない", () => {
    expect(keys({ collector_state: "paused_by_admin" as never, quota_state: "frozen" as never, state: "frozen" as never })).toEqual([]);
  });
});
