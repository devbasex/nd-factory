import type { SecretScanResultsRequest, SecretTransferPlanOutcome, SecretTransferPlanRequest } from "@nd-factory/contracts/machine-endpoint";
import { SECRET_SCAN_BATCH_MAX } from "@nd-factory/contracts/machine-endpoint";
import { SECRET_SCAN_TTL_SECONDS, secretScanCodec, secretScanKey, type SecretScanRow, secretTransferPlan, type SessionContainerRow, type SettingPlanRow } from "@nd-factory/contracts/rows/local";
import type { Clock } from "@nd-factory/core/clock";
import { cond, putIfAbsent, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId } from "@nd-factory/core/ids";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import { load, loadAll } from "../projects/rows.ts";
import { isSolo } from "../teams/teams.ts";
import { readContainer } from "./containers.ts";
import { type AskAudit, askConversationWrites, conversationOf } from "./queue-asks.ts";
import { readSessions } from "./rows.ts";
import type { LocalDeps } from "./index.ts";
import { ownerMachine } from "./inputs.ts";
import { openPlansOf, planWrites } from "./setting-plans.ts";
import { isExpired } from "./rows.ts";
import { wakeMachines } from "./wake.ts";

// PC の認証情報の候補を探す（#1505。docs/nd-factory/secret-transfer.md の「操作と行」）。持ち主の 2 つの操作と、エンドポイント machine が照合の後に呼ぶ 3 つの部品。
// 操作は依頼の行を残すだけで、探すのはマシンの nd ランタイムである。候補は名前・種類・場所・大きさ・推す扱いだけを持ち、値は形の上で受けない。
// 名前と場所はログにも操作の記録にも出さない

const NOT_FOUND: HandlerOutput = { result: { ok: false, status: 404, reason: "not_found" }, writes: [] };

const readScans = async (db: Db, machineId: string): Promise<SecretScanRow[]> => (await loadAll<SecretScanRow>(db, secretScanCodec, `MACHINE#${machineId}`, "SECRET_SCAN#", "local")).map((l) => l.row);
export const readScan = async (db: Db, machineId: string, scanId: string): Promise<SecretScanRow | null> => (await load<SecretScanRow>(db, secretScanCodec, secretScanKey({ machine_id: machineId, scan_id: scanId }), "local"))?.row ?? null;

// マシンが候補を返すのを待っている、期限の内の依頼
const isDue = (row: SecretScanRow, nowMs: number): boolean => row.state === "requested" && !isExpired(row.expire_at, nowMs);

/** 探した結果の案。設定の案の行から引き、無ければ、前の版が探した結果の行に書いた案を返す */
function planOf(row: Omit<SecretScanRow, "incarnation" | "schema_version">, plans: readonly SettingPlanRow[]) {
  for (const { plan_id, session_id, created_at, changes } of plans) {
    for (const { change, state } of changes) {
      if (change.kind !== "secret_transfer" || change.scan_id !== row.scan_id) continue;
      return { ...secretTransferPlan.parse({ session_id, entries: change.entries, created_at }), plan_id: state === "open" ? plan_id : null };
    }
  }
  return row.plan === undefined ? null : { ...row.plan, plan_id: null };
}

// フロントに出す探した結果
function scanView(row: Omit<SecretScanRow, "incarnation" | "schema_version">, plans: readonly SettingPlanRow[] = []) {
  return {
    scan_id: row.scan_id,
    machine_id: row.machine_id,
    state: row.state,
    candidates: row.candidates,
    scanned_at: row.scanned_at,
    plan: planOf(row, plans),
    created_at: row.created_at,
    expires_at: new Date(row.expire_at * 1000).toISOString(),
  };
}

// 期限の内の探した結果を、新しい順に返す
const listHandler: Handler = async (raw, ctx) => {
  const machine = await ownerMachine(ctx, (raw as { readonly machine_id?: unknown }).machine_id);
  if (machine === null) return NOT_FOUND;
  const nowMs = ctx.clock.epochMs();
  const scans = (await readScans(ctx.db, machine.machine_id)).filter((row) => !isExpired(row.expire_at, nowMs)).sort((a, b) => (a.scan_id < b.scan_id ? 1 : -1));
  const plans = await openPlansOf(ctx.db, machine.user_id, nowMs);
  return { result: { ok: true, items: scans.map((row) => scanView(row, plans)), next_cursor: null }, writes: [] };
};

// 探す依頼を作り、マシンを起こす。まだ候補を返していない依頼があれば、新しく作らずにそれを返す（押し直しで依頼を積まない）
const createHandler =
  (deps: LocalDeps): Handler =>
  async (raw, ctx) => {
    const machine = await ownerMachine(ctx, (raw as { readonly machine_id?: unknown }).machine_id);
    if (machine === null) return NOT_FOUND;
    const nowMs = ctx.clock.epochMs();
    const wake = async (): Promise<void> => void (await wakeMachines(deps, ctx.db, machine.user_id as Id<"usr">, { type: "wake", machineId: machine.machine_id }));
    const open = (await readScans(ctx.db, machine.machine_id)).find((row) => isDue(row, nowMs));
    if (open !== undefined) return { result: { ok: true, item: scanView(open) }, writes: [], afterCommit: wake };
    const now = ctx.clock.iso();
    const row: Omit<SecretScanRow, "incarnation" | "schema_version"> = {
      version: 1,
      machine_id: machine.machine_id,
      scan_id: newId("scn", ctx.clock),
      state: "requested",
      candidates: [],
      scanned_at: null,
      created_at: now,
      updated_at: now,
      expire_at: Math.floor(nowMs / 1000) + SECRET_SCAN_TTL_SECONDS,
    };
    return { result: { ok: true, item: scanView(row) }, writes: [putIfAbsent({ table: "local", item: rowToCreate(secretScanCodec, row), onConflict: "fail" })], afterCommit: wake };
  };

export const secretScanHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  "secret_scans.list": listHandler,
  "secret_scans.create": createHandler(deps),
});

// ---- エンドポイント machine が照合の後に呼ぶ部品 ----

// まだ候補を返していない依頼があるか。読めなければ無いものとする（次のハートビートで知らせる）
export async function hasSecretScans(db: Db, machineId: Id<"mch">, nowMs: number): Promise<boolean> {
  try {
    return (await readScans(db, machineId)).some((row) => isDue(row, nowMs));
  } catch {
    return false;
  }
}

// マシンへ渡す依頼。古い順に、1 回に渡す上限まで
export async function secretScansList(db: Db, machineId: Id<"mch">, nowMs: number): Promise<{ scans: { scan_id: SecretScanRow["scan_id"] }[] }> {
  const due = (await readScans(db, machineId)).filter((row) => isDue(row, nowMs)).sort((a, b) => (a.scan_id < b.scan_id ? -1 : 1));
  return { scans: due.slice(0, SECRET_SCAN_BATCH_MAX).map((row) => ({ scan_id: row.scan_id })) };
}

// 依頼ごとの候補を書く。期限を過ぎた・もう候補を受けた・無い依頼は closed で返す。並んだ書き込みに外れたら投げる（マシンが同じ要求を送り直す）
export async function secretScansUpdate(db: Db, machineId: Id<"mch">, request: SecretScanResultsRequest, nowMs: number): Promise<("recorded" | "closed")[]> {
  const now = new Date(nowMs).toISOString();
  const results: ("recorded" | "closed")[] = [];
  for (const scan of request.scans) {
    const row = await readScan(db, machineId, scan.scan_id);
    if (row === null || !isDue(row, nowMs)) {
      results.push("closed");
      continue;
    }
    const item: TransactItem = {
      table: "local",
      op: "update",
      key: secretScanKey(row),
      update: [
        { kind: "set", path: "state", value: "scanned" },
        { kind: "set", path: "candidates", value: scan.candidates },
        { kind: "set", path: "scanned_at", value: now },
        { kind: "set", path: "updated_at", value: now },
        { kind: "increment", path: "version", by: 1 },
      ],
      condition: cond.and(cond.exists("pk"), cond.eq("version", row.version)),
      onConflict: "fail",
    };
    if (!(await writeAtomically(db, [item])).ok) throw new Error("PC の認証情報の候補の行の書き込みが外れた");
    results.push("recorded");
  }
  return results;
}

// ---- 相談しながら送る転送の案（secret-transfer.md の「相談しながら送る」） ----

/** 案を受けたことを会話へ知らせるのに要るもの。clock は会話への文の ID と時刻、audit は知らせたことを残す操作の記録の行、webOrigin はフロントの URL（無ければリンクを添えない） */
export type PlanNotice = { readonly clock: Clock; readonly audit: AskAudit; readonly webOrigin: string | null };

/** 会話へ送る 1 行。名前・場所・値を含めず、フロントで案を読んで確定するよう頼み、「PC から転送」を開くリンクを添える */
export const planNoticeText = (webOrigin: string | null): string =>
  `PC の認証情報の転送の案を受けました。値は会話に書かず、ブラウザーの「設定 > アカウント > シークレット > PC から転送」で案を読んで確定してください。確定するまで何も送りません。${webOrigin === null ? "" : ` ${webOrigin.replace(/\/+$/, "")}/me?item=secrets`}`;

/** 案の渡すプロジェクトに書けるのは、セッションのプロジェクトと、人が材料に選んだプロジェクトだけ。ほかは外し、フロントで人が選ぶ */
const allowedProjects = (row: SessionContainerRow): ReadonlySet<string> => new Set([row.project_id, ...(row.consultation?.materials ?? [])]);

/**
 * 「ndf-home」のセッションの中のコマンドが探した候補と、AI が書いた案を、探した結果の行として残す。案の行は「写す」で名前のある候補だけを指せる。
 * 案があれば、設定の案の行（種類は secret_transfer）を同じトランザクションで作り、そのセッションの会話へ、フロントで読んで確定するよう 1 行を送る。案は何も送らず、確定はフロントの setting_plans.apply だけが行う
 */
export async function secretTransferPlansCreate(db: Db, machine: Pick<MachineRow, "machine_id" | "user_id">, request: SecretTransferPlanRequest, nowMs: number, notice: PlanNotice): Promise<SecretTransferPlanOutcome> {
  const row = await readContainer(db, machine.machine_id, request.session_id);
  if (row === null || row.state !== "running") return { result: "refused", reason: "not_found" };
  if (!(await isSolo(db, row.team_id as Id<"team">))) return { result: "refused", reason: "not_solo" };
  const copyable = request.entries.every((entry) => {
    const candidate = request.candidates[entry.candidate];
    return candidate !== undefined && candidate.advice === "copy" && candidate.name !== null;
  });
  if (!copyable) return { result: "refused", reason: "not_copyable" };
  const allowed = allowedProjects(row);
  const now = new Date(nowMs).toISOString();
  const scan: Omit<SecretScanRow, "incarnation" | "schema_version"> = {
    version: 1,
    machine_id: machine.machine_id,
    scan_id: newId("scn", notice.clock),
    state: "scanned",
    candidates: request.candidates,
    scanned_at: now,
    created_at: now,
    updated_at: now,
    expire_at: Math.floor(nowMs / 1000) + SECRET_SCAN_TTL_SECONDS,
  };
  const writes: TransactItem[] = [putIfAbsent({ table: "local", item: rowToCreate(secretScanCodec, scan), onConflict: "fail" })];
  if (request.entries.length > 0) {
    const entries = request.entries.map((entry) => ({ ...entry, project_ids: entry.project_ids.filter((id) => allowed.has(id)) }));
    const change = { change: { kind: "secret_transfer" as const, machine_id: machine.machine_id, scan_id: scan.scan_id, entries }, before: {}, names: { team: null, project: null, machine: null }, state: "open" as const };
    writes.push(...(await planWrites(db, { machine, sessionId: request.session_id, changes: [change], direct: false }, notice.clock)).writes);
  }
  const conversation = request.entries.length === 0 ? null : conversationOf(row, await readSessions(db, machine.machine_id as Id<"mch">), nowMs);
  if (conversation !== null) writes.push(...askConversationWrites({ machineId: machine.machine_id as Id<"mch">, conversation, text: planNoticeText(notice.webOrigin), origin: "secret_transfer_plan", clock: notice.clock, audit: notice.audit }));
  if (!(await writeAtomically(db, writes)).ok) throw new Error("PC の認証情報の転送の案の行の書き込みが外れた");
  return { result: "recorded", scan_id: scan.scan_id };
}
