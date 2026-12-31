import type { MachineStatus, MachineStatusReading } from "@nd-factory/contracts/machine-status";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { teamCodec } from "@nd-factory/contracts/rows/teams";
import type { Principal } from "@nd-factory/core/auth";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { machineStatusResult, machineStatusWanted } from "../../src/modules/local/machine-status-reads.ts";
import { bodyOf, fakeConnections, heartbeatBody, MCH as ENDPOINT_MCH, newEnv, send } from "./machine-harness.ts";
import { delegation, human, id, INC, MCH, MEMBER, mission, OWNER, PRJ, refusal, SES, TEAM, uuid, world } from "./world.ts";

// API と MCP から所有PC の測定 1 回分を読む操作（docs/nd-factory/detail/machine-status.md の「1 回分を読む」）

const NOT_FOUND = refusal(404, "not_found");
const UNKNOWN_MCH = `mch_${uuid(0x99)}`;
const UNKNOWN_READ = uuid(0x98);
/** ndf-home のリポジトリのプロジェクトと、そのチーム */
const [HOME, HOME_TEAM] = [id("prj", 0x20), id("team", 0x20)];
const HOME_SES = `ses_${uuid(0x52)}` as const;
const LOST_SES = `ses_${uuid(0x53)}` as const;
const AT = "2026-12-10T03:04:06.000Z";

type Delegation = Extract<Principal, { kind: "delegation" }>;
/** 本人の委任。projects は名指しで選んだプロジェクト */
const delegated = ({ local = true, projects = [PRJ], n = 9, user = OWNER }: { local?: boolean; projects?: Id<"prj">[]; n?: number; user?: Id<"usr"> } = {}): Principal => {
  const base = delegation(user) as Delegation;
  return { ...base, delegationId: `dlg_${uuid(n)}` as Id<"dlg">, scope: { ...base.scope, projectIds: projects, ...(local ? { localMachines: true } : {}) } };
};

type Session = NonNullable<MachineStatus["sessions"]>[number];
const of = (ai: number, processes: number) => ({ ai, processes });
const session = (session_id: Session["session_id"], n: number, over: Partial<Session> = {}): Session => ({
  session_id,
  running: true,
  attached_containers: n,
  roles: { organizer: of(n, n), butler: of(0, 0), referee: of(0, n), worker: of(n, 2 * n), other: of(0, 0) },
  comparisons: [{ target: "judge", goal: 120, done: n, arms: [{ arm: "fresh_rules", count: n, failed: 0, stopped: false }] }],
  ...over,
});
const VISIBLE = session(SES, 1);
const MACHINE_WIDE = {
  measured_at: AT,
  cpu: { used_percent: 42.5, cores: 9 },
  memory: { available_bytes: 16, total_bytes: 36 },
  swap: { used_bytes: 1, total_bytes: 2 },
  storage: { stage: "normal" as const, free_bytes: 5, total_bytes: 9, measured_at: AT },
};
const DOCKER = { memory: { available_bytes: 3, total_bytes: 8 }, swap: { used_bytes: 0, total_bytes: 4 } };
const measured = (sessions: Session[], over: Partial<MachineStatus> = {}): MachineStatus => ({ ...MACHINE_WIDE, next_after_seconds: 10, other_containers: { nd_factory: 2, others: 3 }, sessions, ...over });

const setup = ({ on = true, features = ["machine_status_read"], machine = {} }: { on?: boolean; features?: string[]; machine?: object } = {}) => {
  const connections = fakeConnections();
  const w = world({ connections });
  w.machine(MCH, OWNER, { containers: "ready", runtime_features: features, ...machine });
  w.table.seed("teams", writeRow(teamCodec, { ...w.table.rows("teams").find((row) => row["team_id"] === TEAM && row["plan"] !== undefined)!, team_id: HOME_TEAM, solo: true } as never));
  w.project(HOME, HOME_TEAM);
  w.session();
  w.session({ session_id: HOME_SES, project_id: HOME, team_id: HOME_TEAM });
  if (on) w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "status_panel", on, updated_at: "2026-12-01T00:00:00.000Z" }));
  const machineDb = grantedDb(w.db);
  const read = (principal: Principal, read_id?: string, machine_id: string = MCH) => w.read(principal, "machine_status.read", { machine_id, ...(read_id === undefined ? {} : { read_id }) });
  const ask = async (principal: Principal): Promise<string> => {
    const result = await read(principal);
    expect(result).toMatchObject({ ok: true, item: { machine_id: MCH, status: null } });
    return result.item["read_id"] as string;
  };
  const wanted = () => machineStatusWanted(machineDb, MCH, w.now.ms);
  const answer = async (status: MachineStatus) => machineStatusResult(machineDb, MCH, { read_ids: await wanted(), status }, w.now.ms);
  /** 頼んで、測った値を届け、読み直す */
  const reading = async (principal: Principal, status: MachineStatus): Promise<MachineStatusReading> => {
    const readId = await ask(principal);
    await answer(status);
    return (await read(principal, readId)).item["status"] as MachineStatusReading;
  };
  const rows = () => w.table.rows("local").filter((row) => String(row["sk"]).startsWith("MACHINE_STATUS_READ#"));
  return { ...w, read, ask, wanted, answer, reading, rows };
};

describe("頼みと読み直し", () => {
  it("頼むと受付の ID を返し、測り終えるまでは status が null で、結果が届くと同じ ID で読める", async () => {
    const at = setup();
    const readId = await at.ask(human(OWNER));
    expect(await at.wanted()).toEqual([readId]);
    expect((await at.read(human(OWNER), readId)).item).toEqual({ machine_id: MCH, read_id: readId, expires_at: new Date(at.now.ms + 600_000).toISOString(), status: null });
    await at.answer(measured([VISIBLE]));
    expect(await at.wanted()).toEqual([]);
    expect((await at.read(human(OWNER), readId)).item).toMatchObject({ read_id: readId, status: MACHINE_WIDE });
    // 後から届いた別の測定で、読んだ値を変えない
    await at.answer(measured([]));
    expect((await at.read(human(OWNER), readId)).item["status"]).toMatchObject({ sessions: [{ session_id: SES }] });
  });

  it.each([false, true])("頼んでから 10 分を過ぎると、頼みも結果も、無い受付の ID と同じ答えになる（結果が届いた後: %s）", async (isAnswered) => {
    const at = setup();
    const readId = await at.ask(human(OWNER));
    if (isAnswered) await at.answer(measured([VISIBLE]));
    at.now.ms += 599_000;
    expect(await at.read(human(OWNER), readId)).toMatchObject({ ok: true });
    at.now.ms += 1_000;
    expect(await at.wanted()).toEqual([]);
    expect(await at.read(human(OWNER), readId)).toEqual(await at.read(human(OWNER), UNKNOWN_READ));
    expect(await at.read(human(OWNER), readId)).toEqual(NOT_FOUND);
  });

  it("ほかの主体の受付には、無い受付の ID と同じ答えを返す。同じ本人の別の委任と、本人と委任の間も同じ", async () => {
    const at = setup();
    const callers = [human(OWNER), mission(OWNER), delegated(), delegated({ n: 10 })];
    for (const asker of callers) {
      const readId = await at.ask(asker);
      await at.answer(measured([VISIBLE]));
      for (const other of callers) {
        if (other === asker) expect(await at.read(other, readId)).toMatchObject({ ok: true, item: { status: MACHINE_WIDE } });
        else expect(await at.read(other, readId)).toEqual(await at.read(other, UNKNOWN_READ));
      }
    }
  });

  it.each([
    ["つながっていない", { machine: { last_heartbeat_at: "2026-01-01T00:00:00.000Z" } }, "machine_offline"],
    ["送信を一時停止している", { machine: { paused: true } }, "machine_offline"],
    ["機能を名乗らない版", { features: ["machine_status"] }, "runtime_outdated"],
  ])("%s所有PC では断り、頼まない", async (_name, options, reason) => {
    const at = setup(options);
    expect(await at.read(human(OWNER))).toEqual(refusal(409, reason));
    expect(at.rows()).toEqual([]);
  });

  it("トグル status_panel が既定（Off）の間は、頼みも読み直しも feature_disabled で断り、頼みを残さない", async () => {
    const at = setup({ on: false });
    for (const caller of [human(OWNER), delegated()]) {
      expect(await at.read(caller)).toEqual(refusal(404, "feature_disabled"));
      expect(await at.read(caller, UNKNOWN_READ)).toEqual(refusal(404, "feature_disabled"));
    }
    expect(at.rows()).toEqual([]);
  });
});

describe("読める主体", () => {
  it("ほかの人の所有PC には、無い ID と同じ答えを返し、頼まない", async () => {
    const at = setup();
    for (const caller of [human(MEMBER), delegated({ user: MEMBER })]) {
      expect(await at.read(caller, undefined, UNKNOWN_MCH)).toEqual(NOT_FOUND);
      expect(await at.read(caller)).toEqual(NOT_FOUND);
    }
    expect(at.rows()).toEqual([]);
  });

  it("「自分の手元のマシン」を選んでいない本人の委任には、無い ID と同じ答えを返し、頼まない。選んだ委任は読める", async () => {
    const at = setup();
    const without = delegated({ local: false });
    expect(await at.read(without, undefined, UNKNOWN_MCH)).toEqual(NOT_FOUND);
    expect(await at.read(without)).toEqual(NOT_FOUND);
    expect(at.rows()).toEqual([]);
    expect(await at.reading(delegated(), measured([VISIBLE]))).toMatchObject(MACHINE_WIDE);
  });

  it("頼んだ後に範囲を狭めると、狭めた後の範囲で見えるものだけを返し、「自分の手元のマシン」を外すと無い ID と同じになる", async () => {
    const at = setup();
    const readId = await at.ask(delegated({ projects: [PRJ, HOME] }));
    await at.answer(measured([VISIBLE, session(HOME_SES, 5)]));
    const idsOf = async (principal: Principal) => ((await at.read(principal, readId)).item["status"] as MachineStatusReading).sessions?.map(({ session_id }) => session_id);
    expect(await idsOf(delegated({ projects: [PRJ, HOME] }))).toEqual([SES, HOME_SES]);
    expect(await idsOf(delegated())).toEqual([SES]);
    expect(await at.read(delegated({ local: false }), readId)).toEqual(NOT_FOUND);
  });
});

describe("見せるセッションの範囲と合計", () => {
  it("本人には、全部のセッションを足した合計と、行と、A/B テストの状況を返す", async () => {
    const at = setup();
    const status = await at.reading(human(OWNER), measured([VISIBLE, session(HOME_SES, 5), session(LOST_SES, 7, { running: false })], { docker: DOCKER }));
    expect(status).toEqual({
      ...MACHINE_WIDE,
      docker: DOCKER,
      containers: { sessions: { running: 2, stopped: 1 }, nd_factory: 2 + 1 + 5 + 7, others: 3 },
      roles: { counts: { organizer: of(6, 6), butler: of(0, 0), referee: of(0, 6), worker: of(6, 12), other: of(0, 0) }, total: of(12, 24), complete: true },
      comparisons: [SES, HOME_SES, LOST_SES].map((session_id, k) => ({ session_id, ...session(session_id, [1, 5, 7][k]!).comparisons![0] })),
      sessions: [VISIBLE, session(HOME_SES, 5), session(LOST_SES, 7, { running: false })].map(({ comparisons: _comparisons, ...row }) => row),
    });
  });

  // 混ざると、行・コンテナの数・役ごとの数・数えられなかった印・A/B テストの状況・載せきれなかった数のどれかが変わる
  it.each([
    ["ndf-home のセッション", HOME_SES],
    ["API に行が無く見分けられないセッション", LOST_SES],
  ])("委任への答えは、%sが初めから無いときと、まったく同じになる", async (_name, hiddenId) => {
    const at = setup();
    const without = await at.reading(delegated(), measured([VISIBLE]));
    for (const hidden of [session(hiddenId, 5), session(hiddenId, 5, { roles: null }), session(hiddenId, 5, { running: false })]) {
      expect(await at.reading(delegated(), measured([VISIBLE, hidden]))).toEqual(without);
    }
    expect(await at.reading(delegated(), measured([VISIBLE, session(hiddenId, 5)], { other_containers: { nd_factory: 4, others: 3, foreign_sessions: 2 }, sessions_remaining: 3 }))).toEqual(without);
    expect(JSON.stringify(without)).not.toContain(hiddenId);
  });

  it("見えるセッションが無い委任には、Docker の仮想マシンの値も、セッションの無い PC と同じ null にする", async () => {
    const at = setup();
    const without = await at.reading(delegated(), measured([], { docker: { memory: null, swap: null } }));
    expect(without).toMatchObject({ containers: { sessions: { running: 0, stopped: 0 }, nd_factory: 2 }, roles: { total: of(0, 0), complete: true }, comparisons: [], sessions: [] });
    expect(await at.reading(delegated(), measured([session(HOME_SES, 5)], { docker: DOCKER }))).toEqual(without);
  });

  it("そのプロジェクトを名指しで選んだ委任と本人には、ndf-home のセッションが出て、合計にも入る", async () => {
    const at = setup();
    for (const caller of [delegated({ projects: [PRJ, HOME] }), human(OWNER)]) {
      const status = await at.reading(caller, measured([VISIBLE, session(HOME_SES, 5)]));
      expect(status).toMatchObject({ containers: { sessions: { running: 2 } }, roles: { total: of(12, 24) }, sessions: [{ session_id: SES }, { session_id: HOME_SES }] });
      expect(status.comparisons).toHaveLength(2);
    }
  });

  it("数えられないセッションが一部なら complete を偽にし、すべてなら合計を null にする。一覧を読めなければ、数とセッションを null にする", async () => {
    const at = setup();
    const uncounted = session(HOME_SES, 5, { roles: null });
    expect((await at.reading(human(OWNER), measured([VISIBLE, uncounted]))).roles).toMatchObject({ total: of(2, 4), complete: false });
    expect((await at.reading(human(OWNER), measured([uncounted]))).roles).toBeNull();
    const remaining = await at.reading(human(OWNER), measured([VISIBLE], { sessions_remaining: 2 }));
    expect(remaining).toMatchObject({ roles: { complete: false }, sessions_remaining: 2 });
    expect(await at.reading(human(OWNER), measured([], { other_containers: null, sessions: null }))).toMatchObject({ containers: null, roles: null, comparisons: null, sessions: null, cpu: { cores: 9 } });
  });
});

describe("nd ランタイムとの受け渡し", () => {
  const READ = uuid(0x71);
  const seeded = { schema_version: 1, version: 1, incarnation: INC, pk: `MACHINE#${ENDPOINT_MCH}`, sk: `MACHINE_STATUS_READ#${READ}`, machine_id: ENDPOINT_MCH, read_id: READ, requester: OWNER, asked_at: AT, status: null, expire_at: 4_000_000_000 };
  const beat = async ({ features = "machine_status_read", on = true, over = {} }: { features?: string; on?: boolean; over?: Record<string, unknown> } = {}) => {
    const e = await newEnv();
    e.table.seed("local", seeded as never);
    if (on) e.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "status_panel", on, updated_at: AT }));
    const response = await send(e, { version: "2026.1226.100", features, body: heartbeatBody(over, e.key) });
    return { body: bodyOf(response), row: e.table.rows("local").find((row) => row["sk"] === seeded.sk) };
  };

  it("機能を名乗る版にだけ、ハートビートの応答で頼みを渡す。トグルが Off か、送信の一時停止の間は渡さない", async () => {
    expect((await beat()).body).toMatchObject({ machine_status_wanted: [READ] });
    for (const options of [{ features: "machine_status" }, { on: false }, { over: { paused: true } }]) expect((await beat(options)).body).not.toHaveProperty("machine_status_wanted");
  });

  it("ハートビートで届いた結果を受付に書き、その応答からは頼みを外す", async () => {
    const status = measured([VISIBLE]);
    const { body, row } = await beat({ over: { machine_status_result: { read_ids: [READ, UNKNOWN_READ], status } } });
    expect(row).toMatchObject({ status });
    expect(body).not.toHaveProperty("machine_status_wanted");
  });
});
