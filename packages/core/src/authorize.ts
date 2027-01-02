import { FEATURE_DISABLED } from "@nd-factory/contracts/feature-flags";
import type { DelegationKind, OperationDef } from "@nd-factory/contracts/operation";
import { HIDDEN_FROM_DELEGATION, LOCAL_READ_OPERATIONS } from "@nd-factory/contracts/operations";
import { isFromTab, SESSIONS_CREATE, type Principal } from "./auth/authenticate.ts";
import type { Id } from "./ids.ts";
import type { Logger } from "./log.ts";
import { checkStepUp, type StepUpPorts, type StepUpReject } from "./step-up.ts";

// 認可の判定（docs/nd-factory/detail/api.md の「認可」、I2）。操作の表の印と主体から、要求全体と要素ごとに通すかを 1 か所で決める。
// 見えない要素は存在しないときと同じ 404 not_found で返し、見えない要素の役割を照らさない（403 で存在を明かさない）。
// 索引は候補を出すだけで、要素ごとの照らしは表の本体を強い整合で読んだ値（ScopeReader.projectOfTarget）で行う（決定 14）

export type ProjectId = Id<"prj">;
export type TeamId = Id<"team">;

export type SeatRole = "owner" | "member";

export type Seat = { readonly teamId: TeamId; readonly role: SeatRole };

// チームに今割り当てたプロジェクト（本体を強い整合で読み直した値）
export type TeamProject = { readonly projectId: ProjectId; readonly teamId: TeamId };

// 要素の対象。ownerId は、持ち主本人にだけ見せる対象の持ち主（本人のほかには、読み手が null を返す）。project は対象のプロジェクトの行を強い整合で読んだ値で、teamId は今の割り当てのチーム（永久にアーカイブしたら null）
export type Target =
  | { readonly kind: "project"; readonly projectId: ProjectId; readonly teamId: TeamId | null; readonly ownerId?: Id<"usr"> }
  | { readonly kind: "team"; readonly teamId: TeamId }
  | { readonly kind: "user"; readonly userId: Id<"usr"> }
  // 今ある対象を指さない要素（作る操作・見える集まりで引く一覧）
  | { readonly kind: "none" };

// 手元のマシンに今割り当てた実行。廃止したスプリント（#632）の lane の名前のまま残す（今はどれも返さない）
export type LaneAssignment = { readonly laneId: Id<"lane">; readonly projectId: ProjectId };

// 割り当てを移す途中のプロジェクトの、移す先のチーム
export type TransferTarget = { readonly projectId: ProjectId; readonly toTeamId: TeamId };

export type MachinePrincipal = Extract<Principal, { kind: "machine" }>;

// 読み手（ポート）。中身は表の持ち主の子が apps/api/src/modules/ に書く（seatsOf は #4、isHumanOnlyItem は projects.update を #5、
// projectsOfTeams・projectOfTarget は #5、transferTargetOf は #285）。どれも、見えるべきでないものを返さない
// （索引の候補は表の本体を強い整合で読み直し、今も成り立つものだけを返す。迷うときは見せない）
export type ScopeReader = {
  // 利用者が今持つ席。user-seats の索引の候補を、席の行の強い整合の読みで確かめた分だけ
  seatsOf(userId: Id<"usr">): Promise<readonly Seat[]>;
  // チームに今割り当てたプロジェクト。team-projects の索引の候補を、プロジェクトの行の強い整合の読みで確かめた分だけ
  projectsOfTeams(teamIds: readonly TeamId[]): Promise<readonly TeamProject[]>;
  // 要素の対象。ID の形が操作と合わない・対象が無いときは null
  projectOfTarget(op: OperationDef, item: unknown, principal: Principal): Promise<Target | null>;
  // 手元のマシンに今割り当てた実行（実行の行を強い整合で読む）
  laneOf(principal: MachinePrincipal): Promise<readonly LaneAssignment[]>;
  // 要素が、割り当てを移す途中のプロジェクトの名前だけを読む要素なら、その移す先。ほかは null
  transferTargetOf(op: OperationDef, item: unknown): Promise<TransferTarget | null>;
  // 要素だけ人だけか（レッドラインに当たる問いなど）
  isHumanOnlyItem(op: OperationDef, item: unknown): Promise<boolean>;
  // 要素ごとに決める操作（missionClosed の when が per_item）の要素を、ミッションの証明に閉じるか
  isMissionClosedItem(op: OperationDef, item: unknown, userId: Id<"usr">): Promise<boolean>;
};

export type ItemDenyReason = "not_found" | "role_insufficient" | "human_only" | typeof FEATURE_DISABLED.code;

export type ItemAuthz =
  | { readonly decision: "allow"; readonly projectId: ProjectId | null; readonly role: SeatRole | null; readonly ownerId?: Id<"usr"> }
  | { readonly decision: "deny"; readonly status: 404 | 403; readonly reason: ItemDenyReason };

export type AuthzDecision = { readonly reject: "scope_insufficient" | StepUpReject } | { readonly items: readonly ItemAuthz[] };

// 見えない要素と無い要素は同じ値（本文も同じ）
const NOT_FOUND: ItemAuthz = Object.freeze({ decision: "deny", status: 404, reason: "not_found" });
const ROLE_INSUFFICIENT: ItemAuthz = Object.freeze({ decision: "deny", status: 403, reason: "role_insufficient" });
const HUMAN_ONLY: ItemAuthz = Object.freeze({ decision: "deny", status: 403, reason: "human_only" });

// トグルが Off の間の、追加認証の要る操作
const TURNED_OFF = Object.freeze({ decision: "deny", status: FEATURE_DISABLED.status, reason: FEATURE_DISABLED.code } as const);

const LOCAL_READ_SET: ReadonlySet<string> = new Set(LOCAL_READ_OPERATIONS);

// 委任には在ることも見せない操作。要求全体の 403 でなく、要素ごとの 404 で断る
const HIDDEN_SET: ReadonlySet<string> = new Set(HIDDEN_FROM_DELEGATION);

// 人の確定の段階（docs/nd-factory/detail/api.md の「人の確定の段階」、決定 156）。API は環境変数 ND_CONFIRMATION_STAGE だけから決める
export type ConfirmationStage = "ai" | "human";

// 環境変数の値から段階を決める。ai のときだけ ai で、無いか値が違えば human
export function confirmationStageOf(value: string | undefined): ConfirmationStage {
  return value === "ai" ? "ai" : "human";
}

// 委任に確定（人だけの操作・人だけの要素）を開くか。どの段階でも開かない（要求定義書の R3 の決定。api.md の「委任に確定を開かない扱い」）
function delegationMayConfirm(_stage: ConfirmationStage): boolean {
  return false;
}

const DELEGATION_RANK: Record<DelegationKind, number> = { read: 0, run: 1, manage: 2 };

type PersonView = { readonly seats: Map<TeamId, SeatRole>; readonly visible: Set<ProjectId> };

async function humanView(userId: Id<"usr">, scope: ScopeReader): Promise<PersonView> {
  const seats = new Map((await scope.seatsOf(userId)).map((s) => [s.teamId, s.role] as const));
  if (seats.size === 0) return { seats, visible: new Set() };
  const projects = await scope.projectsOfTeams([...seats.keys()]);
  // 読み手が席の外のチームの行を返しても通さない
  const visible = new Set(projects.filter((p) => seats.has(p.teamId)).map((p) => p.projectId));
  return { seats, visible };
}

async function laneProjects(principal: MachinePrincipal, scope: ScopeReader): Promise<Set<ProjectId>> {
  const lanes = await scope.laneOf(principal);
  return new Set(lanes.map((l) => l.projectId));
}

export async function visibleProjectIds(principal: Principal, scope: ScopeReader): Promise<readonly ProjectId[]> {
  switch (principal.kind) {
    case "human":
    case "mission":
      return [...(await humanView(principal.userId, scope)).visible];
    case "delegation": {
      // 委任した人の今の集まりと委任の範囲の重なり。要求をまたいで控えない
      const { visible } = await humanView(principal.userId, scope);
      return principal.scope.projectIds.filter((id, i, all) => visible.has(id) && all.indexOf(id) === i);
    }
    case "machine":
      return [...(await laneProjects(principal, scope))];
    case "db_prep":
      return [principal.projectId];
    case "newcomer":
    case "github":
    case "patrol":
      return [];
  }
}

type RequestReject = "human_only" | "scope_insufficient" | null;

function missionReject(op: OperationDef): RequestReject {
  // 閉じる操作だけを断る。後から足した操作は、印を付けなければ初めから本人と同じに呼べる（docs/nd-factory/mission-freedom.md の「ミッションの証明」）
  if (op.endpoint !== "user") return "scope_insufficient";
  return op.missionClosed?.when === "always" ? "human_only" : null;
}

function delegationReject(principal: Extract<Principal, { kind: "delegation" }>, op: OperationDef, stage: ConfirmationStage): RequestReject {
  if (op.endpoint !== "user") return "scope_insufficient";
  // 範囲の並びが空の委任（自分の手元のマシンだけを選んだ委任）は、手元の会話を読む操作の外を、種類によらず断る（決定 6）。
  // 空なのにフラグの無い委任は作れない形で、来たら全操作を断る
  if (principal.scope.projectIds.length === 0 && !(principal.scope.localMachines === true && LOCAL_READ_SET.has(op.name))) return "scope_insufficient";
  if (op.humanOnly === "always" && !delegationMayConfirm(stage)) return "human_only";
  if (op.delegationKind === null) return "human_only";
  return DELEGATION_RANK[principal.scope.operations] >= DELEGATION_RANK[op.delegationKind] ? null : "scope_insufficient";
}

function newcomerReject(principal: Extract<Principal, { kind: "newcomer" }>, op: OperationDef): RequestReject {
  // まだ利用者へ結んでいない人は、利用者を作る sessions.create だけ
  if (op.name !== SESSIONS_CREATE) return "scope_insufficient";
  return principal.isAgent === true ? "human_only" : null;
}

// 要求全体の拒み。主体ごとに呼べる受け口と、委任の人だけ・種類の照らしと、ミッションの証明に閉じる操作
function requestReject(principal: Principal, op: OperationDef, stage: ConfirmationStage): RequestReject {
  // 開発者モードの接続でも、つないだタブからは呼べない操作
  if (op.closedInTab && isFromTab(principal)) return "human_only";
  switch (principal.kind) {
    case "human":
      return op.endpoint === "user" ? null : "scope_insufficient";
    case "mission":
      return missionReject(op);
    case "delegation":
      return delegationReject(principal, op, stage);
    case "machine":
      return op.endpoint === principal.kind ? null : "scope_insufficient";
    case "db_prep":
      // DB セットアップ関数は操作の表の操作を呼ばない（HTTP のルートを持たない。#13）。関数の中の処理の判定は #6 が足す
      return "scope_insufficient";
    case "newcomer":
      return newcomerReject(principal, op);
    case "github":
    case "patrol":
      // 利用者向けの操作と、ほかの主体向けの経路を呼べない
      return "scope_insufficient";
  }
}

type View =
  | ({ readonly kind: "person"; readonly principal: Extract<Principal, { kind: "human" } | { kind: "mission" } | { kind: "delegation" }> } & PersonView)
  | { readonly kind: "bound"; readonly visible: Set<ProjectId> };

async function viewOf(principal: Principal, scope: ScopeReader): Promise<View> {
  if (principal.kind === "human" || principal.kind === "mission" || principal.kind === "delegation") {
    const { seats, visible } = await humanView(principal.userId, scope);
    const inScope = principal.kind === "delegation" ? new Set(principal.scope.projectIds) : null;
    return { kind: "person", principal, seats, visible: inScope === null ? visible : new Set([...visible].filter((id) => inScope.has(id))) };
  }
  return { kind: "bound", visible: new Set(await visibleProjectIds(principal, scope)) };
}

type Seen = { readonly projectId: ProjectId | null; readonly role: SeatRole | null };

type BoundSight = Extract<View, { kind: "bound" }>;
type PersonSight = Extract<View, { kind: "person" }>;
type TargetOf<K extends Target["kind"]> = Extract<Target, { kind: K }>;

// 人でない主体に見えるか。役割は持たない
function boundVisibility(view: BoundSight, target: Target): Seen | null {
  if (target.kind === "project") return view.visible.has(target.projectId) ? { projectId: target.projectId, role: null } : null;
  return target.kind === "none" ? { projectId: null, role: null } : null;
}

async function projectVisibility(view: PersonSight, op: OperationDef, item: unknown, target: TargetOf<"project">, scope: ScopeReader): Promise<Seen | null> {
  // 見える集まりに入り、かつ本体の今の割り当てのチームに席がある（索引の値だけで通さない）
  const role = target.teamId === null ? undefined : view.seats.get(target.teamId);
  if (view.visible.has(target.projectId) && role !== undefined) return { projectId: target.projectId, role };
  // I2 の例外: 割り当てを移す途中のプロジェクトの名前だけを読む要素は、移す先のチームの持ち主の本人にだけ通す。
  // 持ち主の委任には通さない（受け入れの前のプロジェクトは、まだ割り当てたチームの中身ではない。Value 9）
  if (view.principal.kind === "delegation") return null;
  const transfer = await scope.transferTargetOf(op, item);
  const isReceiver = transfer !== null && transfer.projectId === target.projectId && view.seats.get(transfer.toTeamId) === "owner";
  return isReceiver ? { projectId: target.projectId, role: "owner" } : null;
}

async function teamVisibility(view: PersonSight, { teamId }: TargetOf<"team">, scope: ScopeReader): Promise<Seen | null> {
  const role = view.seats.get(teamId);
  if (role === undefined) return null;
  // 委任は、委任した人の今の範囲と委任の範囲との重なりまで（docs/nd-factory/detail/api.md の「認可」）。チームの読み書きは
  // そのチームに割り当てたプロジェクトの全部に及ぶ（月の使った額・上限額・既定の実行の設定など）ため、チームに今割り当てた
  // プロジェクトが 1 件以上あり、その全部が委任の範囲に入るときだけ通す。1 つでも範囲の外にあるとき、0 件のときは、存在しない
  // ときと同じに扱う（1 つのプロジェクトに絞った委任が、範囲の外のプロジェクトも合わせたチームの値を読めないように。0 件の
  // チームは委任の範囲のどのプロジェクトも含まないので範囲の外であり、移したプロジェクト・永久にアーカイブしたプロジェクトのその月の額も
  // 合計に入る。Value 9）
  if (view.principal.kind === "delegation") {
    const assigned = (await scope.projectsOfTeams([teamId])).filter((p) => p.teamId === teamId);
    if (assigned.length === 0 || assigned.some((p) => !view.visible.has(p.projectId))) return null;
  }
  return { projectId: null, role };
}

// 見えるか。見えれば対象のプロジェクトと役割、見えなければ null
async function visibility(view: View, op: OperationDef, item: unknown, target: Target, scope: ScopeReader): Promise<Seen | null> {
  if (view.kind === "bound") return boundVisibility(view, target);
  switch (target.kind) {
    case "project":
      return projectVisibility(view, op, item, target, scope);
    case "team":
      return teamVisibility(view, target, scope);
    case "user":
      return target.userId === view.principal.userId ? { projectId: null, role: null } : null;
    case "none":
      return { projectId: null, role: null };
  }
}

// 席とプロジェクトによらず見えると決まる要素か。既にある対象を指さない要素と、本人を指す要素が当たる（どちらも役割を持たない）
const isSeenByAnyPerson = (principal: Principal, target: Target): boolean =>
  (principal.kind === "human" || principal.kind === "mission" || principal.kind === "delegation") &&
  (target.kind === "none" || (target.kind === "user" && target.userId === principal.userId));

// 要素ごと: 見えない → 人だけの要素 → 役割 の順。見えない要素は役割を照らさない
async function itemAuthz(principal: Principal, viewOnce: () => Promise<View>, op: OperationDef, item: unknown, scope: ScopeReader, stage: ConfirmationStage): Promise<ItemAuthz> {
  const target = await scope.projectOfTarget(op, item, principal);
  if (target === null) return NOT_FOUND;
  const seen: Seen | null = isSeenByAnyPerson(principal, target) ? { projectId: null, role: null } : await visibility(await viewOnce(), op, item, target, scope);
  if (seen === null) return NOT_FOUND;
  if (op.humanOnly === "per_item" && principal.kind === "delegation" && !delegationMayConfirm(stage) && (await scope.isHumanOnlyItem(op, item))) return HUMAN_ONLY;
  if (op.missionClosed?.when === "per_item" && principal.kind === "mission" && (await scope.isMissionClosedItem(op, item, principal.userId))) return HUMAN_ONLY;
  if (op.ownerOnly && seen.role !== "owner") return ROLE_INSUFFICIENT;
  return { decision: "allow", projectId: seen.projectId, role: seen.role, ...(target.kind === "project" && target.ownerId !== undefined ? { ownerId: target.ownerId } : {}) };
}

const isAllowed = (authz: ItemAuthz): boolean => authz.decision === "allow";

// 判定の順は、主体 → つないだ Chrome → 追加認証 → 要素ごと（docs/nd-factory/mfa.md の「API」）。
// stage は人の確定の段階で、無ければ human とみなす。stepUp は追加認証の読み手で、印 stepUp の付いた操作でだけ使い、無ければその操作をすべて断る
export async function authorize(principal: Principal, op: OperationDef, items: readonly unknown[], scope: ScopeReader, log?: Logger, stage: ConfirmationStage = "human", stepUp?: StepUpPorts): Promise<AuthzDecision> {
  if (principal.kind === "delegation" && HIDDEN_SET.has(op.name)) {
    log?.info("認可を判定した", { operation: op.name, principal: principal.kind, items: items.length, denied: items.length, reasons: ["not_found"] });
    return { items: items.map(() => NOT_FOUND) };
  }
  const refuse = (reject: Extract<AuthzDecision, { reject: unknown }>["reject"]): AuthzDecision => {
    log?.info("認可で要求全体を断った", { operation: op.name, principal: principal.kind, items: items.length, reason: reject });
    return { reject };
  };
  const reject = requestReject(principal, op, stage);
  if (reject !== null) return refuse(reject);
  const confirmed = op.stepUp ? await checkStepUp(principal, stepUp) : null;
  if (confirmed?.kind === "reject") return refuse(confirmed.reason);
  if (confirmed?.kind === "off") {
    log?.info("認可を判定した", { operation: op.name, principal: principal.kind, items: items.length, denied: items.length, reasons: [TURNED_OFF.reason] });
    return { items: items.map(() => TURNED_OFF) };
  }
  // 見える集まりは、要る要素があるときに要求ごとに 1 回だけ求める。数秒ごとに読む手元の一覧は要らず、
  // 毎回求めると、その要求の読み取りの多くを席とプロジェクトの行が占める（docs/nd-factory/detail/cost.md の「読み取りの多い操作」）
  let view: Promise<View> | null = null;
  const viewOnce = (): Promise<View> => (view ??= viewOf(principal, scope));
  const results = await Promise.all(items.map((item) => itemAuthz(principal, viewOnce, op, item, scope, stage)));
  // 重要な操作が通るので、2 時間を数え直す。判定した後にサインアウトなどで行が消えていれば、通さない
  if (confirmed !== null && results.some(isAllowed) && !(await confirmed.extend())) return refuse("step_up_required");
  const denied = results.filter((r): r is Extract<ItemAuthz, { decision: "deny" }> => r.decision === "deny");
  // すべて許したときは、要求の終わりの行と重なるので出さない（docs/nd-factory/detail/cost.md の「ログの量」）。
  // 見えないプロジェクトの ID と絞る前の数は出さない（I2 の件数の出口）
  if (denied.length > 0) log?.info("認可を判定した", { operation: op.name, principal: principal.kind, items: items.length, denied: denied.length, reasons: [...new Set(denied.map((d) => d.reason))] });
  return { items: results };
}
