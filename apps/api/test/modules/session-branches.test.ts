import { DATA_FORMS } from "@nd-factory/contracts/data-form";
import { type SessionReport, sessionReport } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { SESSION_BRANCHES_FORM, sessionCarryCodec, sessionCarryExpireAt, sessionContainerCodec, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { sessionReportsCreate } from "../../src/modules/local/containers.ts";
import { bodyOf, heartbeatBody, MCH as ENDPOINT_MCH, newEnv, send, serverNonceOf } from "./machine-harness.ts";
import { splitBranches } from "./machine-split.ts";
import { human, INC, MCH, MCH2, OWNER, PRJ, SES, TEAM, world } from "./world.ts";

// ブランチの一覧を、セッションのコンテナの行から別の行へ分けて書く（#3664。docs/nd-factory/detail/database.md の「新しい形で書く前に選ぶ」）

const AT = "2026-12-01T00:00:00.000Z";
const REST = { ndf: true, github_login: "acme-user" };
const FACTS = { ...REST, branches: ["main", "feature/login"] };
const NEXT = { ...REST, branches: ["main", "feature/search"] };
const NO_STABLE = Number.POSITIVE_INFINITY;
const OLD_STABLE = SESSION_BRANCHES_FORM - 1;

type Reader = { readonly channel: "stable" | "dev"; readonly stableReads: number };
const SPLITS: [string, Reader][] = [
  ["安定版がまだ無い", { channel: "stable", stableReads: NO_STABLE }],
  ["安定版が新しい形を読める", { channel: "stable", stableReads: SESSION_BRANCHES_FORM }],
  ["安定版は読めないが、最新版の人である", { channel: "dev", stableReads: OLD_STABLE }],
];
const NEW_FORM = SPLITS[0]![1];
const OLD_FORM: Reader = { channel: "stable", stableReads: OLD_STABLE };

const setup = ({ channel, stableReads }: Reader, row: Partial<SessionContainerRow> = {}) => {
  const lines: string[] = [];
  const w = world({ stableReads });
  const user = { pk: `USER#${OWNER}`, sk: "USER" };
  w.table.seed("users", { ...w.table.row("users", user), ...user, release_channel: channel });
  w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "session_move", on: true, updated_at: AT }));
  for (const machine of [MCH, MCH2]) w.machine(machine, OWNER, { containers: "ready", runtime_features: ["session_move"] });
  w.session(row);
  // マシンの API の関数に許した表だけに触れる
  const machineDb = grantedDb(w.db);
  // 会話へ知らせる文の分（clock と audit）は、ここでは使われない
  const notice = { userId: OWNER, clock: w.clock, audit: () => Promise.reject(new Error("会話へは知らせない")) as never };
  const report = (said: object, { db = machineDb, machine = MCH }: { readonly db?: Db; readonly machine?: Id<"mch"> } = {}) =>
    sessionReportsCreate(db, machine, [{ session_id: SES, generation: containerOf(machine)?.["generation"], ...said } as SessionReport], w.now.ms, undefined, notice, createLogger({ request_id: "-", fn: "test", endpoint: "machine" }, (line) => lines.push(line)), stableReads);
  const containerOf = (machine: string = MCH) => w.table.row("local", { pk: `MACHINE#${machine}`, sk: `CONTAINER#${SES}` });
  const branchesOf = (machine: string = MCH) => w.table.row("local", { pk: `MACHINE#${machine}`, sk: `BRANCHES#${SES}` })?.["branches"];
  // 新しいセッションのダイアログが、ブランチを選ぶために読む一覧
  const listed = async (machine_id: string = MCH) => ((await w.read(human(OWNER), "session_containers.list", { machine_id, branches: true })).items as { repository_facts: unknown }[])[0]?.repository_facts;
  const move = async () => {
    const created_at = new Date(w.now.ms).toISOString();
    w.table.seed("local", writeRow(sessionCarryCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, session_id: SES as Id<"ses">, generation: 1, first_bytes: 100, rest_bytes: null, omitted: 0, recipients: [MCH2], created_at, purge_pending: "1", expire_at: sessionCarryExpireAt({ created_at }) }));
    return await w.call(human(OWNER), "session_containers.resume", { machine_id: MCH, session_id: SES, to_machine_id: MCH2 }, false);
  };
  return { ...w, machineDb, lines, report, containerOf, branchesOf, listed, move };
};

const STARTING: Partial<SessionContainerRow> = { state: "preparing", instruction: "start" };
const STOPPING: Partial<SessionContainerRow> = { state: "stopping", instruction: "stop", repository_facts: FACTS };
const STOPPED: Partial<SessionContainerRow> = { state: "stopped", repository_facts: FACTS };

it("書く形の番号は、分けた形で書き始めた番号以上で、読める範囲に入っている", () => {
  expect(SESSION_BRANCHES_FORM).toBeGreaterThan(45);
  expect(DATA_FORMS.writes).toBeGreaterThanOrEqual(SESSION_BRANCHES_FORM);
  expect(DATA_FORMS.reads.from).toBeLessThanOrEqual(DATA_FORMS.writes);
  expect(DATA_FORMS.reads.to).toBeGreaterThanOrEqual(DATA_FORMS.writes);
});

describe("新しいセッションの動いた知らせ", () => {
  it.each(SPLITS)("%s なら、一覧を分けた行だけに書き、選べるブランチは変わらない", async (_name, reader) => {
    const at = setup(reader, STARTING);
    expect(await at.report({ kind: "running", repository: FACTS })).toEqual(["recorded"]);
    expect(at.containerOf()?.["repository_facts"]).toEqual(REST);
    expect(at.branchesOf()).toEqual(FACTS.branches);
    expect(await at.listed()).toEqual(FACTS);
  });

  it("新しい形で書けなければ、前の形のまま書き、選べるブランチは変わらない", async () => {
    const at = setup(OLD_FORM, STARTING);
    expect(await at.report({ kind: "running", repository: FACTS })).toEqual(["recorded"]);
    expect(at.containerOf()?.["repository_facts"]).toEqual(FACTS);
    expect(at.branchesOf()).toBeUndefined();
    expect(await at.listed()).toEqual(FACTS);
  });

  it("書く形を選べなければ、前の形のまま書いて知らせを受け、警告を残す", async () => {
    const at = setup(NEW_FORM, STARTING);
    const db: Db = { ...at.machineDb, get: async (table, key, consistent) => (table === "users" ? Promise.reject(new Error("読めない")) : await at.machineDb.get(table, key, consistent)) };
    expect(await at.report({ kind: "running", repository: FACTS }, { db })).toEqual(["recorded"]);
    expect(at.containerOf()?.["repository_facts"]).toEqual(FACTS);
    expect(at.lines.map((line) => JSON.parse(line))).toMatchObject([{ level: "warn", error: "Error" }]);
  });

  it("マシンの API の経路でも、分けた形で書く", async () => {
    const e = await newEnv();
    const heartbeat = await send(e, { body: heartbeatBody({}, e.key) });
    e.table.seed("local", writeRow(sessionContainerCodec, { schema_version: 2, version: 1, incarnation: INC, machine_id: ENDPOINT_MCH, session_id: SES, project_id: PRJ, team_id: TEAM, repository: "acme/web", branch: null, state: "preparing", step: null, problem: null, unsaved: null, generation: 1, instruction: "start", confirmed: null, created_at: AT, updated_at: AT } as SessionContainerRow));
    const reported = await send(e, { path: "/v1/machine/session_reports/create", body: { reports: [{ session_id: SES, generation: 1, kind: "running", repository: FACTS }] }, token: bodyOf(heartbeat)["token"] as string, nonce: serverNonceOf(heartbeat) });
    expect(bodyOf(reported)["results"]).toEqual(["recorded"]);
    expect(e.table.row("local", { pk: `MACHINE#${ENDPOINT_MCH}`, sk: `CONTAINER#${SES}` })?.["repository_facts"]).toEqual(REST);
    expect(e.table.row("local", { pk: `MACHINE#${ENDPOINT_MCH}`, sk: `BRANCHES#${SES}` })?.["branches"]).toEqual(FACTS.branches);
  });
});

describe("候補に載せなかったブランチの残りの数（#4163）", () => {
  const CUT = { ...FACTS, branches_remaining: 12 };

  it.each([
    ["分けた形", NEW_FORM],
    ["前の形", OLD_FORM],
  ])("%s の行に残し、一覧に返す。次の知らせに無ければ消す", async (_name, reader) => {
    const at = setup(reader, STARTING);
    await at.report({ kind: "running", repository: CUT });
    expect(at.containerOf()?.["repository_facts"]).toMatchObject({ branches_remaining: 12 });
    expect(await at.listed()).toStrictEqual(CUT);
    at.session({ ...STARTING, repository_facts: at.containerOf()?.["repository_facts"] as SessionContainerRow["repository_facts"] });
    await at.report({ kind: "running", repository: FACTS });
    expect(await at.listed()).toStrictEqual(FACTS);
  });

  it("分けた一覧を頼まれずに読まなかったときは、残りの数も返さない", async () => {
    const at = setup(NEW_FORM, STARTING);
    await at.report({ kind: "running", repository: CUT });
    const { items } = await at.read(human(OWNER), "session_containers.list", { machine_id: MCH });
    expect((items as { repository_facts: unknown }[])[0]?.repository_facts).toStrictEqual({ ...REST, branches: [] });
  });
});

// 最初の 1 件の案内が、承認の範囲の段を決めるのに使う値（#4013）
describe("承認の範囲の値を持つ知らせ", () => {
  it.each<[string, Reader, object]>([
    ["3 つとも持ち、一覧を分けた形で書く", NEW_FORM, { phase: "early", approval_elsewhere: false, phase_recommended: "initial" }],
    ["3 つとも持ち、前の形で書く", OLD_FORM, { phase: "production", approval_elsewhere: true, phase_recommended: "production" }],
    ["一部だけを持つ", NEW_FORM, { approval_elsewhere: false }],
    ["前の nd ランタイムで、どれも持たない", NEW_FORM, {}],
  ])("%s なら、届いた値だけを残し、一覧に同じ値で返す", async (_name, reader, approval) => {
    const at = setup(reader, STARTING);
    const repository = { ...FACTS, ...approval };
    expect(sessionReport.safeParse({ session_id: SES, generation: 1, kind: "running", repository }).success).toBe(true);
    expect(await at.report({ kind: "running", repository })).toEqual(["recorded"]);
    expect(at.containerOf()?.["repository_facts"]).toMatchObject(approval);
    expect(await at.listed()).toStrictEqual(repository);
  });
});

describe("前の形のセッションの知らせ", () => {
  it.each<[string, Partial<SessionContainerRow>, object, typeof FACTS]>([
    ["新しい一覧を持つ", { ...STARTING, repository_facts: FACTS }, { kind: "running", repository: NEXT }, NEXT],
    ["一覧を持たない再開", { ...STARTING, repository_facts: FACTS }, { kind: "running" }, FACTS],
    ["止まった", STOPPING, { kind: "stopped" }, FACTS],
    ["一時停止から続いた（添えた一覧は使わない）", { state: "paused", instruction: "unpause", repository_facts: FACTS }, { kind: "running", repository: NEXT }, FACTS],
    ["シークレットを置けた", { repository_facts: FACTS, secrets_revision: 1 }, { kind: "secrets_placed", revision: 1 }, FACTS],
  ])("%s 知らせで、一覧を分けた行へ移す", async (_name, row, said, after) => {
    const at = setup(NEW_FORM, row);
    expect(await at.report(said)).toEqual(["recorded"]);
    expect(at.containerOf()?.["repository_facts"]).toEqual(REST);
    expect(at.branchesOf()).toEqual(after.branches);
    expect(await at.listed()).toEqual(after);
  });

  it("新しい形で書けなければ、移さない", async () => {
    const at = setup(OLD_FORM, STOPPING);
    expect(await at.report({ kind: "stopped" })).toEqual(["recorded"]);
    expect(at.containerOf()?.["repository_facts"]).toEqual(FACTS);
    expect(at.branchesOf()).toBeUndefined();
  });

  it("もう分けたセッションは、新しい形で書けない間も前の形へ戻さない", async () => {
    const at = setup(OLD_FORM, { ...STARTING, repository_facts: FACTS });
    splitBranches(at.table, MCH, SES);
    expect(await at.report({ kind: "running", repository: NEXT })).toEqual(["recorded"]);
    expect(at.containerOf()?.["repository_facts"]).toEqual(REST);
    expect(await at.listed()).toEqual(NEXT);
  });
});

describe("別の PC へ移すセッション", () => {
  it.each(SPLITS)("%s なら、移す先では一覧を分けた行だけに書く", async (_name, reader) => {
    const at = setup(reader, STOPPED);
    expect(await at.move()).toMatchObject({ ok: true });
    expect(at.containerOf(MCH2)?.["repository_facts"]).toEqual(REST);
    expect(at.branchesOf(MCH2)).toEqual(FACTS.branches);
    expect(await at.listed(MCH2)).toEqual(FACTS);
  });

  it("新しい形で書けなければ、移す先にも前の形のまま写す", async () => {
    const at = setup(OLD_FORM, STOPPED);
    expect(await at.move()).toMatchObject({ ok: true });
    expect(at.containerOf(MCH2)?.["repository_facts"]).toEqual(FACTS);
    expect(at.branchesOf(MCH2)).toBeUndefined();
    expect(await at.listed(MCH2)).toEqual(FACTS);
  });

  it("移す先が前の形のまま失敗を知らせても、一覧を分けた行へ移す", async () => {
    const at = setup(NEW_FORM, STOPPED);
    await at.move();
    at.table.seed("local", { ...at.containerOf(MCH2), repository_facts: FACTS } as never);
    expect(await at.report({ kind: "failed", step: "access", problem: { code: "repo_not_writable", text: "" } }, { machine: MCH2 })).toEqual(["recorded"]);
    expect(at.containerOf(MCH2)).toMatchObject({ state: "moved", repository_facts: REST });
    expect(at.branchesOf(MCH2)).toEqual(FACTS.branches);
  });
});
