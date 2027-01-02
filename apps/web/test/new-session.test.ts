import { describe, expect, it } from "vitest";
import type { ListRow } from "../src/app/operations.ts";
import { knownRepository, machineChoices, type MachineAuth, repoSituation, suggestionFor, unregisteredRepos } from "../src/screens/local/new-session.ts";
import { containerKey } from "../src/screens/local/session-list.ts";
import { stopOf } from "./support/machine-stop.ts";

// 新しいセッションの判定（#627）。選べないマシンの理由・勧める作業・プロジェクトの候補

type MachineRow = ListRow<"machines.list">;
type ContainerRow = ListRow<"session_containers.list">;

const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const OTHER_TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a002";
const GB = 1024 ** 3;

const machine = (n: number, over: Partial<MachineRow> = {}): MachineRow => ({
  machine_id: `mch_01935b4e-7c2a-7d10-8f3e-00000000e20${n}` as MachineRow["machine_id"],
  name: `acme-pc-${n}`,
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
  free_memory_bytes: 4 * GB,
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

const container = (n: number, over: Partial<ContainerRow> = {}): ContainerRow => ({
  machine_id: "mch_01935b4e-7c2a-7d10-8f3e-00000000e201" as ContainerRow["machine_id"],
  session_id: `ses_01935b4e-7c2a-7d10-8f3e-00000000e40${n}` as ContainerRow["session_id"],
  project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000a101" as ContainerRow["project_id"],
  repository: "acme/web",
  branch: null,
  name: null,
  short_id: null,
  repository_facts: null,
  consultation: null,
  continued_run: null,
  dismissed_runs: [],
  dismissed_items: [],
  state: "running",
  step: null,
  problem: null,
  unsaved: null,
  created_at: "2026-01-02T23:00:00.000Z",
  updated_at: "2026-01-02T23:59:00.000Z",
  ...over,
});

const ready = (): MachineAuth => "ready";

describe("休ませた PC", () => {
  it("オフラインでも、休止中を理由に選べない PC として後に並べる（#1924）", () => {
    const rested = machine(1, { state: "offline", free_memory_bytes: 64 * GB, stop: stopOf() });
    expect(machineChoices([rested, machine(2)], TEAM, () => "ready").map((c) => [c.machine.name, c.block])).toEqual([["acme-pc-2", null], ["acme-pc-1", "resting"]]);
  });
});

describe("選べるマシン", () => {
  it("選べないマシンは理由を添え、選べるマシンの後に並べる", () => {
    const machines = [
      machine(1, { state: "offline" }),
      machine(2, { state: "pending" }),
      machine(3, { state: "suspended" }),
      machine(4, { paused: true }),
      machine(5, { runtime_outdated: true }),
      machine(6, { containers: null }),
      machine(7, { containers: "docker_unavailable" }),
      machine(8, { containers: "docker_too_old" }),
      machine(9, { enabled_team_ids: [OTHER_TEAM] }),
      // PC の予備タンクを確かめる前・満杯で止まった Docker を起こせなかった（disk-space.md の「予備タンク」）
      machine(10, { containers: "storage_reserving" }),
      machine(11, { containers: "docker_not_restarted" }),
    ];
    const blocks = Object.fromEntries(machineChoices(machines, TEAM, ready).map((c) => [c.machine.name, c.block]));
    expect(blocks).toEqual({
      "acme-pc-1": "offline",
      "acme-pc-2": "pending",
      "acme-pc-3": "suspended",
      "acme-pc-4": "paused",
      "acme-pc-5": "outdated",
      "acme-pc-6": "dockerUnknown",
      "acme-pc-7": "dockerUnavailable",
      "acme-pc-8": "dockerTooOld",
      "acme-pc-9": "teamOff",
      "acme-pc-10": "storageReserving",
      "acme-pc-11": "dockerNotRestarted",
    });
  });

  it("チームでの使用がオンで、動作環境がそろったマシンを、メモリの空きが多い順に勧める", () => {
    const machines = [machine(1, { free_memory_bytes: 2 * GB }), machine(2, { free_memory_bytes: null }), machine(3, { state: "offline", free_memory_bytes: 64 * GB }), machine(4, { free_memory_bytes: 16 * GB, enabled_team_ids: [TEAM] })];
    const choices = machineChoices(machines, TEAM, ready);
    expect(choices.map((c) => [c.machine.name, c.block])).toEqual([
      ["acme-pc-4", null],
      ["acme-pc-1", null],
      ["acme-pc-2", null],
      ["acme-pc-3", "offline"],
    ]);
  });
});

describe("NDF の認証とマシン", () => {
  const blockWith = (auth: MachineAuth, over: Partial<MachineRow> = {}) => machineChoices([machine(1, over)], TEAM, () => auth)[0]?.block;

  it("必須の認証がそろっていないか、読んでいる途中のマシンは選べない。読めなかったときは止めない", () => {
    expect((["ready", "missing", "reading", "unknown"] as const).map((auth) => blockWith(auth))).toEqual([null, "authMissing", "authReading", null]);
  });

  it("理由は、動作環境 → NDF の認証 → 使用するチームの順に 1 つだけ出す", () => {
    expect(blockWith("missing", { containers: "docker_unavailable" })).toBe("dockerUnavailable");
    expect(blockWith("missing", { enabled_team_ids: [OTHER_TEAM] })).toBe("authMissing");
  });
});

describe("前のセッションで分かったリポジトリの値", () => {
  it("ブランチはいちばん新しく始めたセッションの値を使い、設定は 1 つでもあると知らせていればあるとする", () => {
    const rows = [
      container(1, { created_at: "2026-01-01T00:00:00.000Z", repository_facts: { ndf: true, branches: ["old"] } }),
      container(2, { created_at: "2026-01-02T00:00:00.000Z", repository: "Acme/Web", repository_facts: { ndf: false, branches: ["main", "feature/login"] } }),
      container(3, { repository: "acme/api", repository_facts: { ndf: false, branches: ["api"] } }),
      container(4, { created_at: "2026-01-03T00:00:00.000Z" }),
    ];
    expect(knownRepository(rows, "acme/web")).toEqual({ ndf: true, branches: ["main", "feature/login"] });
    expect(knownRepository(rows, "acme/docs")).toEqual({ ndf: null, branches: [] });
  });
});

describe("リポジトリの状態と勧める作業", () => {
  const self = container(0, { state: "running" });
  const facts = { self, containers: [self], interrupted: new Set<string>(), ndf: true, openIssues: { mine: 3, unassigned: 0 } };

  it("6 つの状態のそれぞれで、勧める作業が変わる", () => {
    const cases = [
      repoSituation({ ...facts, ndf: false }),
      repoSituation({ ...facts, openIssues: { mine: 0, unassigned: 0 } }),
      repoSituation(facts),
      repoSituation({ ...facts, containers: [self, container(1, { state: "stopped" })] }),
      repoSituation({ ...facts, containers: [self, container(1, { state: "stopped" })], interrupted: new Set([containerKey(container(1))]) }),
      repoSituation({ ...facts, containers: [self, container(2, { state: "running" })] }),
    ];
    expect(cases.map((c) => c.kind)).toEqual(["ndfMissing", "noIssues", "openIssues", "stopped", "interrupted", "runningElsewhere"]);
    const found = cases.map((c) => suggestionFor(c));
    expect(found.map((f) => f?.suggestion.title)).toEqual([
      "local.start.suggest.ndfMissing.title",
      "local.start.suggest.noIssues.title",
      "local.start.suggest.openIssues.title",
      "local.start.suggest.stopped.title",
      "local.start.suggest.interrupted.title",
      "local.start.suggest.runningElsewhere.title",
    ]);
    // 文を入れるのは 3 つ。残りはほかのセッションへ移る
    expect(found.map((f) => Object.keys(f?.suggestion.action ?? {})[0])).toEqual(["prompt", "prompt", "prompt", "resume", "resume", "open"]);
  });

  it("本人の担当があればその開発を、無くて担当者のいない Issue があれば棚卸しを勧める（#2235）", () => {
    expect(repoSituation({ ...facts, openIssues: { mine: 2, unassigned: 5 } })).toEqual({ kind: "openIssues", count: 2, unassigned: 5 });
    const none = repoSituation({ ...facts, openIssues: { mine: 0, unassigned: 5 } });
    expect(none).toEqual({ kind: "unassigned", count: 5 });
    expect(suggestionFor(none)).toMatchObject({ suggestion: { action: { prompt: "local.start.suggest.unassigned.prompt" } }, params: { n: "5" } });
  });

  it("前のセッションから続けたセッションは、ほかのセッションの様子より先に続きを勧める。前のセッションの短いセッション ID が無ければ文書の名前で呼ぶ（#1162）", () => {
    const from = { session_id: container(1).session_id, name: "organizer-acme" };
    const containers = [self, container(1, { state: "stopped", short_id: 12 })];
    expect(repoSituation({ ...facts, self: { ...self, continue_from: from }, containers })).toEqual({ kind: "continued", label: "S12", name: "organizer-acme" });
    expect(repoSituation({ ...facts, self: { ...self, continue_from: from }, containers: null })).toEqual({ kind: "continued", label: "organizer-acme", name: "organizer-acme" });
    const found = suggestionFor({ kind: "continued", label: "S12", name: "organizer-acme" });
    expect([found?.suggestion.action, found?.params]).toEqual([{ prompt: "local.start.suggest.continued.prompt" }, { label: "S12", name: "organizer-acme" }]);
  });

  it("中断したキューがあると出すのは、勧めるセッションのものだけにする", () => {
    const containers = [self, container(1, { state: "stopped" }), container(2, { state: "stopped", updated_at: "2026-01-01T00:00:00.000Z" })];
    expect(repoSituation({ ...facts, containers, interrupted: new Set([containerKey(container(2))]) }).kind).toBe("stopped");
  });

  it("別のリポジトリのセッションは数えない。実行中は中断より先に勧める", () => {
    expect(repoSituation({ ...facts, containers: [self, container(1, { repository: "acme/api", state: "running" })] }).kind).toBe("openIssues");
    expect(repoSituation({ ...facts, containers: [self, container(1, { state: "stopped" }), container(2, { state: "running" })] }).kind).toBe("runningElsewhere");
  });

  it("判定できないときは、分からないとして勧めない", () => {
    expect(repoSituation({ ...facts, containers: null }).kind).toBe("unknown");
    expect(repoSituation({ ...facts, openIssues: null }).kind).toBe("unknown");
    expect(suggestionFor({ kind: "unknown" })).toBeNull();
    // NDF の設定の有無が分からなくても、Issue からは決める
    expect(repoSituation({ ...facts, ndf: null, openIssues: { mine: 0, unassigned: 0 } }).kind).toBe("noIssues");
  });
});

describe("サブの候補", () => {
  it("登録済みのリポジトリを、もう一度候補に出さない", () => {
    expect(unregisteredRepos(["acme/web", "acme/api", "acme/docs"], ["Acme/Web", "acme/docs"])).toEqual(["acme/api"]);
  });
});
