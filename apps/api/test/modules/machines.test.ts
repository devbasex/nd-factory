import { dateVersion } from "@nd-factory/contracts/version";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { connectionCodec, machineCodec, machineCountCodec, type MachineRow } from "@nd-factory/contracts/rows/local";
import { machineToken } from "@nd-factory/contracts/tokens";
import type { Principal } from "@nd-factory/core/auth";
import { createClock } from "@nd-factory/core/clock";
import { dispatch, type DispatchDeps, type DispatchResult, type OperationCall } from "@nd-factory/core/dispatch";
import { createLogger } from "@nd-factory/core/log";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createMachineHandlers, machineTargetOf, type MachineDeps } from "../../src/modules/machines/index.ts";
import { makeInstallation } from "../../../../packages/core/test/fakes/response-keys.ts";
import { localLimitsOf, machineView } from "../../src/modules/machines/limits.ts";
import { compareVersions } from "../../src/modules/machines/version.ts";
import { fakeTable, type FakeTable } from "../../../../packages/core/test/fakes/table.ts";
import { fakeConnections } from "./machine-harness.ts";

// DynamoDB には触れない。表は偽の表（packages/core/test/fakes/table.ts）、主体は振り分けへ渡す値で決める。
// 4 つの操作を、本物の操作の表と振り分け（認可・冪等の鍵・確定）を通して確かめる

const NOW = Date.parse("2026-12-11T03:04:05.000Z");
const id = <K extends string>(kind: K, n: number) => `${kind}_01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}` as `${K}_${string}`;

const OWNER = id("usr", 1);
const OTHER = id("usr", 2);
const DELEGATION = id("dlg", 30);
const BOUND_AT = "2026-12-11T03:00:00.000Z";
const FINGERPRINT = "SHA256:acme-fingerprint-0123456789abcdef";
const API_URL = "https://api.example.com";

const subOf = (userId: string) => `acme-sub-${userId.slice(-4)}`;
const human = (userId: typeof OWNER): Principal => ({ kind: "human", userId, cognitoSub: subOf(userId), sessionId: "acme-jti-1", boundAuthTime: BOUND_AT, authTime: Date.parse(BOUND_AT) / 1000 });
const delegation = (userId: typeof OWNER, scope: { projectIds: `prj_${string}`[]; localMachines?: boolean }): Principal => ({
  kind: "delegation",
  userId,
  delegationId: DELEGATION,
  scope: { operations: "read", ...scope },
  clientName: "acme-agent",
});

const LIMITS = { maxStoredBytes: 1_073_741_824, maxRequestsPerMinute: 120, maxMachinesPerUser: 10, minRuntimeVersion: "0.1.0" };

function idem(n: number): string {
  return `0193a1b2-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
}

type Setup = { table: FakeTable; deps: DispatchDeps; machineDeps: MachineDeps };

function setup(over: Partial<MachineDeps> = {}): Setup {
  const table = fakeTable();
  for (const userId of [OWNER, OTHER]) {
    table.seed("users", { pk: `COGNITO#${subOf(userId)}`, sk: "COGNITO", schema_version: 1, version: 1, cognito_sub: subOf(userId), user_id: userId, bound_auth_time: BOUND_AT });
  }
  const machineDeps: MachineDeps = { limits: LIMITS, downloads: null, release: null, pointedRelease: null, apiUrl: API_URL, responseChain: null, ...over };
  const deps: DispatchDeps = {
    operations: OPERATIONS,
    handlers: createMachineHandlers(machineDeps),
    scope: {
      seatsOf: async () => [],
      projectsOfTeams: async () => [],
      projectOfTarget: async (op) => machineTargetOf(op),
      laneOf: async () => [],
      transferTargetOf: async () => null,
      isHumanOnlyItem: async () => false, isMissionClosedItem: async () => true,
    },
    auth: { cognito: null, webhookSecret: null, clock: createClock(() => NOW), readers: { userOfSubject: async () => null, loginState: async () => ({ binding: null, revocation: null }), cognitoIdentity: async () => null, delegation: async () => null, touchDelegation: async () => {}, machine: async () => null, mission: async () => null, connectedSession: async () => null } },
    db: table.db,
    clock: createClock(() => NOW),
    log: createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, () => {}),
  };
  return { table, deps, machineDeps };
}

const call = (operation: string, items: readonly unknown[], principal: Principal): OperationCall => ({
  endpoint: "user",
  channel: "screen",
  operation,
  token: null,
  principal,
  items,
  requestId: "req-1",
  remainingMs: () => 10_000,
});

const itemsOf = (result: DispatchResult): Record<string, unknown>[] => (result.kind === "items" ? (result.items as readonly unknown[] as Record<string, unknown>[]) : []);

// 偽の表へ置くマシンの行。state・時刻などを over で変える
function machineRowOf(userId: typeof OWNER, n: number, over: Partial<MachineRow> = {}): MachineRow {
  return {
    schema_version: 1,
    version: 1,
    incarnation: "5b9e2c4a-7d1f-4e3b-8a6c-0f2d4e6a8b1c",
    user_id: userId,
    machine_id: id("mch", n),
    name: `acme-pc-${n}`,
    fingerprint: FINGERPRINT,
    token_sha256: { current: "a".repeat(64), retired: [] },
    recent_jtis: [],
    state: "online",
    last_heartbeat_at: new Date(NOW - 60_000).toISOString(),
    created_at: "2026-12-01T00:00:00.000Z",
    ...over,
  };
}

const seedMachine = (table: FakeTable, row: MachineRow) => table.seed("local", writeRow(machineCodec, row));
const seedCount = (table: FakeTable, userId: typeof OWNER, active: number) => table.seed("local", writeRow(machineCountCodec, { schema_version: 1, version: 1, incarnation: "6c0f3d5b-8e20-4f4c-9b7d-1a3e5f7b9c2d", user_id: userId, active }));
const countOf = (table: FakeTable, userId: typeof OWNER) => table.row("local", { pk: `USER#${userId}`, sk: "MACHINE_COUNT" })?.["active"];
const machineOf = (table: FakeTable, userId: typeof OWNER, machineId: string) => table.row("local", { pk: `USER#${userId}`, sk: `MACHINE#${machineId}` });

describe("machines.create", () => {
  const create = (s: Setup, key = idem(1), principal = human(OWNER)) => dispatch(call("machines.create", [{ fingerprint: FINGERPRINT, name: "acme-pc", idempotency_key: key }], principal), s.deps);

  it("チームの席を持たない人が登録すると、持ち主のパーティションに登録待ちの行ができ、token が machineToken に合う", async () => {
    const s = setup();
    const item = itemsOf(await create(s))[0]?.["item"] as { machine_id: string; token: string; register_command: string };
    expect(machineToken.safeParse(item.token).success).toBe(true);
    expect(item.token.startsWith(`ndfm_${OWNER}.${item.machine_id}.`)).toBe(true);
    const row = machineOf(s.table, OWNER, item.machine_id);
    expect(row).toMatchObject({ user_id: OWNER, machine_id: item.machine_id, name: "acme-pc", fingerprint: FINGERPRINT, state: "pending" });
    // 控えるのは秘密の部分の SHA-256 だけで、token そのものは行に無い
    const secret = item.token.split(".")[2] ?? "";
    const auth = s.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE_AUTH#${item.machine_id}` });
    expect(auth?.["token_sha256"]).toEqual({ current: createHash("sha256").update(secret).digest("hex"), retired: [] });
    expect(JSON.stringify(row)).not.toContain(secret);
    expect(item.register_command).toBe(`node nd-runtime.mjs register --api ${API_URL}`);
    expect(s.table.reads.filter((r) => r.table === "teams")).toEqual([]);
    expect(s.table.rows("teams")).toEqual([]);
  });

  it("応答に署名する設置では、登録のコマンドに配布キーのフィンガープリントを入れる", async () => {
    const { chain, key } = await makeInstallation(createClock(() => NOW));
    const item = itemsOf(await create(setup({ responseChain: chain })))[0]?.["item"] as { register_command: string };
    expect(item.register_command).toBe(`node nd-runtime.mjs register --api ${API_URL} --distribution-key ${key}`);
  });

  it("持ち主のマシンの数の行を作り（最初の登録で 1）、2 台目で 2 になる", async () => {
    const s = setup();
    await create(s, idem(1));
    expect(countOf(s.table, OWNER)).toBe(1);
    await create(s, idem(2));
    expect(countOf(s.table, OWNER)).toBe(2);
  });

  it("冪等のキーの 2 回目は同じマシンの ID を返し、token は null で、行を増やさない", async () => {
    const s = setup();
    const first = itemsOf(await create(s))[0]?.["item"] as { machine_id: string; token: string | null };
    const second = itemsOf(await create(s))[0]?.["item"] as { machine_id: string; token: string | null };
    expect(first.token).not.toBeNull();
    expect(second.machine_id).toBe(first.machine_id);
    expect(second.token).toBeNull();
    expect(s.table.rows("local").filter((r) => String(r["sk"]).startsWith("MACHINE#"))).toHaveLength(1);
    expect(countOf(s.table, OWNER)).toBe(1);
  });

  it("委任からは create も delete も 403 human_only（フラグの立つ委任でも）", async () => {
    const s = setup();
    const d = delegation(OWNER, { projectIds: [id("prj", 5)], localMachines: true });
    expect(await create(s, idem(1), d)).toEqual({ kind: "problem", status: 403, reason: "human_only" });
    const del = await dispatch(call("machines.delete", [{ machine_id: id("mch", 1), removal_kind: "no_longer_used", idempotency_key: idem(2) }], d), s.deps);
    expect(del).toEqual({ kind: "problem", status: 403, reason: "human_only" });
    expect(s.table.rows("local")).toEqual([]);
  });

  it("プロジェクトの範囲が空でフラグだけの委任からも、create は 403 で断られる", async () => {
    const s = setup();
    expect(await create(s, idem(1), delegation(OWNER, { projectIds: [], localMachines: true }))).toEqual({ kind: "problem", status: 403, reason: "scope_insufficient" });
    expect(s.table.rows("local")).toEqual([]);
  });

  it("登録名の形が違えば 400 item_invalid で、何も書かない", async () => {
    const s = setup();
    const result = await dispatch(call("machines.create", [{ fingerprint: "", name: "acme-pc", idempotency_key: idem(1) }], human(OWNER)), s.deps);
    expect(itemsOf(result)[0]).toMatchObject({ ok: false, status: 400, reason: "item_invalid" });
    expect(s.table.rows("local")).toEqual([]);
  });

  it("止めたキーのフィンガープリントは、だれの登録でも 409 machine_key_retired で、行も数も変えない", async () => {
    const remove = (s: Setup, removal_kind: string) => dispatch(call("machines.delete", [{ machine_id: id("mch", 1), removal_kind, idempotency_key: idem(9) }], human(OWNER)), s.deps);
    const suspended = { state: "suspended", suspend_reason: "token_reused", suspended_at: "2026-12-11T00:00:00.000Z" } as const;
    // 盗まれた疑いでの解除と、止めたマシン（この控えができる前に止めたものを含む）の解除
    for (const [over, kind] of [[{}, "compromised"], [suspended, "no_longer_used"]] as const) {
      const s = setup();
      seedCount(s.table, OWNER, 1);
      seedMachine(s.table, machineRowOf(OWNER, 1, over));
      expect(itemsOf(await remove(s, kind))[0]).toMatchObject({ ok: true });
      for (const [n, owner] of [OWNER, OTHER].entries()) {
        expect(itemsOf(await create(s, idem(n + 1), human(owner)))[0]).toEqual({ ok: false, status: 409, reason: "machine_key_retired" });
      }
      expect(countOf(s.table, OWNER)).toBe(0);
      expect(countOf(s.table, OTHER)).toBeUndefined();
    }
    // 使わなくなっただけの解除と、登録待ちのままの解除では、キーを止めない
    for (const [over, kind] of [[{}, "no_longer_used"], [{ state: "pending" }, "compromised"]] as const) {
      const s = setup();
      seedCount(s.table, OWNER, 1);
      seedMachine(s.table, machineRowOf(OWNER, 1, over));
      await remove(s, kind);
      expect(itemsOf(await create(s))[0]).toMatchObject({ ok: true });
    }
  });

  describe("マシンの数の上限（10 台）", () => {
    it("9 台のときは登録でき、数の行が 10 になる", async () => {
      const s = setup();
      seedCount(s.table, OWNER, 9);
      expect(itemsOf(await create(s))[0]).toMatchObject({ ok: true });
      expect(countOf(s.table, OWNER)).toBe(10);
    });

    it("10 台のときは 409 machine_limit_reached で、行も数も変えない", async () => {
      const s = setup();
      seedCount(s.table, OWNER, 10);
      expect(itemsOf(await create(s))[0]).toEqual({ ok: false, status: 409, reason: "machine_limit_reached", capacity: { now: 10, limit: 10, unit: "items", reduce: "remove" } });
      expect(countOf(s.table, OWNER)).toBe(10);
      expect(s.table.rows("local").filter((r) => String(r["sk"]).startsWith("MACHINE#"))).toEqual([]);
    });

    it("設置の設定で上限を変えられる（上限 1 で 2 台目が断られる）", async () => {
      const s = setup({ limits: { ...LIMITS, maxMachinesPerUser: 1 } });
      expect(itemsOf(await create(s, idem(1)))[0]).toMatchObject({ ok: true });
      expect(itemsOf(await create(s, idem(2)))[0]).toMatchObject({ ok: false, reason: "machine_limit_reached" });
    });

    it("ほかの人の台数は数えない", async () => {
      const s = setup();
      seedCount(s.table, OTHER, 10);
      expect(itemsOf(await create(s))[0]).toMatchObject({ ok: true });
    });

    it("登録を解除した後は、また登録できる", async () => {
      const s = setup();
      seedCount(s.table, OWNER, 10);
      seedMachine(s.table, machineRowOf(OWNER, 1));
      expect(itemsOf(await create(s, idem(1)))[0]).toMatchObject({ ok: false, reason: "machine_limit_reached" });
      await dispatch(call("machines.delete", [{ machine_id: id("mch", 1), removal_kind: "no_longer_used", idempotency_key: idem(2) }], human(OWNER)), s.deps);
      expect(countOf(s.table, OWNER)).toBe(9);
      expect(itemsOf(await create(s, idem(3)))[0]).toMatchObject({ ok: true });
      expect(countOf(s.table, OWNER)).toBe(10);
    });

    it("上限の 1 つ手前で並んだ 2 つの登録は、片方だけが通る", async () => {
      const s = setup();
      seedCount(s.table, OWNER, 9);
      const results = await Promise.all([create(s, idem(1)), create(s, idem(2))]);
      const oks = results.map((r) => itemsOf(r)[0]?.["ok"]);
      expect(oks.filter((ok) => ok === true)).toHaveLength(1);
      expect(results.map((r) => itemsOf(r)[0]).find((i) => i?.["ok"] === false)).toMatchObject({ status: 409, reason: "machine_limit_reached", capacity: { now: 10, limit: 10, unit: "items", reduce: "remove" } });
      expect(countOf(s.table, OWNER)).toBe(10);
      expect(s.table.rows("local").filter((r) => String(r["sk"]).startsWith("MACHINE#"))).toHaveLength(1);
    });

    it("数の行が無い人の最初の登録が並んでも、両方が通って数が 2 になる", async () => {
      const s = setup();
      const results = await Promise.all([create(s, idem(1)), create(s, idem(2))]);
      expect(results.map((r) => itemsOf(r)[0]?.["ok"])).toEqual([true, true]);
      expect(countOf(s.table, OWNER)).toBe(2);
    });
  });
});

describe("machines.list", () => {
  const list = (s: Setup, principal: Principal, item: Record<string, unknown> = {}) => dispatch(call("machines.list", [item], principal), s.deps);
  const rowsOf = (result: DispatchResult) => (itemsOf(result)[0]?.["items"] ?? []) as Record<string, unknown>[];

  function twoOwners(): Setup {
    const s = setup();
    seedMachine(s.table, machineRowOf(OWNER, 1));
    seedMachine(s.table, machineRowOf(OTHER, 2));
    return s;
  }

  it("呼んだ人のマシンだけが出て、ほかの人のマシンは出ない", async () => {
    const s = twoOwners();
    expect(rowsOf(await list(s, human(OWNER))).map((r) => r["machine_id"])).toEqual([id("mch", 1)]);
    expect(rowsOf(await list(s, human(OTHER))).map((r) => r["machine_id"])).toEqual([id("mch", 2)]);
  });

  it("チームの席が無くても読める", async () => {
    const s = twoOwners();
    expect(rowsOf(await list(s, human(OWNER)))).toHaveLength(1);
    expect(s.table.reads.filter((r) => r.table === "teams")).toEqual([]);
  });

  it("フラグの立つ委任では、委任した人のマシンが出る（プロジェクトの範囲が空でも）", async () => {
    const s = twoOwners();
    expect(rowsOf(await list(s, delegation(OWNER, { projectIds: [], localMachines: true }))).map((r) => r["machine_id"])).toEqual([id("mch", 1)]);
  });

  it("フラグの無い委任は空の一覧で、オーガナイザー専用の委任も空の一覧", async () => {
    const s = twoOwners();
    const prj = id("prj", 5);
    expect(rowsOf(await list(s, delegation(OWNER, { projectIds: [prj] })))).toEqual([]);
    expect(rowsOf(await list(s, delegation(OWNER, { projectIds: [prj], localMachines: false })))).toEqual([]);
    const organizerOnly = Object.assign(delegation(OWNER, { projectIds: [prj], localMachines: true }), { organizerOnly: true });
    expect(rowsOf(await list(s, organizerOnly))).toEqual([]);
  });

  it("プロジェクトの範囲が空でフラグも無い委任は、要求全体が 403 で断られる", async () => {
    const s = twoOwners();
    expect(await list(s, delegation(OWNER, { projectIds: [] }))).toEqual({ kind: "problem", status: 403, reason: "scope_insufficient" });
  });

  it("登録を解除したマシンは出ない", async () => {
    const s = setup();
    seedMachine(s.table, machineRowOf(OWNER, 1));
    seedMachine(s.table, machineRowOf(OWNER, 2, { state: "deleted", deleted_at: "2026-12-10T00:00:00.000Z", removal_kind: "no_longer_used" }));
    expect(rowsOf(await list(s, human(OWNER))).map((r) => r["machine_id"])).toEqual([id("mch", 1)]);
  });

  it("マシンが無い人には空の一覧を返す（数の行はマシンとして数えない）", async () => {
    const s = setup();
    seedCount(s.table, OWNER, 0);
    const result = await list(s, human(OWNER));
    expect(itemsOf(result)[0]).toEqual({ ok: true, items: [], next_cursor: null });
  });

  it("limit で頁に切り、next_cursor の続きから残りを読める", async () => {
    const s = setup();
    for (const n of [1, 2, 3]) seedMachine(s.table, machineRowOf(OWNER, n));
    const first = await list(s, human(OWNER), { limit: 2 });
    expect(rowsOf(first).map((r) => r["machine_id"])).toEqual([id("mch", 1), id("mch", 2)]);
    const cursor = itemsOf(first)[0]?.["next_cursor"] as string;
    expect(typeof cursor).toBe("string");
    const second = await list(s, human(OWNER), { limit: 2, cursor });
    expect(rowsOf(second).map((r) => r["machine_id"])).toEqual([id("mch", 3)]);
    expect(itemsOf(second)[0]?.["next_cursor"]).toBeNull();
  });

  it("状態は最後のハートビートから 600 秒ちょうどが online、601 秒が offline", async () => {
    const s = setup();
    seedMachine(s.table, machineRowOf(OWNER, 1, { last_heartbeat_at: new Date(NOW - 600_000).toISOString() }));
    seedMachine(s.table, machineRowOf(OWNER, 2, { last_heartbeat_at: new Date(NOW - 601_000).toISOString() }));
    const states = Object.fromEntries(rowsOf(await list(s, human(OWNER))).map((r) => [r["machine_id"], r["state"]]));
    expect(states).toEqual({ [id("mch", 1)]: "online", [id("mch", 2)]: "offline" });
  });

  it("登録待ち・止めたマシンの状態と理由を返す", async () => {
    const s = setup();
    seedMachine(s.table, machineRowOf(OWNER, 1, { state: "pending", last_heartbeat_at: undefined }));
    seedMachine(s.table, machineRowOf(OWNER, 2, { state: "suspended", suspend_reason: "token_reused", suspended_at: "2026-12-11T00:00:00.000Z" }));
    const rows = Object.fromEntries(rowsOf(await list(s, human(OWNER))).map((r) => [r["machine_id"], r]));
    expect(rows[id("mch", 1)]).toMatchObject({ state: "pending", last_heartbeat_at: null, key_storage: null, collector_state: null, runtime_version: null, clock_skew_seconds: null, paused: false, places: [] });
    expect(rows[id("mch", 2)]).toMatchObject({ state: "suspended", suspended_reason: "token_reused" });
  });

  it("token・fingerprint・要約値は行に載せない", async () => {
    const s = twoOwners();
    const text = JSON.stringify(await list(s, human(OWNER)));
    expect(text).not.toContain("token_sha256");
    expect(text).not.toContain(FINGERPRINT);
    expect(text).not.toContain("a".repeat(64));
  });
});

describe("machines.delete", () => {
  const del = (s: Setup, machineId: string, key = idem(1), principal = human(OWNER)) =>
    dispatch(call("machines.delete", [{ machine_id: machineId, removal_kind: "no_longer_used", idempotency_key: key }], principal), s.deps);

  function withMachine(): Setup {
    const s = setup();
    seedCount(s.table, OWNER, 1);
    seedMachine(s.table, machineRowOf(OWNER, 1));
    s.table.seed("local", writeRow(connectionCodec, { schema_version: 1, version: 1, incarnation: "7d1a4e6c-9f31-4a5d-8c8e-2b4f6a8c0d3e", user_id: OWNER, machine_id: id("mch", 1), connection_id: "acme-conn-1", connected_at: "2026-12-11T03:00:00.000Z", expire_at: Math.floor(NOW / 1000) + 7200 }));
    return s;
  }

  it("登録を解除すると、状態が deleted になり、削除待ちのフラグが立ち、接続の行が消え、数が 1 減る", async () => {
    const s = withMachine();
    expect(itemsOf(await del(s, id("mch", 1)))[0]).toEqual({ ok: true, item: { machine_id: id("mch", 1) } });
    expect(machineOf(s.table, OWNER, id("mch", 1))).toMatchObject({ state: "deleted", deleted_at: new Date(NOW).toISOString(), removal_kind: "no_longer_used", version: 2 });
    expect(s.table.row("local", { pk: `MACHINE#${id("mch", 1)}`, sk: "PURGE" })).toMatchObject({ machine_id: id("mch", 1), user_id: OWNER, deleted_at: new Date(NOW).toISOString(), purge_pending: "1" });
    expect(s.table.row("local", { pk: `USER#${OWNER}`, sk: `CONNECTION#${id("mch", 1)}` })).toBeUndefined();
    expect(countOf(s.table, OWNER)).toBe(0);
  });

  it("前の形のマシンを新しい形へ移す分も含めて、1 回のトランザクションで確定する", async () => {
    const s = withMachine();
    await del(s, id("mch", 1));
    const writes = s.table.transactions.filter((t) => t.some((i) => i.table === "local"));
    expect(writes).toHaveLength(1);
    expect(writes[0]?.filter((i) => i.table === "local").map((i) => `${i.op}:${i.key.sk}`)).toEqual([`update:MACHINE#${id("mch", 1)}`, `put:MACHINE_AUTH#${id("mch", 1)}`, `put:MACHINE_PULSE#${id("mch", 1)}`, "put:PURGE", `delete:CONNECTION#${id("mch", 1)}`, "update:MACHINE_COUNT"]);
  });

  it("理由の種類 compromised は行に残る", async () => {
    const s = withMachine();
    await dispatch(call("machines.delete", [{ machine_id: id("mch", 1), removal_kind: "compromised", idempotency_key: idem(1) }], human(OWNER)), s.deps);
    expect(machineOf(s.table, OWNER, id("mch", 1))).toMatchObject({ state: "deleted", removal_kind: "compromised" });
  });

  it("接続の行が無いマシンでも登録を解除できる", async () => {
    const s = withMachine();
    s.table.remove("local", { pk: `USER#${OWNER}`, sk: `CONNECTION#${id("mch", 1)}` });
    expect(itemsOf(await del(s, id("mch", 1)))[0]).toMatchObject({ ok: true });
    expect(machineOf(s.table, OWNER, id("mch", 1))?.["state"]).toBe("deleted");
  });

  it("接続の行があれば、登録解除のときにその接続を切る要求が出る。接続の行が無いマシンでは出ない", async () => {
    const connections = fakeConnections();
    const s = withMachine();
    const withApi = { ...s.deps, handlers: createMachineHandlers({ ...s.machineDeps, connections }) };
    await dispatch(call("machines.delete", [{ machine_id: id("mch", 1), removal_kind: "no_longer_used", idempotency_key: idem(1) }], human(OWNER)), withApi);
    expect(connections.deleted).toEqual(["acme-conn-1"]);
    const none = withMachine();
    none.table.remove("local", { pk: `USER#${OWNER}`, sk: `CONNECTION#${id("mch", 1)}` });
    const noneApi = { ...none.deps, handlers: createMachineHandlers({ ...none.machineDeps, connections }) };
    await dispatch(call("machines.delete", [{ machine_id: id("mch", 1), removal_kind: "no_longer_used", idempotency_key: idem(1) }], human(OWNER)), noneApi);
    expect(connections.deleted).toEqual(["acme-conn-1"]);
  });

  it("接続を切る要求が失敗しても、登録解除は確定する", async () => {
    const connections = { ...fakeConnections(), delete: async () => { throw new Error("boom"); } };
    const s = withMachine();
    const withApi = { ...s.deps, handlers: createMachineHandlers({ ...s.machineDeps, connections }) };
    const result = await dispatch(call("machines.delete", [{ machine_id: id("mch", 1), removal_kind: "no_longer_used", idempotency_key: idem(1) }], human(OWNER)), withApi);
    expect(itemsOf(result)[0]).toMatchObject({ ok: true });
    expect(machineOf(s.table, OWNER, id("mch", 1))?.["state"]).toBe("deleted");
  });

  it("2 回目（別の冪等のキー）は 404 not_found で、数をもう一度引かない", async () => {
    const s = withMachine();
    await del(s, id("mch", 1), idem(1));
    expect(itemsOf(await del(s, id("mch", 1), idem(2)))[0]).toEqual({ ok: false, status: 404, reason: "not_found" });
    expect(countOf(s.table, OWNER)).toBe(0);
  });

  it("ほかの人のマシンは 404 で、何も変えない", async () => {
    const s = withMachine();
    expect(itemsOf(await del(s, id("mch", 1), idem(1), human(OTHER)))[0]).toEqual({ ok: false, status: 404, reason: "not_found" });
    expect(machineOf(s.table, OWNER, id("mch", 1))).toMatchObject({ state: "online", version: 1 });
    expect(s.table.row("local", { pk: `MACHINE#${id("mch", 1)}`, sk: "PURGE" })).toBeUndefined();
    expect(countOf(s.table, OWNER)).toBe(1);
  });

  it("無いマシンは、ほかの人のマシンと同じ 404 の本文", async () => {
    const s = withMachine();
    const missing = itemsOf(await del(s, id("mch", 99)))[0];
    const others = itemsOf(await del(s, id("mch", 1), idem(2), human(OTHER)))[0];
    expect(missing).toEqual(others);
  });
});

describe("machine_downloads.list", () => {
  const downloads = (s: Setup) => dispatch(call("machine_downloads.list", [{}], human(OWNER)), s.deps);

  it("配布物の値が無ければ空の一覧", async () => {
    const s = setup();
    expect(itemsOf(await downloads(s))[0]).toEqual({ ok: true, items: [], next_cursor: null });
  });

  it("配布物の URL・SHA-256・API の URL を返す", async () => {
    const sha256 = "b".repeat(64);
    const s = setup({ downloads: { url: "https://example.com/downloads/nd-runtime-bbbbbbbbbbbb.mjs", sha256 } });
    expect(itemsOf(await downloads(s))[0]).toEqual({ ok: true, items: [{ url: "https://example.com/downloads/nd-runtime-bbbbbbbbbbbb.mjs", sha256, api_endpoint: API_URL }], next_cursor: null });
  });

  it("API の URL が無ければ空の一覧（登録の手順に必要な値がそろわない）", async () => {
    const s = setup({ downloads: { url: "https://example.com/d.mjs", sha256: "b".repeat(64) }, apiUrl: null });
    expect(itemsOf(await downloads(s))[0]).toEqual({ ok: true, items: [], next_cursor: null });
  });
});

describe("machineView", () => {
  const view = (over: Partial<MachineRow>, nowMs = NOW, limits = LIMITS) => machineView(machineRowOf(OWNER, 1, over), limits, nowMs);

  it("30 日の保存した量が上限ちょうどなら storage_full、1 バイト手前なら none", () => {
    const today = new Date(NOW).toISOString().slice(0, 10);
    expect(view({ stored_bytes_by_day: { [today]: LIMITS.maxStoredBytes } })).toMatchObject({ quota_state: "storage_full", stored_bytes_30d: LIMITS.maxStoredBytes, max_stored_bytes: LIMITS.maxStoredBytes });
    expect(view({ stored_bytes_by_day: { [today]: LIMITS.maxStoredBytes - 1 } }).quota_state).toBe("none");
  });

  it("30 日より前の日の分は数えない", () => {
    const old = new Date(NOW - 30 * 86_400_000).toISOString().slice(0, 10);
    const edge = new Date(NOW - 29 * 86_400_000).toISOString().slice(0, 10);
    expect(view({ stored_bytes_by_day: { [old]: 500 } }).stored_bytes_30d).toBe(0);
    expect(view({ stored_bytes_by_day: { [edge]: 500 } }).stored_bytes_30d).toBe(500);
  });

  it("今の分の要求の数が上限ちょうどで requests_limited、次の分では none", () => {
    const minuteStart = Math.floor(NOW / 60_000) * 60_000;
    const row = { rate_window_start: minuteStart, rate_window_count: LIMITS.maxRequestsPerMinute };
    expect(view(row).quota_state).toBe("requests_limited");
    expect(view({ ...row, rate_window_count: LIMITS.maxRequestsPerMinute - 1 }).quota_state).toBe("none");
    expect(view(row, minuteStart + 60_000).quota_state).toBe("none");
  });

  it("保存の量と要求の数の両方が上限なら storage_full を先に返す", () => {
    const today = new Date(NOW).toISOString().slice(0, 10);
    const minuteStart = Math.floor(NOW / 60_000) * 60_000;
    expect(view({ stored_bytes_by_day: { [today]: LIMITS.maxStoredBytes }, rate_window_start: minuteStart, rate_window_count: 999 }).quota_state).toBe("storage_full");
  });

  it("最後のハートビートの版が最小の版より古ければ runtime_outdated で、最小の版と同じなら違う", () => {
    expect(view({ runtime_version: "0.1.0" })).toMatchObject({ runtime_outdated: false, min_runtime_version: "0.1.0", runtime_version: "0.1.0" });
    expect(view({ runtime_version: "0.0.9" }).runtime_outdated).toBe(true);
    expect(view({ runtime_version: "0.1.0" }, NOW, { ...LIMITS, minRuntimeVersion: "0.2.0" }).runtime_outdated).toBe(true);
    expect(view({ runtime_version: "0.10.0" }, NOW, { ...LIMITS, minRuntimeVersion: "0.9.9" }).runtime_outdated).toBe(false);
  });

  it("nd ランタイムがクラウドの 1 時間の証明を受け取れると知らせたマシンだけを cloud_tokens にする", () => {
    expect(view({ runtime_version: "1.0.0", runtime_features: ["cloud_tokens"] }).cloud_tokens).toBe(true);
    expect(view({ runtime_version: "1.0.0", runtime_features: ["consultation"] }).cloud_tokens).toBe(false);
    expect(view({ runtime_version: "0.13.0" }).cloud_tokens).toBe(false);
  });

  it("クラウドの自動設定を動かせると知らせたマシンだけを cloud_setup にする", () => {
    expect(view({ runtime_version: "1.0.0", runtime_features: ["cloud_setup"] }).cloud_setup).toBe(true);
    expect(view({ runtime_version: "1.0.0", runtime_features: ["cloud_tokens"] }).cloud_setup).toBe(false);
  });

  it("診断のコマンドを持つと知らせたマシンだけを pc_diagnosis にする", () => {
    expect(view({ runtime_version: "2026.1229.1", runtime_features: ["pc_diagnosis"] }).pc_diagnosis).toBe(true);
    expect(view({ runtime_version: "2026.1229.1", runtime_features: ["editor"] }).pc_diagnosis).toBe(false);
  });

  it("設定の控えを書けると知らせたマシンだけを settings_backup にする", () => {
    expect(view({ runtime_version: "2027.101.1", runtime_features: ["settings_backup"] }).settings_backup).toBe(true);
    expect(view({ runtime_version: "2026.1229.1", runtime_features: ["editor"] }).settings_backup).toBe(false);
    expect(view({ runtime_version: "0.13.0" }).settings_backup).toBe(false);
  });

  it("エディターからのファイルの名前の変更を扱えると知らせたマシンだけを editor_rename にする", () => {
    expect(view({ runtime_version: "2026.1226.1", runtime_features: ["editor", "editor_rename"] }).editor_rename).toBe(true);
    expect(view({ runtime_version: "2026.1226.1", runtime_features: ["editor"] }).editor_rename).toBe(false);
    expect(view({ runtime_version: "0.13.0" }).editor_rename).toBe(false);
  });

  it("まだ版を送っていないマシン（登録待ち）は runtime_outdated にしない", () => {
    expect(view({ state: "pending", runtime_version: undefined, last_heartbeat_at: undefined }).runtime_outdated).toBe(false);
  });

  it("paused と置き場の一覧（removed_at は無ければ null）を行から導く", () => {
    const v = view({ paused: true, places: [{ container_id: "dev-1-a1b2c3", container_name: null, state: "removed", last_seen_at: "2026-12-10T00:00:00.000Z", removed_at: "2026-12-10T01:00:00.000Z" }, { container_id: "dev-2", container_name: "dev-2", state: "running", last_seen_at: "2026-12-11T03:00:00.000Z" }] });
    expect(v.paused).toBe(true);
    expect(v.places).toEqual([
      { container_id: "dev-1-a1b2c3", container_name: null, state: "removed", last_seen_at: "2026-12-10T00:00:00.000Z", removed_at: "2026-12-10T01:00:00.000Z" },
      { container_id: "dev-2", container_name: "dev-2", state: "running", last_seen_at: "2026-12-11T03:00:00.000Z", removed_at: null },
    ]);
  });

  // 現状固定: 行の任意の列が無いときの既定（null・false）と、列があるときにそのまま写すことを固定する（リファクタリング #1264 の前の出力）
  it("任意の列が無い行は null と false で埋め、ある行はその値を写す", () => {
    const noUpdate = { available_version: null, supported: false, auto: true, state: null };
    expect(view({ state: "pending", last_heartbeat_at: undefined, suspend_reason: "owner_reported" })).toEqual({
      machine_id: id("mch", 1), name: "acme-pc-1", state: "pending", last_heartbeat_at: null, key_storage: null, collector_state: null, suspended_reason: null, runtime_version: null, clock_skew_seconds: null,
      paused: false, runtime_outdated: false, min_runtime_version: "0.1.0", cloud_tokens: false, cloud_setup: false, handoff: false, session_move: false, secret_check: false, settings_backup: false, session_carry: true, quota_state: "none", stored_bytes_30d: 0, max_stored_bytes: LIMITS.maxStoredBytes, places: [],
      enabled_team_ids: null, containers: null, free_memory_bytes: null, storage: null, reserve_missing: false, offline_reason: null, node_switch_problem: null, own_service: null, malformed_asks: [], terminals: null, stop: { supported: false, quit_supported: false, reported: null, wanted: null }, detach: { supported: false, progress: null }, storage_alert: null, storage_silence: null, storage_unmeasured: false, container_concurrency: null, machine_concurrency: null, dev_container_input: false, input_images: false, input_cancel: false, editor_rename: false, pc_diagnosis: false, response_unverified_at: null, runtime_update: noUpdate,
    });
    const full = view({ state: "suspended", suspend_reason: "owner_reported", key_storage: "tpm", collector_state: "running", runtime_version: "0.2.0", clock_skew_seconds: 3, paused: true, enabled_team_ids: [id("team", 1)], containers: "ready", free_memory_bytes: 4096, storage_unmeasured: true, container_concurrency: 2, machine_concurrency: 3, dev_container_input: true, response_unverified_at: "2026-12-10T00:00:00.000Z" });
    expect(full).toEqual({
      machine_id: id("mch", 1), name: "acme-pc-1", state: "suspended", last_heartbeat_at: new Date(NOW - 60_000).toISOString(), key_storage: "tpm", collector_state: "running", suspended_reason: "owner_reported", runtime_version: "0.2.0", clock_skew_seconds: 3,
      paused: true, runtime_outdated: false, min_runtime_version: "0.1.0", cloud_tokens: false, cloud_setup: false, handoff: false, session_move: false, secret_check: false, settings_backup: false, session_carry: true, quota_state: "none", stored_bytes_30d: 0, max_stored_bytes: LIMITS.maxStoredBytes, places: [],
      enabled_team_ids: [id("team", 1)], containers: "ready", free_memory_bytes: 4096, storage: null, reserve_missing: false, offline_reason: null, node_switch_problem: null, own_service: null, malformed_asks: [], terminals: null, stop: { supported: false, quit_supported: false, reported: null, wanted: null }, detach: { supported: false, progress: null }, storage_alert: null, storage_silence: null, storage_unmeasured: true, container_concurrency: 2, machine_concurrency: 3, dev_container_input: true, input_images: false, input_cancel: false, editor_rename: false, pc_diagnosis: false, response_unverified_at: "2026-12-10T00:00:00.000Z", runtime_update: noUpdate,
    });
    expect(view({ response_unverified_at: "2026-12-01T00:00:00.000Z" }).response_unverified_at).toBeNull();
  });
});

describe("localLimitsOf", () => {
  it("環境変数が無ければ既定を返す", () => {
    expect(localLimitsOf({})).toEqual({ ...LIMITS, minRuntimeVersion: "0.3.0" });
  });

  it("環境変数の値を読む", () => {
    expect(localLimitsOf({ LOCAL_MAX_STORED_BYTES: "2048", LOCAL_MAX_REQUESTS_PER_MINUTE: "60", LOCAL_MAX_MACHINES_PER_USER: "3", ND_RUNTIME_MIN_VERSION: "0.3.0" })).toEqual({
      maxStoredBytes: 2048,
      maxRequestsPerMinute: 60,
      maxMachinesPerUser: 3,
      minRuntimeVersion: "0.3.0",
    });
  });

  it("数でない値・0 以下・semver でない版・既定より低い最小の版は投げる", () => {
    expect(() => localLimitsOf({ LOCAL_MAX_STORED_BYTES: "abc" })).toThrow();
    expect(() => localLimitsOf({ LOCAL_MAX_REQUESTS_PER_MINUTE: "0" })).toThrow();
    expect(() => localLimitsOf({ LOCAL_MAX_MACHINES_PER_USER: "1.5" })).toThrow();
    expect(() => localLimitsOf({ ND_RUNTIME_MIN_VERSION: "1.0" })).toThrow();
    expect(() => localLimitsOf({ ND_RUNTIME_MIN_VERSION: "0.0.9" })).toThrow();
  });
});

describe("compareVersions", () => {
  it("3 つの整数を数として比べる（0.10.0 は 0.9.9 より新しい）", () => {
    expect(compareVersions("0.10.0", "0.9.9")).toBe(1);
    expect(compareVersions("0.1.0", "0.1.0")).toBe(0);
    expect(compareVersions("1.0.0", "1.0.1")).toBe(-1);
  });

  it("前リリースの印のある版は、同じ 3 つの整数の正式な版より古い", () => {
    expect(compareVersions("1.0.0-rc.1", "1.0.0")).toBe(-1);
    expect(compareVersions("1.0.0", "1.0.0-rc.1")).toBe(1);
    expect(compareVersions("1.0.0-rc.2", "1.0.0-rc.10")).toBe(-1);
    expect(compareVersions("1.0.0-1", "1.0.0-alpha")).toBe(-1);
    expect(compareVersions("1.0.0-rc", "1.0.0-rc.1")).toBe(-1);
  });

  it("ビルドメタデータは比べに使わない（0.1.0+build.1 は 0.1.0 と同じ）", () => {
    expect(compareVersions("0.1.0+build.1", "0.1.0")).toBe(0);
  });

  it("日付と時刻のバージョンを、月・日・時が 1 桁でも、年をまたいでも、新しい順に比べ、0.x のすべてより新しい", () => {
    const minute = (iso: string): number => Date.parse(iso) / 60_000;
    const times = ["2027-01-01T00:00+09:00", "2027-01-01T00:03+09:00", "2027-01-05T09:03+09:00", "2027-01-05T10:00+09:00", "2027-01-12T09:03+09:00", "2027-10-01T00:00+09:00", "2027-12-31T23:59+09:00", "2028-01-01T00:00+09:00"];
    const versions = ["0.13.3", "0.999.999", dateVersion(minute("2026-12-16T22:30+09:00")), ...times.map((iso) => dateVersion(minute(iso)))];
    for (const [i, version] of versions.entries()) if (i > 0) expect(compareVersions(version, versions[i - 1]!), version).toBe(1);
  });

  it("semver として読めない版は null", () => {
    for (const bad of ["1.0", "", "1.0.0.0", "01.0.0"]) expect(compareVersions(bad, "1.0.0")).toBeNull();
  });
});

describe("machine_storage_alerts.acknowledge（#1763）", () => {
  const ALERT = { level: "stop", notified_at: new Date(NOW - 600_000).toISOString(), acknowledged_at: null, normal_since: null } as const;
  const acknowledge = (s: Setup, principal: Principal = human(OWNER), n = 1) => dispatch(call("machine_storage_alerts.acknowledge", [{ machine_id: id("mch", n) }], principal), s.deps);
  const recordsOf = (table: FakeTable) => table.rows("local").filter((row) => String(row["sk"]).startsWith("STORAGE_LOG#"));

  it("持ち主が確認すると、知らせに確認の時刻を書き、だれがどの入口で確認したかを追記の行に残す", async () => {
    const s = setup();
    seedMachine(s.table, machineRowOf(OWNER, 1, { storage_alert: ALERT }));
    expect(itemsOf(await acknowledge(s))[0]).toEqual({ ok: true, item: { machine_id: id("mch", 1), acknowledged_at: new Date(NOW).toISOString() } });
    expect(machineOf(s.table, OWNER, id("mch", 1))?.["storage_alert"]).toEqual({ ...ALERT, acknowledged_at: new Date(NOW).toISOString() });
    expect(recordsOf(s.table)).toEqual([
      expect.objectContaining({ pk: `MACHINE#${id("mch", 1)}`, source: "owner", lines: [{ type: "acknowledged", at: new Date(NOW).toISOString(), user_id: OWNER, via: "human", level: "stop", silence: false }] }),
    ]);
  });

  it("範囲に自分のマシンを選んだ委任でも確認でき、入口を委任として残す", async () => {
    const s = setup();
    seedMachine(s.table, machineRowOf(OWNER, 1, { storage_alert: ALERT }));
    const raw = await acknowledge(s, { kind: "delegation", userId: OWNER, delegationId: DELEGATION, scope: { projectIds: [id("prj", 5)], operations: "run", localMachines: true }, clientName: "acme-agent" });
    expect(itemsOf(raw)[0], JSON.stringify(raw)).toMatchObject({ ok: true });
    expect(recordsOf(s.table)[0]?.["lines"]).toEqual([expect.objectContaining({ via: "delegation" })]);
  });

  it("確認済みなら書かずに前の時刻を返し、知らせが無ければ state_mismatch、ほかの人のマシンは not_found", async () => {
    const s = setup();
    seedMachine(s.table, machineRowOf(OWNER, 1, { storage_alert: { ...ALERT, acknowledged_at: "2026-12-11T02:00:00.000Z" } }));
    seedMachine(s.table, machineRowOf(OWNER, 2));
    seedMachine(s.table, machineRowOf(OTHER, 3, { storage_alert: ALERT }));
    expect(itemsOf(await acknowledge(s))[0]).toEqual({ ok: true, item: { machine_id: id("mch", 1), acknowledged_at: "2026-12-11T02:00:00.000Z" } });
    expect(itemsOf(await acknowledge(s, human(OWNER), 2))[0]).toMatchObject({ ok: false, status: 409, reason: "state_mismatch" });
    expect(itemsOf(await acknowledge(s, human(OWNER), 3))[0]).toMatchObject({ ok: false, status: 404, reason: "not_found" });
    expect(recordsOf(s.table)).toEqual([]);
  });

  it("途絶えの知らせも、同じ操作で確認する", async () => {
    const s = setup();
    const silence = { since: new Date(NOW - 3_600_000).toISOString(), notified_at: new Date(NOW - 2_000_000).toISOString(), ended_at: null, cause: "unknown", acknowledged_at: null } as const;
    seedMachine(s.table, machineRowOf(OWNER, 1, { storage_silence: silence }));
    expect(itemsOf(await acknowledge(s))[0]).toMatchObject({ ok: true });
    expect(machineOf(s.table, OWNER, id("mch", 1))?.["storage_silence"]).toEqual({ ...silence, acknowledged_at: new Date(NOW).toISOString() });
    expect(recordsOf(s.table)[0]?.["lines"]).toEqual([expect.objectContaining({ level: null, silence: true })]);
  });
});
