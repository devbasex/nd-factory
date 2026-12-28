import { type MachineRow, sessionContainerCodec, sessionContainerKey, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import type { ProjectRow } from "@nd-factory/contracts/rows/projects";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { teamEnabled } from "../machines/rows.ts";
import { load, loadProject } from "../projects/rows.ts";
import { seatOf } from "../teams/seats-of.ts";

// セッションへ値（シークレット・クラウドの証明）を渡す前の照らし。渡すものを決めた後に、世代・割り当て・席が変わっていれば渡さない

/** 要求が指す世代のセッション。違うマシンのものか、前の世代なら null */
export async function sessionOfRequest(db: Db, machine: MachineRow, request: { readonly session_id: Id<"ses"> | string; readonly generation: number }): Promise<SessionContainerRow | null> {
  const session = (await load(db, sessionContainerCodec, sessionContainerKey({ machine_id: machine.machine_id, session_id: request.session_id }), "local"))?.row ?? null;
  return session?.generation === request.generation ? session : null;
}

/** 始める途中か動いているか。止めている途中のセッションには渡さない */
export const isLive = (session: SessionContainerRow): boolean => session.instruction === "start" || session.state === "running";

export const startedAt = (session: SessionContainerRow): string => session.resumed_at ?? session.created_at;

/** 発行したときの控えが、今動いている回のセッションのものか */
export const isSameRun = (issued: Pick<SessionContainerRow, "machine_id"> & { readonly session_started_at: string }, session: SessionContainerRow): boolean => issued.machine_id === session.machine_id && issued.session_started_at === startedAt(session);

type Seated = { readonly ok: true; readonly teamId: string; readonly project: ProjectRow } | { readonly ok: false; readonly refusal: "assignment_changed" | "no_seat" };

/** セッションを始めたときの割り当てが今も続き、マシンの持ち主がそのチームの席を今も持つか */
export async function stillSeated(db: Db, machine: MachineRow, session: SessionContainerRow): Promise<Seated> {
  const project = (await loadProject(db, session.project_id))?.row;
  const teamId = project?.current_team_id;
  if (project === undefined || teamId !== session.team_id || project.transfer_in_progress !== undefined) return { ok: false, refusal: "assignment_changed" };
  if (!teamEnabled(machine, teamId) || (await seatOf(db, teamId as Id<"team">, machine.user_id as Id<"usr">)) === null) return { ok: false, refusal: "no_seat" };
  return { ok: true, teamId, project };
}
