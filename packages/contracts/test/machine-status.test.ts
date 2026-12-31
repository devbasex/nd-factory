import { describe, expect, it } from "vitest";
import { type MachineStatus, machineStatus, machineStatusRequest } from "../src/machine-status.ts";
import { AT, id } from "./fixtures/rows.ts";

// 「ステータス」パネルに届ける、測った値の形（docs/nd-factory/detail/machine-status.md の「測った値の形」）

const GB = 1024 ** 3;
const NONE = { ai: 0, processes: 0 };
type Session = NonNullable<MachineStatus["sessions"]>[number];
const session = {
  session_id: id("ses", 1),
  running: true,
  attached_containers: 1,
  roles: { organizer: { ai: 1, processes: 1 }, butler: { ai: 1, processes: 1 }, referee: { ai: 2, processes: 3 }, worker: { ai: 5, processes: 7 }, other: NONE },
  comparisons: [{ target: "judge", goal: 120, done: 20, arms: [{ arm: "fresh_rules", count: 20, failed: 0, stopped: false }] }],
  container_sizes: { work_bytes: 38 * GB, docker_bytes: 21 * GB, layer_bytes: GB, measured_at: AT },
  workspace_sizes: { worktrees: 7, worktree_bytes: 7 * GB, ndf_bytes: 3 * GB, sqlite_bytes: 2 * GB, measured_at: AT },
} as Session;
const status = {
  measured_at: AT,
  next_after_seconds: 10,
  cpu: { used_percent: 42.5, cores: 9 },
  memory: { available_bytes: 16 * GB, total_bytes: 36 * GB },
  swap: { used_bytes: 0, total_bytes: 0 },
  docker: { memory: { available_bytes: 14 * GB, total_bytes: 23 * GB }, swap: null },
  storage: { stage: "normal", free_bytes: 264 * GB, total_bytes: 460 * GB, measured_at: AT },
  other_containers: { nd_factory: 4, others: 5 },
  sessions: [session],
} satisfies MachineStatus;

const accepts = (value: unknown): boolean => machineStatus.safeParse(value).success;

describe("測った値の形", () => {
  it("軽い数値・重い数値・A/B テストの状況をまとめて運べる", () => {
    expect(machineStatus.parse(status)).toEqual(status);
  });

  it.each(["cpu", "memory", "swap", "storage", "other_containers", "sessions"])("%s を測れなければ null で運べ、省いた値は受けない", (name) => {
    expect(accepts({ ...status, [name]: null })).toBe(true);
    const { [name]: _missing, ...rest } = status as Record<string, unknown>;
    expect(accepts(rest)).toBe(false);
  });

  it("セッションの 1 つの欄を測れなくても、ほかの値を運べる", () => {
    const partial = { ...session, roles: null, container_sizes: null, workspace_sizes: { ...session.workspace_sizes, ndf_bytes: null } };
    expect(accepts({ ...status, sessions: [partial] })).toBe(true);
  });

  it("止まっているセッションと、状況を知らせない版の NDF では、測らない欄を省ける", () => {
    expect(accepts({ ...status, sessions: [{ session_id: session.session_id, running: false, attached_containers: 0 }] })).toBe(true);
  });

  it("載せなかったセッションの数を運べる。全部を載せたら省き、0 は受けない", () => {
    expect(accepts({ ...status, sessions_remaining: 2 })).toBe(true);
    expect(accepts({ ...status, sessions_remaining: 0 })).toBe(false);
  });

  it("セッションの名前・パス・引数を載せた値は受けない", () => {
    expect(accepts({ ...status, sessions: [{ ...session, name: "見本" }] })).toBe(false);
    expect(accepts({ ...status, sessions: [{ ...session, comparisons: [{ target: "judge", goal: null, done: 0, arms: [{ arm: "/work/web", count: 0, failed: 0, stopped: false }] }] }] })).toBe(false);
  });

  it("頼みは測ることだけで、場所やコマンドを受けない", () => {
    expect(machineStatusRequest.safeParse({ op: "measure" }).success).toBe(true);
    expect(machineStatusRequest.safeParse({ op: "measure", path: "/work" }).success).toBe(false);
  });
});
