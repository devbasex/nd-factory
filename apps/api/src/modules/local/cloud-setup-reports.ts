import { isDeepStrictEqual } from "node:util";
import type { SetupResult } from "@nd-factory/contracts/cloud-setup";
import type { CloudSetupOrder, CloudSetupReport } from "@nd-factory/contracts/machine-endpoint";
import type { RefusalCause } from "@nd-factory/contracts/refusal";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import { CLOUD_SETUP_LOGIN_SECONDS, cloudSetupCodec, cloudSetupKey, cloudSetupStep, type CloudSetupRow, type CloudSetupUnsaved } from "@nd-factory/contracts/rows/local/cloud-setups";
import { projectCodec, type ProjectRow } from "@nd-factory/contracts/rows/projects";
import { replaceRead, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { mayExist, readingOf } from "@nd-factory/core/reading";
import { cloudSubject } from "../cloud-oidc/tokens.ts";
import { withCloudSetting } from "../projects/cloud-federation.ts";
import { load, loadAll, type Loaded, loadProject } from "../projects/rows.ts";
import { ownerSeatUnchanged, requireOwner, seatOf } from "../teams/seats-of.ts";
import { dueOf, isClosed, isOpen, settingOf } from "./cloud-setups.ts";
import type { LocalDeps } from "./deps.ts";

// クラウドの自動設定の、PC が指示を受け取り、知らせる側（docs/nd-factory/detail/secrets.md の「自動設定の PC の経路」）。人が呼ぶ操作は cloud-setups.ts にある。
// 連携の設定を変えるのは、人が内容を確かめた準備の結果が、保存の条件をすべて満たすときだけ

// ---- 指示 ----

// PC の持ち主が始めた準備のうち、渡す指示のあるもの
async function dueSetups(db: Db, machine: Pick<MachineRow, "machine_id" | "user_id">, nowMs: number): Promise<CloudSetupRow[]> {
  const setups = await loadAll<CloudSetupRow>(db, cloudSetupCodec, `MACHINE#${machine.machine_id}`, "CLOUD_SETUP#", "local");
  return setups.flatMap(({ row }) => (row.user_id === machine.user_id && dueOf(row, nowMs) !== null ? [row] : []));
}

/** PC が受け取る指示があるか。読めないときは、あるものとして読みに行かせる */
export async function hasCloudSetups(db: Db, machine: Pick<MachineRow, "machine_id" | "user_id">, nowMs: number): Promise<boolean> {
  return mayExist(await readingOf(async () => (await dueSetups(db, machine, nowMs))[0]));
}

/** 今のプロジェクトの発行者と sub。連携を使わない設置か、プロジェクトがチームに無ければ null */
function trustOf({ cloudSigner }: LocalDeps, project: ProjectRow | undefined): { readonly issuer: string; readonly subject: string } | null {
  const teamId = project?.current_team_id;
  return cloudSigner === undefined || project === undefined || teamId === undefined ? null : { issuer: cloudSigner.config.issuer, subject: cloudSubject(teamId, project.project_id) };
}

async function orderOf(deps: LocalDeps, db: Db, row: CloudSetupRow, nowMs: number): Promise<CloudSetupOrder | null> {
  const { setup_id } = row;
  const kind = dueOf(row, nowMs);
  if (kind === "start") {
    const trust = trustOf(deps, (await loadProject(db, row.project_id))?.row);
    return trust === null ? null : { setup_id, kind, cloud: row.cloud, portal: row.portal, ...trust, expires_at: new Date(row.expire_at * 1000).toISOString() };
  }
  if (kind === "code" && row.sealed !== null) return { setup_id, kind, sealed: row.sealed };
  if (kind === "check" && row.target !== null) return { setup_id, kind, target: row.target };
  if (kind === "apply" && row.check !== null && row.confirmed !== null) return { setup_id, kind, seen: row.check.seen, candidate: row.confirmed.candidate };
  return kind === "stop" ? { setup_id, kind } : null;
}

/** PC に渡す指示 */
export async function cloudSetupsList(deps: LocalDeps, db: Db, machine: MachineRow, nowMs: number): Promise<CloudSetupOrder[]> {
  const orders = await Promise.all((await dueSetups(db, machine, nowMs)).map((row) => orderOf(deps, db, row, nowMs)));
  return orders.filter((order) => order !== null);
}

// ---- 知らせ ----

const causeOf = (code: string, status: 403 | 404 | 409, ground: "corruption" | "identity" | "irreversible" | "visibility", next: RefusalCause["next"]): RefusalCause => ({ result: "refused", reason: { code, status, when: "always", ground }, next });
const NOT_FOUND = causeOf("not_found", 404, "visibility", "none");
// 今の段と合わない知らせ。終わった準備と、人がまだ確かめていない準備の結果を含む
const NOT_NOW = causeOf("state_mismatch", 409, "corruption", "none");
const EXPIRED = causeOf("expired", 409, "irreversible", "none");
// 結果を保存しない理由。fix は、人が始め直せば通るもの
const UNSAVED: Readonly<Record<CloudSetupUnsaved, RefusalCause>> = {
  owner_changed: causeOf("owner_changed", 403, "identity", "none"),
  project_changed: causeOf("project_changed", 409, "corruption", "fix"),
  setting_changed: causeOf("setting_changed", 409, "corruption", "fix"),
  result_mismatch: causeOf("result_mismatch", 409, "corruption", "fix"),
};

type Patch = Partial<Pick<CloudSetupRow, "state" | "waiting" | "sealed" | "signed_in_as" | "targets" | "remaining_targets" | "check" | "problem" | "stopped" | "step" | "missing_permissions" | "saved">>;
// 行に当てる変更。null は、もう受けた知らせの送り直しで、書くものが無い
type Applied = { readonly patch: Patch | null } | { readonly refused: RefusalCause };
const SAME: Applied = { patch: null };
const REFUSED: Applied = { refused: NOT_NOW };
// 先の段へ進むか終わるときに消す、ログインの材料
const CLEARED = { waiting: null, sealed: null } as const;

type StageReport = Exclude<CloudSetupReport, { kind: "result" }>;
type ReportOf<K extends StageReport["kind"]> = Extract<StageReport, { kind: K }>;

function afterWaiting(row: CloudSetupRow, { url, user_code, public_key }: ReportOf<"waiting">, nowMs: number): Applied {
  if (row.state === "waiting") return SAME;
  // 会社のアクセスポータルのログインだけが、コードを貼り付けない
  const takesCode = row.portal === null;
  if ((row.state !== "requested" && row.state !== "preparing") || takesCode !== (public_key !== null)) return REFUSED;
  return { patch: { state: "waiting", waiting: { url, user_code, public_key, until: new Date(nowMs + CLOUD_SETUP_LOGIN_SECONDS * 1000).toISOString() } } };
}

function afterChecked(row: CloudSetupRow, { signed_in_as, check }: ReportOf<"checked">): Applied {
  // 対象を出したら、人が選ぶまで調べた結果を受けない
  const isNext = row.state === "waiting" || row.state === "confirming" || (row.state === "choosing" && row.target !== null);
  if (!isNext) return REFUSED;
  const revision = row.check?.revision ?? 0;
  if (isDeepStrictEqual(row.check, { ...check, revision })) return SAME;
  return { patch: { ...CLEARED, state: "confirming", signed_in_as: signed_in_as ?? row.signed_in_as, check: { ...check, revision: revision + 1 } } };
}

function afterStep(row: CloudSetupRow, { step }: ReportOf<"step">): Applied {
  if (row.state !== "running") return REFUSED;
  const order = cloudSetupStep.options;
  // 段は先へだけ進む。送り直しと、遅れて届いた前の段では戻さない
  return row.step !== undefined && order.indexOf(step) <= order.indexOf(row.step) ? SAME : { patch: { step } };
}

/** 結果のほかの知らせを行に当てる */
function afterReport(row: CloudSetupRow, report: StageReport, nowMs: number): Applied {
  if (report.kind === "stopped") return row.state !== "cancelled" ? REFUSED : row.stopped === true ? SAME : { patch: { stopped: true } };
  if (report.kind === "failed" && row.state === "failed") return SAME;
  if (isClosed(row)) return REFUSED;
  if (!isOpen(row, nowMs)) return { refused: EXPIRED };
  switch (report.kind) {
    case "preparing":
      return row.state === "requested" ? { patch: { state: "preparing" } } : row.state === "preparing" ? SAME : REFUSED;
    case "waiting":
      return afterWaiting(row, report, nowMs);
    case "received":
      // 受け取ったら、すぐに暗号文を消す
      return row.code_sent_at === null ? REFUSED : row.sealed === null ? SAME : { patch: { sealed: null } };
    case "choosing":
      if (row.state === "choosing") return SAME;
      return row.state === "waiting" ? { patch: { ...CLEARED, state: "choosing", signed_in_as: report.signed_in_as, targets: report.targets, ...(report.remaining_targets === undefined ? {} : { remaining_targets: report.remaining_targets }) } } : REFUSED;
    case "checked":
      return afterChecked(row, report);
    case "step":
      return afterStep(row, report);
    case "failed":
      return { patch: { ...CLEARED, state: "failed", problem: report.problem, ...(report.missing_permissions === undefined ? {} : { missing_permissions: report.missing_permissions }) } };
  }
}

const written = (setup: Loaded<CloudSetupRow>, patch: Patch, nowMs: number): TransactItem =>
  replaceRead({ table: "local", codec: cloudSetupCodec, read: setup, next: { ...setup.row, ...patch, updated_at: new Date(nowMs).toISOString() }, onConflict: "fail" });

// ---- 結果の保存 ----

type Chosen = SetupResult["candidates"][number];

/** 結果のうち、人が確かめた内容に当たるロールかプロバイダ。「新しく作る」なら、この準備が作ったと知らせた 1 つだけ。無ければ null */
function chosenOf({ cloud, check, confirmed }: CloudSetupRow, result: SetupResult): Chosen | null {
  if (check === null || confirmed === null || result.cloud !== cloud || !isDeepStrictEqual(result.account, check.account)) return null;
  const { candidate } = confirmed;
  if (candidate !== null) return result.candidates.find(({ value, service_account }) => value === candidate.value && service_account === candidate.service_account) ?? null;
  const [only, ...others] = result.candidates;
  return only?.created === true && others.length === 0 ? only : null;
}

/** 確かめたロールかプロバイダを入れたプロジェクトの行。「渡すとき」は今の値のまま、無ければ「いつも渡す」 */
function savedProject(project: ProjectRow, { cloud }: CloudSetupRow, { value, service_account }: Chosen): ProjectRow {
  const delivery = project.cloud_federation?.[cloud]?.delivery ?? "always";
  return withCloudSetting(project, cloud === "aws" ? { cloud, role_arn: value, delivery } : { cloud, provider: value, service_account, delivery });
}

type Settling = { readonly machine: MachineRow; readonly row: CloudSetupRow; readonly project: Loaded<ProjectRow> | null; readonly result: SetupResult };
type Settled = { readonly writes: readonly TransactItem[]; readonly saved: NonNullable<CloudSetupRow["saved"]> } | { readonly unsaved: CloudSetupUnsaved };

/** 実行の結果を、保存の条件に照らす。すべて満たせば、連携の設定を保存する書き込みを返す */
async function settle(deps: LocalDeps, db: Db, { machine, row, project, result }: Settling): Promise<Settled> {
  if (row.user_id !== machine.user_id) return { unsaved: "owner_changed" };
  const trust = trustOf(deps, project?.row);
  const teamId = project?.row.current_team_id;
  if (project === null || teamId === undefined || trust === null || result.issuer !== trust.issuer || result.subject !== trust.subject) return { unsaved: "project_changed" };
  const owner = requireOwner(await seatOf(db, teamId as Id<"team">, row.user_id as Id<"usr">));
  if (!owner.ok) return { unsaved: "owner_changed" };
  if (!isDeepStrictEqual(settingOf(project.row, row.cloud), row.before)) return { unsaved: "setting_changed" };
  const chosen = chosenOf(row, result);
  if (chosen === null) return { unsaved: "result_mismatch" };
  return { writes: [replaceRead({ table: "projects", codec: projectCodec, read: project, next: savedProject(project.row, row, chosen), onConflict: "fail" }), ownerSeatUnchanged(owner.seat)], saved: { ...chosen, hidden: result.hidden } };
}

/** 応答が届かずに送り直された、保存の済んだ結果か */
function isSavedAlready(row: CloudSetupRow, project: ProjectRow | undefined, result: SetupResult): boolean {
  const chosen = chosenOf(row, result);
  return row.state === "saved" && project !== undefined && chosen !== null && isDeepStrictEqual(settingOf(savedProject(project, row, chosen), row.cloud), settingOf(project, row.cloud));
}

type Reported = {
  readonly result: "recorded" | { readonly result: "refused"; readonly reason: string; readonly next: RefusalCause["next"] };
  readonly writes: readonly TransactItem[];
  /** 連携の設定を保存したか。保存したことは、いつも操作の記録に残す */
  readonly isSaved: boolean;
  /** 操作の記録に残す対象 */
  readonly audit: { readonly targetIds: Readonly<Record<string, unknown>>; readonly projectId?: Id<"prj"> };
};

/** PC からの知らせ 1 件。書き込みは、呼び手が要求の照合と操作の記録と一緒に確定する */
export async function cloudSetupReport(deps: LocalDeps, db: Db, machine: MachineRow, report: CloudSetupReport, nowMs: number): Promise<Reported> {
  const { setup_id } = report;
  const setup = await load<CloudSetupRow>(db, cloudSetupCodec, cloudSetupKey({ machine_id: machine.machine_id, setup_id }), "local");
  const row = setup?.row;
  const audit = { targetIds: { setup_id, ...(row === undefined ? {} : { project_id: row.project_id, cloud: row.cloud }) } };
  const recorded = (writes: readonly TransactItem[]): Reported => ({ result: "recorded", writes, isSaved: false, audit });
  const refuse = ({ reason, next }: RefusalCause, writes: readonly TransactItem[] = []): Reported => ({ result: { result: "refused", reason: reason.code, next }, writes, isSaved: false, audit });

  // ほかの PC の準備も、無いものとして断る
  if (setup === null || row === undefined) return refuse(NOT_FOUND);
  if (report.kind !== "result") {
    if (row.user_id !== machine.user_id) return refuse(NOT_FOUND);
    const applied = afterReport(row, report, nowMs);
    if ("refused" in applied) return refuse(applied.refused);
    return recorded(applied.patch === null ? [] : [written(setup, applied.patch, nowMs)]);
  }

  const project = await loadProject(db, row.project_id);
  if (isSavedAlready(row, project?.row, report.result)) return recorded([]);
  if (!isClosed(row) && !isOpen(row, nowMs)) return refuse(EXPIRED);
  if (row.state !== "running") return refuse(NOT_NOW);
  const settled = await settle(deps, db, { machine, row, project, result: report.result });
  // 保存しないときも準備は終える。理由が始めた人に出て、始め直せる
  if ("unsaved" in settled) return refuse(UNSAVED[settled.unsaved], [written(setup, { ...CLEARED, state: "failed", problem: settled.unsaved }, nowMs)]);
  return { result: "recorded", writes: [...settled.writes, written(setup, { ...CLEARED, state: "saved", saved: settled.saved }, nowMs)], isSaved: true, audit: { ...audit, projectId: row.project_id as Id<"prj"> } };
}
