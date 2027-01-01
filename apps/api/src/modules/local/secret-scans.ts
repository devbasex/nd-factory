import type { SecretScanResultsRequest, SecretTransferPlanOutcome, SecretTransferPlanRequest } from "@nd-factory/contracts/machine-endpoint";
import { SECRET_SCAN_BATCH_MAX } from "@nd-factory/contracts/machine-endpoint";
import type { HeldAccountGroupRef } from "@nd-factory/contracts/rows/account-groups";
import { SECRET_SCAN_TTL_SECONDS, secretScanCodec, secretScanKey, type SecretScanRow, secretTransferPlan, type SecretTransferRow, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import type { SecretCandidate } from "@nd-factory/contracts/secret-sources";
import type { SettingPlanRow } from "@nd-factory/contracts/rows/local/setting-proposals";
import { toolOfName } from "@nd-factory/contracts/secret-tools";
import type { Clock } from "@nd-factory/core/clock";
import { cond, putIfAbsent, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId, newIdempotencyKey } from "@nd-factory/core/ids";
import { mayExist, readingOf } from "@nd-factory/core/reading";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import { humanContextOf } from "../operate.ts";
import { load, loadAll } from "../projects/rows.ts";
import { refOf } from "../secrets/account-group-choices.ts";
import { addedGroupsOf } from "../secrets/account-groups.ts";
import { isSolo } from "../teams/teams.ts";
import { readContainer } from "./containers.ts";
import { askConversationWrites, conversationOf } from "./queue-asks.ts";
import { readSessions } from "./rows.ts";
import type { LocalDeps } from "./index.ts";
import { ownerMachine } from "./inputs.ts";
import { isExpired } from "./rows.ts";
import { openPlansOf, operateOf, type PlanAudit, planWrites } from "./setting-plans.ts";
import { NO_NAMES } from "./setting-plan-calls.ts";
import { wakeMachines } from "./wake.ts";

// PC の認証情報の候補を探す（#1505。docs/nd-factory/secret-transfer.md の「操作と行」）。持ち主の 2 つの操作と、エンドポイント machine が照合の後に呼ぶ 3 つの部品。
// 操作は依頼の行を残すだけで、探すのはマシンの nd ランタイムである。候補は名前・種類・場所・大きさ・推す扱いだけを持ち、値は形の上で受けない。
// 名前と場所はログにも操作の記録にも出さない

const NOT_FOUND: HandlerOutput = { result: { ok: false, status: 404, reason: "not_found" }, writes: [] };

const readScans = async (db: Db, machineId: string): Promise<SecretScanRow[]> => (await loadAll<SecretScanRow>(db, secretScanCodec, `MACHINE#${machineId}`, "SECRET_SCAN#", "local")).map((l) => l.row);
export const readScan = async (db: Db, machineId: string, scanId: string): Promise<SecretScanRow | null> => (await load<SecretScanRow>(db, secretScanCodec, secretScanKey({ machine_id: machineId, scan_id: scanId }), "local"))?.row ?? null;

// マシンが候補を返すのを待っている、期限の内の依頼
const isDue = (row: SecretScanRow, nowMs: number): boolean => row.state === "requested" && !isExpired(row.expire_at, nowMs);

type ScanFields = Omit<SecretScanRow, "incarnation" | "schema_version">;

/** 探した結果の、確定を待つ案。設定の案の行から引き、無ければ、前の版が探した結果の行に書いた案を返す */
function planOf(row: ScanFields, plans: readonly SettingPlanRow[]) {
  for (const { plan_id, session_id, created_at, changes } of plans) {
    for (const { change, state } of changes) {
      if (change.kind === "secret_transfer" && change.scan_id === row.scan_id && state === "open") return { ...secretTransferPlan.parse({ session_id, entries: change.entries, created_at }), plan_id };
    }
  }
  return row.plan === undefined ? null : { ...row.plan, plan_id: null };
}

/** 上限で切った候補の数の欄。切っていないときと、数を送らない前の nd ランタイムでは付けない */
const restOf = ({ candidates_rest }: Pick<ScanFields, "candidates_rest">): Pick<ScanFields, "candidates_rest"> => (candidates_rest === undefined ? {} : { candidates_rest });

// フロントに出す探した結果
function scanView(row: ScanFields, plans: readonly SettingPlanRow[] = []) {
  return {
    scan_id: row.scan_id,
    machine_id: row.machine_id,
    state: row.state,
    candidates: row.candidates,
    ...restOf(row),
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
    const row: ScanFields = {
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

// まだ候補を返していない依頼があるか。読めなければ、あるものとして読みに行かせる
export async function hasSecretScans(db: Db, machineId: Id<"mch">, nowMs: number): Promise<boolean> {
  return mayExist(await readingOf(async () => (await readScans(db, machineId)).find((row) => isDue(row, nowMs))));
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
        ...(scan.candidates_rest === undefined ? [] : [{ kind: "set" as const, path: "candidates_rest", value: scan.candidates_rest }]),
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

// ---- 相談しながら送る（secret-transfer.md の「相談しながら送る」） ----

/**
 * 送るものを受けて書くのに要るもの。clock は ID と時刻、audit は操作の記録の行、webOrigin は会話への文に添えるフロントの URL（無ければリンクを添えない）。
 * direct は、確定を待たずに始めた転送の結果を読める nd ランタイムか
 */
export type PlanWriting = { readonly clock: Clock; readonly audit: PlanAudit; readonly webOrigin: string | null; readonly direct: boolean };
type PlanMachine = Pick<MachineRow, "machine_id" | "user_id">;

/** 会話へ送る 1 行。名前・場所・値を含めず、フロントで案を読んで確定するよう頼み、「PC から転送」を開くリンクを添える */
export const planNoticeText = (webOrigin: string | null): string =>
  `PC の認証情報の転送の案を受けました。値は会話に書かず、ブラウザーの「設定 > アカウント > シークレット > PC から転送」で案を読んで確定してください。確定するまで何も送りません。${webOrigin === null ? "" : ` ${webOrigin.replace(/\/+$/, "")}/me?item=secrets`}`;

/** 案の渡すプロジェクトに書けるのは、セッションのプロジェクトと、人が材料に選んだプロジェクトだけ。ほかは外し、フロントで人が選ぶ */
const allowedProjects = (row: SessionContainerRow): ReadonlySet<string> => new Set([row.project_id, ...(row.consultation?.materials ?? [])]);

/** 「写す」で名前のある候補。ほかは送れないので null */
function copyableOf({ candidates }: SecretTransferPlanRequest, index: number): SecretCandidate | null {
  const candidate = candidates[index];
  return candidate !== undefined && candidate.advice === "copy" && candidate.name !== null ? candidate : null;
}

/**
 * 「ndf-home」のセッションの中のコマンドが探した候補を、探した結果の行として残し、AI が書いた送るものを受ける。送るものは「写す」で名前のある候補だけを指せる。
 * ミッションのセッションでは、その場で転送を始める。ほかのセッションと、始めた結果を読めない nd ランタイムでは、確定を待つ案として残す
 */
export async function secretTransferPlansCreate(deps: LocalDeps, db: Db, machine: PlanMachine, request: SecretTransferPlanRequest, nowMs: number, writing: PlanWriting): Promise<SecretTransferPlanOutcome> {
  const row = await readContainer(db, machine.machine_id, request.session_id);
  if (row === null || row.state !== "running") return { result: "refused", reason: "not_found" };
  if (!(await isSolo(db, row.team_id as Id<"team">))) return { result: "refused", reason: "not_solo" };
  if (request.entries.some((entry) => copyableOf(request, entry.candidate) === null)) return { result: "refused", reason: "not_copyable" };
  const now = new Date(nowMs).toISOString();
  const scan: ScanFields = {
    version: 1,
    machine_id: machine.machine_id,
    scan_id: newId("scn", writing.clock),
    state: "scanned",
    candidates: request.candidates,
    ...restOf(request),
    scanned_at: now,
    created_at: now,
    updated_at: now,
    expire_at: Math.floor(nowMs / 1000) + SECRET_SCAN_TTL_SECONDS,
  };
  if (request.entries.length > 0 && writing.direct && row.consultation?.mission === true) return await transferNow(deps, db, machine, request, row, scan, writing);
  const planned = request.entries.length === 0 ? [] : await plannedWrites(db, machine, request, row, scan, nowMs, writing);
  await writeOrThrow(db, [scanWrite(scan), ...planned]);
  return { result: "recorded", scan_id: scan.scan_id };
}

const scanWrite = (scan: ScanFields): TransactItem => putIfAbsent({ table: "local", item: rowToCreate(secretScanCodec, scan), onConflict: "fail" });

async function writeOrThrow(db: Db, writes: readonly TransactItem[]): Promise<void> {
  if (!(await writeAtomically(db, writes)).ok) throw new Error("PC の認証情報の転送の行の書き込みが外れた");
}

/** 確定を待つ案の行（種類は secret_transfer）と、そのセッションの会話へ、フロントで読んで確定するよう頼む 1 行。案は何も送らず、確定はフロントの本人の操作だけが行う */
async function plannedWrites(db: Db, machine: PlanMachine, request: SecretTransferPlanRequest, row: SessionContainerRow, scan: ScanFields, nowMs: number, { clock, audit, webOrigin }: PlanWriting): Promise<TransactItem[]> {
  const machineId = machine.machine_id as Id<"mch">;
  const allowed = allowedProjects(row);
  const entries = request.entries.map((entry) => ({ ...entry, project_ids: entry.project_ids.filter((id) => allowed.has(id)) }));
  const change = { kind: "secret_transfer" as const, machine_id: machine.machine_id, scan_id: scan.scan_id, entries };
  const { writes } = await planWrites(db, clock, { user_id: machine.user_id, machine_id: machine.machine_id, session_id: request.session_id, changes: [{ change, before: {}, names: NO_NAMES, state: "open" }] });
  const conversation = conversationOf(row, await readSessions(db, machineId), nowMs);
  if (conversation === null) return writes;
  const noticeAudit = (targetIds: Readonly<Record<string, unknown>>): TransactItem => audit({ itemIndex: 1, targetIds, operation: "local_inputs.create" });
  return [...writes, ...askConversationWrites({ machineId, conversation, text: planNoticeText(webOrigin), origin: "secret_transfer_plan", clock, audit: noticeAudit })];
}

/** アカウントグループが 2 つ以上の人の、そのセッションが使うもの。none は選ばずに始めたセッションで、登録できない。1 つの人には undefined */
async function groupOfSession(db: Db, userId: string, { account_group }: SessionContainerRow): Promise<HeldAccountGroupRef | "none" | undefined> {
  if ((await addedGroupsOf(db, userId)).length === 0) return undefined;
  return account_group === "none" ? account_group : refOf(account_group);
}

/**
 * 確定を待たずに転送を始める。利用者の置き場の分は、secrets.create と同じく、そのセッションのアカウントグループに入れる。本人として secret_transfers.create を通し、転送の行を作って PC を起こす。渡すプロジェクトは、本人が登録で選べるものならどれでもよい。
 * 登録で断られるもの（書けない置き場・見えないプロジェクト・断る名前・置き換えを選ばない同じ名前）は、値を読む前に断る。1 行でも断られたら何も送らない。
 * 操作が探した結果の行を読むので、その行を先に書く。後で断られても、残るのは候補の一覧だけである
 */
async function transferNow(deps: LocalDeps, db: Db, machine: PlanMachine, request: SecretTransferPlanRequest, row: SessionContainerRow, scan: ScanFields, { clock, audit }: PlanWriting): Promise<SecretTransferPlanOutcome> {
  if (deps.checkTransfer === undefined) throw new Error("転送の登録先を確かめる部品が無い");
  const ctx = humanContextOf(db, clock, machine.user_id as Id<"usr">);
  const group = await groupOfSession(db, machine.user_id, row);
  const entries = [];
  for (const [index, { note, ...target }] of request.entries.entries()) {
    const candidate = copyableOf(request, target.candidate);
    if (candidate === null) return { result: "refused", reason: "not_copyable", index };
    // 用途が要るものにだけ、理由の文を用途として付ける。ツールのものは名前から分かり、置き換えは今の用途を残す
    const description = target.replace || toolOfName(target.name) !== null ? null : note;
    const isGrouped = target.holder === "user" && group !== undefined;
    if (isGrouped && group === "none") return { result: "refused", reason: "not_found", index };
    const placed = isGrouped ? { account_group: group } : {};
    const reason = await deps.checkTransfer(ctx, { target, group: placed.account_group, description, kind: candidate.kind });
    if (reason !== null) return { result: "refused", reason, index };
    entries.push({ ...target, ...placed, ...(description === null ? {} : { description }) });
  }
  await writeOrThrow(db, [scanWrite(scan)]);
  const { scan_id } = scan;
  const output = await operateOf(deps)(ctx, "secret_transfers.create", { machine_id: machine.machine_id, scan_id, entries, idempotency_key: newIdempotencyKey(clock) });
  // 断りは AI に届くので、トグルが Off のために登録できないときも、分けていることは書かない
  const { reason } = output.result as { readonly reason?: string };
  if (!output.result.ok) return { result: "refused", reason: reason === "feature_disabled" ? "not_found" : String(reason) };
  const { transfer_id } = output.result["item"] as { readonly transfer_id: SecretTransferRow["transfer_id"] };
  await writeOrThrow(db, [...output.writes, audit({ itemIndex: 1, targetIds: { session_id: request.session_id, scan_id, transfer_id } })]);
  await output.afterCommit?.();
  return { result: "transferred", scan_id, transfer_id };
}
