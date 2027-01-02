import { type CloudName, cloudName } from "@nd-factory/contracts/cloud-federation";
import type { CloudSetupOrder } from "@nd-factory/contracts/machine-endpoint";
import type { ProjectRow } from "@nd-factory/contracts/rows/projects";
import type { SealedCode } from "@nd-factory/contracts/rows/local";
import { CLOUD_SETUP_TTL_SECONDS, cloudSetupCodec, cloudSetupKey, cloudSetupLatestCodec, cloudSetupLatestKey, type CloudSetupLatestRow, type CloudSetupRow } from "@nd-factory/contracts/rows/local/cloud-setups";
import { isFromTab, type Principal } from "@nd-factory/core/auth";
import { putIfAbsent, replaceRead, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId } from "@nd-factory/core/ids";
import { supportsFeature } from "../machines/features.ts";
import { load, type Loaded, ownedProject } from "../projects/rows.ts";
import { whenFlagOn } from "../saas/index.ts";
import { failed } from "../teams/rules.ts";
import type { LocalDeps } from "./deps.ts";
import { ownerMachine, WAKE_WINDOW_MS } from "./inputs.ts";
import { isExpired } from "./rows.ts";
import { wakeMachines } from "./wake.ts";

// クラウドの自動設定の、人が呼ぶ操作（docs/nd-factory/detail/secrets.md の「自動設定の操作と行」）。
// 操作は行に指示を残すだけで、ログインと作ることは PC の nd ランタイムが行う。コードは暗号文だけを受け、応答にもログにも出さない。
// PC が指示を受け取り、知らせる側は cloud-setup-reports.ts にある

type Refusal = { readonly result: ReturnType<typeof failed>; readonly writes: readonly [] };
const refuse = (status: number, reason: string): Refusal => ({ result: failed(status, reason), writes: [] });
const NOT_FOUND = refuse(404, "not_found");
// 今の段では受けない操作。並んだ書き込みに外れたときも同じ
const NOT_NOW = refuse(409, "state_mismatch");
const IN_PROGRESS = refuse(409, "cloud_setup_in_progress");

const CLOSED: readonly CloudSetupRow["state"][] = ["saved", "failed", "cancelled"];
export const isClosed = (row: CloudSetupRow): boolean => CLOSED.includes(row.state);
// 期限。ログインを待つ間は短い方
const expiryMs = (row: CloudSetupRow): number => Math.min(row.expire_at * 1000, row.state === "waiting" && row.waiting !== null ? Date.parse(row.waiting.until) : Infinity);
export const isOpen = (row: CloudSetupRow, nowMs: number): boolean => !isClosed(row) && nowMs < expiryMs(row);

/** 今、PC に渡す指示の種類。無ければ null。実行の指示（apply）は、人が内容を確かめた準備にだけ出る */
export function dueOf(row: CloudSetupRow, nowMs: number): CloudSetupOrder["kind"] | null {
  if (row.state === "cancelled") return row.stopped === true || isExpired(row.expire_at, nowMs) ? null : "stop";
  if (!isOpen(row, nowMs)) return null;
  if (row.state === "requested") return "start";
  if (row.state === "waiting" && row.sealed !== null) return "code";
  if (row.state === "choosing" && row.target !== null) return "check";
  return row.state === "running" ? "apply" : null;
}

type Latest = { readonly pointer: Loaded<CloudSetupLatestRow> | null; readonly setup: Loaded<CloudSetupRow> | null };

async function latestOf(db: Db, project_id: string, cloud: CloudName): Promise<Latest> {
  const pointer = await load<CloudSetupLatestRow>(db, cloudSetupLatestCodec, cloudSetupLatestKey({ project_id, cloud }), "local");
  return { pointer, setup: pointer === null ? null : await load<CloudSetupRow>(db, cloudSetupCodec, cloudSetupKey(pointer.row), "local") };
}

// 本人のログインか。委任と、AI の動くセッション・つないだタブには、ログインの材料を見せない
const isInPerson = (principal: Principal): boolean => principal.kind === "human" && !isFromTab(principal);

function checkView({ check }: CloudSetupRow) {
  if (check === null) return null;
  const { seen: _seen, ...shown } = check;
  return shown;
}

function viewOf(row: CloudSetupRow, principal: Principal, nowMs: number) {
  const expired = !isClosed(row) && !isOpen(row, nowMs);
  const inPerson = isInPerson(principal);
  const login = inPerson && row.state === "waiting" && !expired ? row.waiting : null;
  return {
    setup_id: row.setup_id,
    cloud: row.cloud,
    machine_id: row.machine_id,
    state: expired ? "failed" : row.state,
    url: login?.url ?? null,
    user_code: login?.user_code ?? null,
    public_key: login?.public_key ?? null,
    signed_in_as: inPerson ? row.signed_in_as : null,
    code_sent: row.code_sent_at !== null,
    targets: row.targets,
    remaining_targets: row.remaining_targets ?? 0,
    target: row.target,
    check: checkView(row),
    step: row.step ?? null,
    problem: expired ? "expired" : row.problem,
    missing_permissions: row.missing_permissions ?? [],
    before: row.before,
    saved: row.saved ?? null,
    created_at: row.created_at,
    expires_at: new Date(expiryMs(row)).toISOString(),
  };
}

const getHandler = (deps: LocalDeps): Handler => async (raw, ctx) => {
  const { project_id } = raw as { readonly project_id: string };
  const owned = await ownedProject(ctx, project_id);
  if (!owned.ok) return owned.refused;
  const nowMs = ctx.clock.epochMs();
  const latest = await Promise.all(cloudName.options.map((cloud) => latestOf(ctx.db, project_id, cloud)));
  // ほかのオーナーが始めた準備は返さない
  const mine = latest.flatMap(({ setup }) => (setup?.row.user_id === owned.person ? [setup.row] : []));
  // 人が進めたばかりで PC がまだ受け取っていなければ、次のハートビートを待たせずに取りに来させる
  const waiting = mine.filter((row) => dueOf(row, nowMs) !== null && nowMs - Date.parse(row.updated_at) < WAKE_WINDOW_MS);
  for (const machineId of new Set(waiting.map(({ machine_id }) => machine_id))) await wakeMachines(deps, ctx.db, owned.person as Id<"usr">, { type: "auth", machineId });
  return { result: { ok: true, item: { project_id, setups: mine.map((row) => viewOf(row, ctx.principal, nowMs)) } }, writes: [] };
};

// 照らすための、連携の今の値。「渡すとき」を変えても、つなぐ先は変わらないので含めない
export function settingOf({ cloud_federation }: ProjectRow, cloud: CloudName): CloudSetupRow["before"] {
  const { aws, gcp } = cloud_federation ?? {};
  if (cloud === "aws") return aws === undefined ? null : { role_arn: aws.role_arn };
  return gcp === undefined ? null : { provider: gcp.provider, service_account: gcp.service_account ?? null };
}

// 初めの件が外れたら、onLost の結果にする
const accepted = ({ setup_id, state }: Pick<CloudSetupRow, "setup_id" | "state">, writes: readonly TransactItem[], onLost: Refusal): HandlerOutput => ({
  result: { ok: true, item: { setup_id, state } },
  writes,
  conflicts: [{ result: onLost.result }],
});

type CreateItem = { readonly project_id: string; readonly cloud: CloudName; readonly machine_id: string; readonly portal?: CloudSetupRow["portal"] };

const createHandler =
  (deps: LocalDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as CreateItem;
    const owned = await ownedProject(ctx, item.project_id);
    if (!owned.ok) return owned.refused;
    const machine = await ownerMachine(ctx, item.machine_id);
    if (machine === null) return NOT_FOUND;
    if (deps.cloudSigner === undefined) return refuse(409, "cloud_federation_unconfigured");
    if (!supportsFeature(machine, "cloud_setup")) return refuse(409, "runtime_outdated");
    const { pointer, setup } = await latestOf(ctx.db, item.project_id, item.cloud);
    const nowMs = ctx.clock.epochMs();
    if (setup !== null && isOpen(setup.row, nowMs)) return IN_PROGRESS;
    const now = ctx.clock.iso();
    const latest = {
      project_id: item.project_id,
      cloud: item.cloud,
      machine_id: machine.machine_id,
      setup_id: newId("cst", ctx.clock),
      expire_at: Math.floor(nowMs / 1000) + CLOUD_SETUP_TTL_SECONDS,
    };
    const row: Omit<CloudSetupRow, "incarnation" | "schema_version"> = {
      version: 1,
      ...latest,
      user_id: owned.person,
      portal: item.portal ?? null,
      before: settingOf(owned.project.row, item.cloud),
      state: "requested",
      waiting: null,
      sealed: null,
      code_sent_at: null,
      signed_in_as: null,
      targets: [],
      target: null,
      check: null,
      confirmed: null,
      problem: null,
      created_at: now,
      updated_at: now,
    };
    // 並んだ 2 つの開始は、この 1 行を読んだ時のまま書き換えられた片方だけが通る
    const claim =
      pointer === null
        ? putIfAbsent({ table: "local", item: rowToCreate(cloudSetupLatestCodec, { version: 1, ...latest }), onConflict: "state_mismatch" })
        : replaceRead({ table: "local", codec: cloudSetupLatestCodec, read: pointer, next: { ...pointer.row, ...latest }, onConflict: "state_mismatch" });
    return accepted(row, [claim, putIfAbsent({ table: "local", item: rowToCreate(cloudSetupCodec, row), onConflict: "fail" }), owned.seatCheck], IN_PROGRESS);
  };

type StepItem = { readonly project_id: string; readonly cloud: CloudName; readonly setup_id: string };
type Patch = Partial<Pick<CloudSetupRow, "state" | "waiting" | "sealed" | "code_sent_at" | "target" | "confirmed">>;

// 動いている準備を 1 つ進める操作。change は、行に当てる変更か、断る結果を返す
const stepHandler =
  <I extends StepItem>(change: (row: CloudSetupRow, item: I, ctx: HandlerContext) => Patch | Refusal): Handler =>
  async (raw, ctx) => {
    const item = raw as I;
    const owned = await ownedProject(ctx, item.project_id);
    if (!owned.ok) return owned.refused;
    const { setup } = await latestOf(ctx.db, item.project_id, item.cloud);
    if (setup?.row.setup_id !== item.setup_id || (await ownerMachine(ctx, setup.row.machine_id)) === null) return NOT_FOUND;
    if (!isOpen(setup.row, ctx.clock.epochMs())) return NOT_NOW;
    const changed = change(setup.row, item, ctx);
    if ("result" in changed) return changed;
    const next = { ...setup.row, ...changed, updated_at: ctx.clock.iso() };
    return accepted(next, [replaceRead({ table: "local", codec: cloudSetupCodec, read: setup, next, onConflict: "state_mismatch" }), owned.seatCheck], NOT_NOW);
  };

// 暗号文を置く。PC が公開鍵を出して待っている間に 1 回だけ
const code = stepHandler<StepItem & { readonly sealed: SealedCode }>(({ state, waiting, code_sent_at }, { sealed }, { clock }) =>
  state === "waiting" && waiting !== null && waiting.public_key !== null && code_sent_at === null ? { sealed, code_sent_at: clock.iso() } : NOT_NOW,
);

const target = stepHandler<StepItem & NonNullable<CloudSetupRow["target"]>>((row, { target_id, role }) =>
  row.state === "choosing" && row.target === null && row.targets.some((shown) => shown.target_id === target_id && shown.role === role) ? { target: { target_id, role } } : NOT_NOW,
);

// 見せた内容を確かめる。ここで初めて running になり、PC が実行の指示を受け取れる
const confirm = stepHandler<StepItem & NonNullable<CloudSetupRow["confirmed"]>>((row, { revision, candidate }) => {
  if (row.state !== "confirming" || row.check === null) return NOT_NOW;
  if (row.check.revision !== revision) return refuse(409, "version_mismatch");
  const { candidates } = row.check;
  const isShown = candidate === null ? candidates.length === 0 : candidates.some(({ value, service_account }) => value === candidate.value && service_account === candidate.service_account);
  return isShown ? { state: "running", confirmed: { revision, candidate } } : refuse(409, "cloud_setup_choice_required");
});

const cancel = stepHandler(() => ({ state: "cancelled", waiting: null, sealed: null }));

export const cloudSetupHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => {
  const gated = (handler: Handler): Handler => whenFlagOn(deps.flags ?? { isOn: async () => false }, "cloud_setup", handler);
  return {
    "cloud_setups.get": gated(getHandler(deps)),
    "cloud_setups.create": gated(createHandler(deps)),
    "cloud_setups.code": gated(code),
    "cloud_setups.target": gated(target),
    "cloud_setups.confirm": gated(confirm),
    "cloud_setups.cancel": gated(cancel),
  };
};
