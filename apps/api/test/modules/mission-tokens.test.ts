import { missionTokenPlain, missionTokensResponse } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { machineCodec, type MachineRow, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { authenticate, type AuthReaders } from "@nd-factory/core/auth";
import { createClock } from "@nd-factory/core/clock";
import type { Id } from "@nd-factory/core/ids";
import { createLogger } from "@nd-factory/core/log";
import { createOpeningKey } from "@nd-factory/core/sealed-code";
import { describe, expect, it } from "vitest";
import { createMissionReader } from "../../src/modules/local/mission-tokens.ts";
import { createApprovalMachineRoutes } from "../../src/modules/decisions/index.ts";
import { createLocalMachineRoutes } from "../../src/modules/local/index.ts";
import { createMachineHandler } from "../../src/modules/machines/index.ts";
import { bodyOf, machineRowNow, NOW, newEnv, register, send } from "./machine-harness.ts";
import { INC, MCH, MCH2, MEMBER, MEMBER_MCH, OWNER, SES, TEAM, uuid, world } from "./world.ts";

// ミッションの証明の発行と、発行した証明の認証（docs/nd-factory/mission-freedom.md の「証明の発行」）。
// マシンの経路と本物の読み手を、同じ偽の表の上で動かす

const AT = "2026-12-11T00:00:00.000Z";
const HOUR = 3_600_000;
const MISSION = { theme_id: `thm_${uuid(1)}`, web: false, mission: true } as const;
const ROW_KEY = { pk: `USER#${OWNER}`, sk: `MISSION#${SES}` };

async function setup({ on = true, features = "mission,mission_token" }: { on?: boolean | null; features?: string } = {}) {
  const w = world();
  const e = await newEnv();
  for (const name of ["teams", "projects"] as const) for (const row of w.table.rows(name)) e.table.seed(name, row);
  if (on !== null) e.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "mission_token", on, updated_at: AT }));
  const session = (over: Partial<SessionContainerRow> = {}) => {
    w.session({ consultation: MISSION, created_at: AT, ...over });
    e.table.seed("local", w.table.row("local", { pk: `MACHINE#${over.machine_id ?? MCH}`, sk: `CONTAINER#${SES}` })!);
  };
  session();

  const lines: string[] = [];
  const handler = createMachineHandler({ ...e.deps, logFor: (context) => createLogger(context, (line) => lines.push(line)) }, createLocalMachineRoutes(e.localDeps), createApprovalMachineRoutes({ github: null }));
  const { token, nonce: first } = await register(e);
  let nonce = first;
  const key = await createOpeningKey("mission-token");
  const ask = async (over: object = {}) => {
    const response = await send({ ...e, handler }, { path: "/v1/machine/mission_tokens/create", body: { session_id: SES, generation: 1, public_key: key.publicKey, ...over }, token, nonce, features });
    nonce = response.headers["DPoP-Nonce"] ?? nonce;
    return response;
  };
  const sealedOf = async (over: object = {}) => missionTokensResponse.parse(bodyOf(await ask(over))).sealed;
  const issue = async () => missionTokenPlain.parse(JSON.parse(await key.open((await sealedOf())!)));

  const readers = { mission: createMissionReader(e.userDb) } as AuthReaders;
  const auth = (bearer: string) =>
    authenticate({ endpoint: "user", operation: "teams.list", token: bearer }, { cognito: null, webhookSecret: null, readers, db: e.userDb, seatsOf: async () => [], clock: createClock(() => e.clock.ms) });
  const passes = async (bearer: string) => (await auth(bearer)).ok;
  const audits = () => e.table.rows("audit").filter((row) => row["operation"] === "machine.mission_tokens.create");
  const machine = (over: Partial<MachineRow>) => e.table.seed("local", writeRow(machineCodec, { ...(machineRowNow(e) as MachineRow), ...over }));
  return { e, lines, session, ask, sealedOf, issue, auth, passes, audits, machine, row: () => e.table.row("local", ROW_KEY) };
}

describe("ミッションの証明の発行", () => {
  it("動いているミッションのセッションに、持ち主とセッションの主体になる 1 時間の証明を、包んで返す", async () => {
    const t = await setup();
    const { token, expires_at } = await t.issue();
    expect(Date.parse(expires_at)).toBe(NOW + HOUR);
    expect(await t.auth(token)).toEqual({ ok: true, principal: { kind: "mission", userId: OWNER, sessionId: SES }, sessionRevokedAt: null });
    expect(t.audits()).toMatchObject([{ target_ids: expect.arrayContaining([SES]), result: { outcome: "ok", reasons: [] } }]);
  });

  it("秘密の値は、行にも操作の記録にもログにも出ない", async () => {
    const t = await setup();
    const { token } = await t.issue();
    const secret = token.split(".")[2]!;
    expect(JSON.stringify([t.audits(), t.e.table.rows("local"), t.lines])).not.toContain(secret);
  });

  it("トグルを決めていなければ発行し、切ると 404 で、断ったことだけを記録に残す", async () => {
    expect((await (await setup({ on: null })).issue()).token).toContain(SES);
    const t = await setup({ on: false });
    const response = await t.ask();
    expect([response.statusCode, bodyOf(response)["reason"]]).toEqual([404, "feature_disabled"]);
    expect(t.row()).toBeUndefined();
    expect(t.audits()).toMatchObject([{ result: { outcome: "rejected", status: 404, reasons: ["feature_disabled"] } }]);
  });

  it("受け取れると知らせない前の nd ランタイムには発行しない", async () => {
    const t = await setup({ features: "mission,account_secrets" });
    expect(await t.sealedOf()).toBeNull();
    expect(t.row()).toBeUndefined();
    expect(t.audits()).toMatchObject([{ result: { reasons: ["mission_token_unavailable"] } }]);
    expect(t.lines.join("\n")).toContain("runtime_unsupported");
  });

  it.each<[string, Partial<SessionContainerRow>]>([
    ["開発のセッション", { consultation: undefined }],
    ["ミッションでない相談のセッション", { consultation: { theme_id: MISSION.theme_id, web: false } }],
    ["止めている途中", { state: "stopping", instruction: "stop" }],
    ["止めたセッション", { state: "stopped" }],
    ["再開の途中", { state: "resuming", instruction: "start" }],
    ["別の PC へ移したセッション", { state: "moved", moved_to: MCH2 }],
    ["前の世代の要求", { generation: 2 }],
  ])("%sには発行せず、理由を返さない", async (_what, over) => {
    const t = await setup();
    t.session(over);
    expect(await t.sealedOf()).toBeNull();
    expect(t.row()).toBeUndefined();
    expect(t.audits()).toMatchObject([{ result: { reasons: ["mission_token_unavailable"] } }]);
    expect(t.lines.join("\n")).toContain("not_live_mission");
  });

  it("ほかの人のマシンのセッションには発行しない", async () => {
    const t = await setup();
    // 頼むマシンの持ち主は OWNER。セッションは MEMBER のマシンにだけある
    await t.e.userDb.transactWrite([{ op: "delete", table: "local", key: { pk: `MACHINE#${MCH}`, sk: `CONTAINER#${SES}` }, condition: { kind: "exists", path: "pk" } } as never]);
    t.session({ machine_id: MEMBER_MCH });
    expect(await t.sealedOf()).toBeNull();
    expect(t.e.table.rows("local").filter((row) => String(row["sk"]).startsWith("MISSION#"))).toEqual([]);
  });

  it("持ち主がチームの席を失っていれば発行しない", async () => {
    const t = await setup();
    await t.e.userDb.transactWrite([{ op: "delete", table: "teams", key: { pk: `TEAM#${TEAM}`, sk: `SEAT#${OWNER}` }, condition: { kind: "exists", path: "pk" } } as never]);
    expect(await t.sealedOf()).toBeNull();
    expect(t.lines.join("\n")).toContain("no_seat");
  });
});

describe("発行した証明の認証", () => {
  it("1 時間で切れ、差し替えると新しい証明が通る。1 つ前の証明は自分の期限まで通り、2 つ前は通らない", async () => {
    const t = await setup();
    const first = await t.issue();
    t.e.clock.ms += HOUR - 1;
    expect(await t.passes(first.token)).toBe(true);
    const second = await t.issue();
    expect([await t.passes(first.token), await t.passes(second.token)]).toEqual([true, true]);
    t.e.clock.ms += 1;
    expect([await t.passes(first.token), await t.passes(second.token)]).toEqual([false, true]);
    await t.issue();
    const fourth = await t.issue();
    expect([await t.passes(second.token), await t.passes(fourth.token)]).toEqual([false, true]);
  });

  it("セッションを止めると期限の前でも通らず、再開しても前の証明は通らないまま、新しい証明だけが通る", async () => {
    const t = await setup();
    const { token } = await t.issue();
    for (const state of ["stopping", "stopped", "failed", "resuming"] as const) {
      t.session({ state });
      expect(await t.passes(token)).toBe(false);
    }
    t.session({ resumed_at: new Date(NOW + 1_000).toISOString() });
    expect(await t.passes(token)).toBe(false);
    const next = await t.issue();
    expect([await t.passes(token), await t.passes(next.token)]).toEqual([false, true]);
  });

  it("動いている間の指示で世代が進んでも、証明は通る", async () => {
    const t = await setup();
    const { token } = await t.issue();
    t.session({ generation: 2, instruction: "push" });
    expect(await t.passes(token)).toBe(true);
  });

  it.each(["suspended", "deleted"] as const)("マシンが %s なら通らない", async (state) => {
    const t = await setup();
    const { token } = await t.issue();
    t.machine({ state });
    expect(await t.passes(token)).toBe(false);
  });

  it("ほかの利用者かセッションの ID に書き換えた証明は通らない", async () => {
    const t = await setup();
    const { token } = await t.issue();
    for (const forged of [token.replace(OWNER, MEMBER as Id<"usr">), token.replace(SES, `ses_${uuid(0x52)}`)]) expect(await t.passes(forged)).toBe(false);
  });
});
