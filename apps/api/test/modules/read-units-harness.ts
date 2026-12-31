import type { ApprovalMaterial } from "@nd-factory/contracts/rows/decisions";
import { openApprovalCodec } from "@nd-factory/contracts/rows/decisions";
import { localInputCodec, localSessionCodec, type LocalSessionRow, type MachineRow, sessionContainerCodec, sessionQueueCodec, statusCodec } from "@nd-factory/contracts/rows/local";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { projectCodec } from "@nd-factory/contracts/rows/projects";
import { seatCodec } from "@nd-factory/contracts/rows/teams";
import type { AuthSetup } from "@nd-factory/core/auth";
import type { StoredRow, TableName } from "@nd-factory/core/db";
import { createHash } from "node:crypto";
import { approvalItems } from "../../src/modules/decisions/items.ts";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { createAuthReaders } from "../../src/modules/users/readers.ts";
import { id, INC, MCH, MCH2, OWNER, PRJ, T0, TEAM, uuid, world } from "./world.ts";

// 1 回の要求の読み取り単位を、偽の表の行の大きさから DynamoDB の数え方で数える（列を絞っても減らない。強整合は 4 KB ごとに 1、結果整合はその半分）。
// 大きさは JSON の長さで見積もる。バイト列は、そのままの長さで数える

const KB = 1024;
const sizeOf = (row: unknown): number => Buffer.byteLength(JSON.stringify(row, (_key, value: unknown) => (value instanceof Uint8Array ? "x".repeat(value.length) : value)));
const unitsOf = (bytes: number, consistent: boolean): number => Math.ceil(Math.max(1, bytes) / (4 * KB)) * (consistent ? 1 : 0.5);

// 行の種類。ソートキーの頭と、会話の行だけの索引は索引の名前
const kindOf = (table: TableName, row: StoredRow): string => `${table} ${String(row["sk"] ?? "-").split("#")[0]}`;

type ReadKind = { rows: number; bytes: number; units: number };
export type Meter = { units: number; readonly kinds: Record<string, ReadKind> };

type World = ReturnType<typeof world>;
type Db = World["db"];

/** 渡した Db の読みに数えを挟む。要求ごとに db を読む呼び手のために、同じ物の中身を差し替える */
export function meterOf(db: Db): Meter {
  const meter: Meter = { units: 0, kinds: {} };
  const { get, query, queryIndex, queryNewIndex, getMany } = db;
  const add = (kind: string, rows: readonly unknown[], consistent: boolean): void => {
    const bytes = rows.reduce<number>((sum, row) => sum + sizeOf(row), 0);
    const units = unitsOf(bytes, consistent);
    meter.units += units;
    const held = (meter.kinds[kind] ??= { rows: 0, bytes: 0, units: 0 });
    Object.assign(held, { rows: held.rows + rows.length, bytes: held.bytes + bytes, units: held.units + units });
  };
  Object.assign(db, {
    get: async (table, key, consistent) => {
      const row = await get(table, key, consistent);
      add(kindOf(table, { sk: key.sk }), row === null ? [] : [row], consistent);
      return row;
    },
    getMany: async (table, keys, consistent, columns) => {
      // 受け取る列でなく、行の全体の大きさで数える
      for (const key of keys) {
        const row = await get(table, key, consistent);
        add(kindOf(table, { sk: key.sk }), row === null ? [] : [row], consistent);
      }
      return getMany(table, keys, consistent, columns);
    },
    query: async (table, keyCond, opts) => {
      const page = await query(table, keyCond, opts);
      const sort = keyCond.sort;
      const prefix = sort?.op === "begins_with" ? sort.value : sort?.op === "between" ? sort.low : "-";
      add(kindOf(table, { sk: prefix }), page.items, opts.consistent);
      return page;
    },
    queryIndex: async (table, index, keyCond, opts) => {
      const page = await queryIndex(table, index, keyCond, opts);
      add(`${table} 索引 ${index}`, page.items, false);
      return page;
    },
    queryNewIndex: async (table, index, keyCond, opts) => {
      const page = await queryNewIndex(table, index, keyCond, opts);
      add(`${table} 索引 ${index}`, page?.items ?? [], false);
      return page;
    },
  } satisfies Partial<Db>);
  return meter;
}

// ---- 実際に近い量のデータ（#2940・#3324） ----
// 行の数と大きさは、直す前のコードで数えた値が、検証環境で操作ごとに測った 1 回あたりの値（2026-12-28）の前後 2 割に入るように置いた。検証環境の行を写したものではない

type Table = Pick<World["table"], "seed">;

export const DAY = 86_400_000;
export const isoOf = (ms: number): string => new Date(ms).toISOString();
export const sesOf = (n: number) => `ses_${uuid(0x1000 + n)}` as const;
const keyOf = (n: number): string => createHash("sha256").update(String(n)).digest("hex");
// 圧縮しても縮まない文（承認資料は gzip で縮めて置くので、縮む文では大きさが合わない）
const noise = (bytes: number): string => Array.from({ length: Math.ceil(bytes / 48) }, (_, n) => createHash("sha384").update(`noise-${n}`).digest("base64").replaceAll(/[^a-zA-Z]/g, " ")).join("");

// 持ち主の席のあるチームと、そこに割り当てたプロジェクトの数。ほとんど何も読まない操作（feature_flags.get など）も 1 回 約 17 単位を読んでいたことから置いた
const TEAMS = 3;
const PROJECTS = 7;
export const PROJECT_IDS = [PRJ, ...Array.from({ length: PROJECTS - 1 }, (_, n) => id("prj", 0x100 + n))];

function seedScope(w: World): void {
  const at = isoOf(T0);
  const teams = [TEAM, ...Array.from({ length: TEAMS - 1 }, (_, n) => id("team", 0x100 + n))];
  for (const team_id of teams.slice(1)) w.table.seed("teams", writeRow(seatCodec, { schema_version: 1, version: 1, incarnation: INC, team_id, user_id: OWNER, role: "owner", added_at: at }));
  for (const [n, project_id] of PROJECT_IDS.slice(1).entries()) w.table.seed("projects", writeRow(projectCodec, { schema_version: 1, version: 1, incarnation: INC, project_id, name: `acme-${n}`, current_team_id: teams[n % TEAMS], running_sprints: 0, gh_token_generation: 0, created_at: at }));
}

/** 人のログインの認証。token の照らしだけを偽にし、対応の行と取り消しの行は表から読む */
export const loginOf = ({ db, deps: { clock } }: World, userId = OWNER): AuthSetup => {
  const noCognito = { getUser: async () => null } as unknown as Parameters<typeof createAuthReaders>[1];
  return {
    cognito: async () => ({ ok: true, value: { sub: `sub-${userId}`, username: "acme", authTime: T0 / 1000, originJti: "session-1" } }),
    clock,
    readers: createAuthReaders(db, noCognito, { google: "Google", github: "GitHub" }),
  } as unknown as AuthSetup;
};

export const RUNNING = 10;
const STOPPED = 20;
// 1 つのセッションの中の会話（オーガナイザーと Issue の実行）と、その下のサブエージェントの会話
const TALKS = 2;
const SUBAGENTS = 3;
// 行を消したセッションの数。会話の行は 30 日残る。これより多く置く分は、テストを軽く保つためにサブエージェントの会話を持たせない（一覧は索引の候補だけを読み、量の 1 割に満たない）
const DELETED = 22;

type Where = { readonly machine_id: MachineRow["machine_id"]; readonly now: number; readonly incarnation: string };

function seedTalks(table: Table, { machine_id, now, incarnation }: Where, container: number, talks: number, subagents = SUBAGENTS): void {
  for (let talk = 0; talk < talks; talk += 1) {
    const at = isoOf(now - DAY + container * 1_000);
    const base = { schema_version: 1 as const, version: 1, incarnation, machine_id, container_id: sesOf(container), session_id: `talk-${talk}`, expire_at: Math.floor((now + 29 * DAY) / 1000) };
    const files = Object.fromEntries(Array.from({ length: 2 }, (_, n) => [`${"ab".repeat(8)}-${n}`, { next_offset: 1_000_000, last: { offset: 990_000, length: 10_000, sha256: keyOf(n) }, last_at: at }]));
    const row: LocalSessionRow = { ...base, name: "acme", role: talk === 0 ? "organizer" : "conductor", started_at: at, files, next_seq: now, last_chunk_at: at, open_questions: [], state: { kind: "waiting", at }, ndf_version: "12.20.4" };
    table.seed("local", writeRow(localSessionCodec, { ...row, listed_container_id: base.container_id }));
    table.seed("local", writeRow(statusCodec, { ...base, status: { schema: 1 }, received_at: at }));
    for (let n = 0; n < subagents; n += 1) table.seed("local", writeRow(localSessionCodec, { ...row, agent_id: `agent-${n}` }));
  }
}

// 動いているセッションの中の、終わった会話。会話の量が多くなるか、NDF を入れ替えるたびに続きの会話へ替わり、前の会話は 30 日残る（#2950）
function seedEnded(table: Table, { machine_id, now, incarnation }: Where, container: number, count: number): void {
  for (let n = 0; n < count; n += 1) {
    const at = isoOf(now - 2 * DAY - (count - n) * 3_600_000);
    const base = { schema_version: 1 as const, version: 1, incarnation, machine_id, container_id: sesOf(container), session_id: `ended-${n}`, expire_at: Math.floor((now + 20 * DAY) / 1000) };
    const row: LocalSessionRow = { ...base, name: "acme", role: "organizer", started_at: at, files: {}, next_seq: now, last_chunk_at: at, open_questions: [], state: { kind: "ended", at }, ndf_version: "12.20.4", ...(n === 0 ? {} : { continues: `ended-${n - 1}` }) };
    table.seed("local", writeRow(localSessionCodec, { ...row, listed_container_id: base.container_id }));
    table.seed("local", writeRow(statusCodec, { ...base, status: { schema: 1 }, received_at: at }));
    for (let k = 0; k < SUBAGENTS; k += 1) table.seed("local", writeRow(localSessionCodec, { ...row, agent_id: `agent-${k}` }));
  }
}

function seedContainer(table: Table, { machine_id, now, incarnation }: Where, n: number, state: "running" | "stopped", isSplit: boolean): void {
  const at = isoOf(now - DAY);
  // リポジトリのブランチの一覧（30 本）が大きさの多くを占める。分けた形の行（isSplit）は持たない
  const repository_facts = { ndf: true, ...(isSplit ? {} : { branches: Array.from({ length: 30 }, (_, k) => `run/${k}-${"b".repeat(50)}`) }) };
  table.seed("local", writeRow(sessionContainerCodec, { schema_version: 1, version: 1, incarnation, machine_id, session_id: sesOf(n), project_id: PRJ, team_id: TEAM, repository: "acme/Web", branch: null, name: `acme-${n}`, short_id: n + 1, repository_facts, state, step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, created_at: at, updated_at: at }));
}

// 2 秒ごとに要求を送る PC の行の、大きさの多くを占める列。使った proof の ID は 10 分ぶん、状態の行のキーは上限の 256 個
export const busyMachine = (now: number): Pick<MachineRow, "recent_jtis" | "status_keys"> => ({
  recent_jtis: Array.from({ length: 300 }, (_, n) => `${now - 700_000 - n}:${uuid(n)}`),
  status_keys: Object.fromEntries(Array.from({ length: 256 }, (_, n) => [`${sesOf(n % (RUNNING + STOPPED))}#talk-${n}`, now - n])),
});

export function seedSessions(table: Table, where: Where, deleted = DELETED, endedTalks = 0, isSplit = false): void {
  for (let n = 0; n < RUNNING + STOPPED; n += 1) seedContainer(table, where, n, n < RUNNING ? "running" : "stopped", isSplit);
  for (let n = 0; n < RUNNING + STOPPED + deleted; n += 1) seedTalks(table, where, n, TALKS, n < RUNNING + STOPPED + DELETED ? SUBAGENTS : 0);
  for (let n = 0; n < RUNNING; n += 1) seedEnded(table, where, n, endedTalks);
}

/** listed が偽なら、会話の行を一覧の索引に載せる前のマシン。endedTalks は、動いているセッション 1 本ごとの終わった会話の数 */
export function realWorld(options: { deleted?: number; stoppedTalks?: number; endedTalks?: number; listed?: boolean } & Parameters<typeof world>[0] = {}): World {
  const w = world(options);
  seedScope(w);
  const machine = { ...busyMachine(T0), ...(options.listed === false ? {} : { sessions_listed: true as const }) };
  w.machine(MCH, OWNER, machine);
  w.machine(MCH2, OWNER, machine);
  const where = { machine_id: MCH, now: T0, incarnation: INC };
  seedSessions(w.table, where, options.deleted, options.endedTalks);
  if (options.stoppedTalks !== undefined) seedTalks(w.table, where, RUNNING, options.stoppedTalks);
  return w;
}

/** failed は、失敗した項目を持つセッションの数。失敗があると、その捌きのために会話と入力の行も読む */
export function seedQueues(w: World, failed = 0): object[] {
  const at = isoOf(T0);
  const steps = Array.from({ length: 12 }, (_, n) => ({ id: `step-${n}`, label: "実装する工程", state: "done", seconds: 60, retries: 0, output: null }));
  return Array.from({ length: 8 }, (_, n) => {
    const place = { machine_id: MCH, session_id: sesOf(n) };
    const items = Array.from({ length: 12 }, (_, k) => ({ kind: "issue", repo: "web", name: `#${k + 1}`, result: n < failed && k === 0 ? "stuck" : "waiting", reason: "ほかの Issue の完了を待っている", title: "作業の題".repeat(8), position: k + 1, waits: [] }));
    const runs = Array.from({ length: 6 }, (_, k) => ({ repo: "web", issue: 100 + k, title: "作業の題".repeat(8), result: "merged", step: null, reason: null, pr: 200 + k, usd: 1, started_at: at, updated_at: at, steps }));
    w.table.seed("local", writeRow(sessionQueueCodec, { schema_version: 1, version: 1, incarnation: INC, ...place, queue: { status_version: "1", state: "running", concurrency: 5, running: 1, items, runs } as never, received_at: at, expire_at: Math.floor((T0 + DAY) / 1000) }));
    return place;
  });
}

// 送った文は 24 時間残る。sent は、読むセッションが送ったもの（ほかのセッションの会話への文）の数
export function seedInputs(w: Pick<World, "table">, count: number, sentCount = 2): void {
  for (let n = 0; n < count; n += 1) {
    const sent = n < sentCount ? { origin: "session_message" as const, from_session: { session_id: sesOf(0), short_id: 1, request_id: uuid(n) } } : {};
    w.table.seed("local", writeRow(localInputCodec, { schema_version: 2, version: 1, incarnation: INC, machine_id: MCH, input_id: `inp_${uuid(n)}`, container_id: sesOf(1), session_id: "talk-0", question_id: null, answers: ["文".repeat(550)], state: "delivered", created_at: isoOf(T0), expire_at: Math.floor((T0 + DAY) / 1000), ...sent } as never));
  }
}

const HEAD = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
export const pullRequest = (async () => ({ head_sha: HEAD, ci: "success", state: "open", merged: false })) as unknown as GithubApp["pullRequest"];

const APPROVALS = 12;

export async function seedApprovals(w: World): Promise<void> {
  const material: ApprovalMaterial = { summary: "承認する", design_review: null, diff: noise(60_000), merge: { pulls: [], head: HEAD, into: "main", deploys_checked: [], risks: [], reask: null }, unknown_fields: [], truncated: [] };
  for (let n = 0; n < APPROVALS; n += 1) {
    const approval_id = `apr_${uuid(n)}` as const;
    const digest = keyOf(n);
    const origin = { owner_id: OWNER, machine_id: MCH, container_id: sesOf(n), repository: "acme/Web" };
    await w.db.transactWrite(approvalItems({ approval_id, project_id: PRJ, origin, issue: `acme/web#${n + 1}`, pr: n + 100 } as never, { step: "approve", what: "マージする", digest, material } as never, isoOf(T0)));
    w.table.seed("decisions", writeRow(openApprovalCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: sesOf(n), digest, approval_id, project_id: PRJ } as never));
  }
}
