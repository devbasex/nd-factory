import { SESSION_CONTAINERS_MAX, type SessionStep } from "@nd-factory/contracts/rows/local";
import type { ListRow } from "../../app/operations.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { BLOCK_KEYS, type MachineAuth, type MachineBlock, machineBlock } from "./new-session.ts";
import { isMovedRow } from "./session-move-chain.ts";

// 停止中のセッションを別の PC で再開するとき（docs/nd-factory/session-move.md の「フロント」）の、フロントを持たない判定。
// 選べる PC と選べない理由・初めに選んでおく PC・移している段階を、セッションのコンテナとマシンの一覧から決める

type MachineRow = ListRow<"machines.list">;
type ContainerRow = ListRow<"session_containers.list">;

/** 移す先の PC を選べない理由。machineBlock の理由に、移すときだけの理由を足したもの */
type MoveBlock = MachineBlock | "moveUnsupported" | "sessionsFull" | "carryMissing" | "carryNotForMachine";

export const MOVE_BLOCK_KEYS: Record<MoveBlock, MessageKey> = {
  ...BLOCK_KEYS,
  moveUnsupported: "local.move.block.moveUnsupported",
  sessionsFull: "local.move.block.sessionsFull",
  carryMissing: "local.move.block.carryMissing",
  carryNotForMachine: "local.move.block.carryNotForMachine",
};

/** 理由を所有PC の設定で直せるときの、リンクの文言と開く項目 */
export const MOVE_FIXES: Partial<Record<MoveBlock, { readonly labelKey: MessageKey; readonly item: "environment" | "auth" }>> = {
  authMissing: { labelKey: "local.move.fix.auth", item: "auth" },
  outdated: { labelKey: "local.move.fix.update", item: "environment" },
  dockerUnknown: { labelKey: "local.move.fix.update", item: "environment" },
  moveUnsupported: { labelKey: "local.move.fix.update", item: "environment" },
  teamOff: { labelKey: "local.move.fix.team", item: "environment" },
};

/** 再開する PC の選択肢。isSource は今セッションのある PC（元の PC） */
export type MoveChoice = { readonly machine: MachineRow; readonly isSource: boolean; readonly block: MoveBlock | null };

type Facts = {
  readonly container: ContainerRow;
  /** 自分の所有PC（machines.list は本人のものだけを返す） */
  readonly machines: readonly MachineRow[];
  readonly containers: readonly ContainerRow[];
  /** プロジェクトのチーム。分からなければ null */
  readonly teamId: string | null;
  readonly authOf: (machineId: string) => MachineAuth;
};

function targetBlock({ container, containers, teamId, authOf }: Facts, machine: MachineRow): MoveBlock | null {
  const block = machineBlock(machine, teamId, authOf(machine.machine_id));
  if (block !== null) return block;
  // session_move は、この項目ができる前に端末へ置いた写しには無い
  if (machine.session_move !== true) return "moveUnsupported";
  const held = containers.filter((c) => c.machine_id === machine.machine_id);
  // 前に移したときの行が残っていれば、置き換えるので数が増えない
  if (held.length >= SESSION_CONTAINERS_MAX && !held.some((c) => c.session_id === container.session_id)) return "sessionsFull";
  if (container.carry === undefined) return "carryMissing";
  return container.carry.recipients.includes(machine.machine_id) ? null : "carryNotForMachine";
}

/** 登録の終わった所有PC が 2 台以上あり、セッションが停止中なら、元の PC を先頭に選べる PC・選べない PC の順で並べる。選ばせないときは空 */
export function moveChoices(facts: Facts): readonly MoveChoice[] {
  const { container, teamId } = facts;
  const machines = facts.machines.filter((m) => m.state !== "pending");
  const source = machines.find((m) => m.machine_id === container.machine_id);
  if (container.state !== "stopped" || container.moving_to !== undefined || source === undefined || machines.length < 2) return [];
  const others = machines
    .filter((m) => m !== source)
    .map((machine): MoveChoice => ({ machine, isSource: false, block: targetBlock(facts, machine) }))
    .sort((a, b) => Number(a.block !== null) - Number(b.block !== null) || a.machine.name.localeCompare(b.machine.name));
  // 元の PC では、今の「再開」と同じく NDF の認証の不足で止めない
  return [{ machine: source, isSource: true, block: machineBlock(source, teamId, "unknown") }, ...others];
}

/** 再開する PC。人が選んだ PC が使えればそれ、元の PC が切れていれば使える別の PC、ほかは元の PC */
export function chosenOf(choices: readonly MoveChoice[], pickedId: string | null): MoveChoice | null {
  const picked = choices.find((c) => c.machine.machine_id === pickedId && c.block === null);
  if (picked !== undefined) return picked;
  const source = choices.find((c) => c.isSource) ?? null;
  return source?.block === "offline" ? (choices.find((c) => c.block === null) ?? source) : source;
}

/** 引継ぎ文書から新しく始めるしかないか。元の PC が切れていて、再開用のコピーも無い停止中のセッションが当たる */
export const needsHandoff = (container: ContainerRow, choices: readonly MoveChoice[]): boolean => container.carry === undefined && choices.some((c) => c.isSource && c.block === "offline");

type Held = { readonly containers: readonly ContainerRow[]; readonly followsMoves: boolean };

/** 元の PC に残る分のうち、その PC のもの。取りやめたか失敗した移す先の行は carry_settled を持たないので、入らない */
export const leftOn = ({ containers, followsMoves }: Held, machineId: string): readonly ContainerRow[] => (followsMoves ? containers.filter((c) => c.machine_id === machineId && c.carry_settled !== undefined) : []);

/** 今のセッションの、元の PC に残る分。何度も移していれば、複数の PC に残る。移した後の元の行からは引かない */
export const leftBehind = ({ containers, followsMoves }: Held, container: ContainerRow): readonly ContainerRow[] => (followsMoves && !isMovedRow(container) ? containers.filter((c) => c.session_id === container.session_id && c.carry_settled !== undefined) : []);

/** フロントに出す段階。受け取っています・セッションのファイルを戻しています・会話を起動しています */
export const MOVE_STAGES = ["receive", "restore", "wake"] as const;
type MoveStage = (typeof MOVE_STAGES)[number];

// 移す先の PC が進める段階と、フロントに出す段階。ほかの段階は、移している間には通らない
const STAGE_OF: Partial<Record<SessionStep, MoveStage>> = { image: "receive", access: "receive", project_image: "receive", container: "receive", repository: "restore", carry: "restore", sidecar: "restore", handoff: "restore", secrets: "restore", claude: "wake" };

/** 移している様子。machineId は移す先の PC。cancellable は、まだ取りやめられるか（会話を起こしてよいと API が確かめる前） */
export type MovePhase =
  | { readonly kind: "moving"; readonly machineId: string; readonly stage: MoveStage; readonly cancellable: boolean }
  | { readonly kind: "failed"; readonly machineId: string; readonly code: string }
  | { readonly kind: "moved"; readonly machineId: string; readonly target: ContainerRow | null }
  /** 別の PC から移ってきて、動いた後。machineId は今の PC、carried は受け取ったコピー */
  | { readonly kind: "arrived"; readonly machineId: string; readonly carried: NonNullable<ContainerRow["carried"]> };

export function movePhase(container: ContainerRow, containers: readonly ContainerRow[]): MovePhase | null {
  const rows = containers.filter((c) => c.session_id === container.session_id && c.machine_id !== container.machine_id);
  const rowAt = (machineId: string) => rows.find((c) => c.machine_id === machineId) ?? null;
  const stageOf = (row: ContainerRow | null): MoveStage => (row?.step == null ? undefined : STAGE_OF[row.step]) ?? "receive";
  if (container.moving_to !== undefined) return { kind: "moving", machineId: container.moving_to, stage: stageOf(rowAt(container.moving_to)), cancellable: true };
  if (container.state === "moved" && container.moved_to !== undefined) {
    const target = rowAt(container.moved_to);
    // 元の行は、会話を起こす直前に移動済みになる
    if (target?.state === "resuming" && stageOf(target) === "wake") return { kind: "moving", machineId: container.moved_to, stage: "wake", cancellable: false };
    return { kind: "moved", machineId: container.moved_to, target };
  }
  const code = container.state === "stopped" ? container.problem?.code : undefined;
  // 準備に失敗すると、API が元の行と移す先の行に同じ理由を残す。前に別の PC で失敗した行も残るので、最後のものにする
  const failed = code === undefined ? undefined : rows.filter((c) => c.state === "moved" && c.moved_to === container.machine_id && c.problem?.code === code).sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))[0];
  if (code !== undefined && failed !== undefined) return { kind: "failed", machineId: failed.machine_id, code };
  // 会話を起こすまでは、元の PC の会話に段階を出す
  return container.carried === undefined || container.state === "resuming" ? null : { kind: "arrived", machineId: container.machine_id, carried: container.carried };
}
