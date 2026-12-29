import type { SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import type { MachineRow, SessionContainerRow } from "@nd-factory/contracts/rows/local";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { teamEnabled } from "../../machines/rows.ts";
import { seatOf } from "../../teams/seats-of.ts";
import { conversationLanguageOfUser } from "../../users/profile.ts";
import { readContainers } from "../consultations.ts";
import { clisFor, givenSecrets, takesAccountSecrets } from "../session-secrets.ts";
import { handoverToDeliver } from "../handovers.ts";
import { materialsFor } from "../consultation-materials.ts";
import { openSourceOf } from "../session-moves.ts";
import { patched, write } from "./rows.ts";
import { withoutMaterials } from "./consultations.ts";

// nd ランタイムへ渡す指示

const startsWithSecrets = (row: SessionContainerRow, machine: Pick<MachineRow, "runtime_version" | "runtime_features">): boolean => row.instruction === "start" && ((row.secret_ids?.length ?? 0) > 0 || takesAccountSecrets(row, machine));

const startsWithClouds = (row: SessionContainerRow): boolean => row.instruction === "start" && (row.clouds?.length ?? 0) > 0;

const startsWithHandoff = (row: SessionContainerRow): boolean => row.instruction === "start" && row.state === "preparing" && row.continue_from !== undefined;

type Machine = Pick<MachineRow, "machine_id" | "user_id" | "enabled_team_ids" | "runtime_version" | "runtime_features">;

/** 指示に添えるものを決める材料。セッションの ID で引く表は、添えるものがあるセッションだけを持つ */
type Added = Required<Pick<Supports, "withCloudTokens" | "withHandoffs" | "withExtension" | "withForces" | "withRestarts" | "withConsultations">> & {
  readonly machine: Machine;
  readonly clis: ReadonlyMap<string, SessionInstruction["clis"]>;
  readonly language: Awaited<ReturnType<typeof conversationLanguageOfUser>> | null;
  readonly hands: ReadonlyMap<string, NonNullable<ReturnType<typeof handoverToDeliver>>["instruction"]>;
  readonly moving: readonly SessionContainerRow[];
  readonly materials: ReadonlyMap<string, Awaited<ReturnType<typeof materialsFor>>>;
};

// 始める指示に添える、渡すシークレットとクラウドの印と、それに要る CLI
const givenMarks = (row: SessionContainerRow, { machine, clis, withCloudTokens }: Added) => ({
  ...(startsWithSecrets(row, machine) ? { secrets: true as const } : {}),
  ...((clis.get(row.session_id)?.length ?? 0) > 0 ? { clis: clis.get(row.session_id) } : {}),
  ...(withCloudTokens && startsWithClouds(row) ? { cloud_tokens: true as const } : {}),
});

// 始める指示に添える、会話の始め方
const startMarks = (row: SessionContainerRow, { withHandoffs, withExtension, language }: Added) => ({
  ...(withHandoffs && startsWithHandoff(row) ? { handoff: true as const } : {}),
  ...(row.instruction === "start" && language !== null ? { language } : {}),
  ...(withExtension && row.instruction === "start" ? { context_extension: true as const } : {}),
});

const isForced = (row: SessionContainerRow): boolean => row.force === true && (row.instruction === "stop" || row.instruction === "delete");

const pushedCommit = ({ instruction, push }: SessionContainerRow) => (instruction !== "push" || push === undefined ? {} : { commit: push.commit, ...(push.base === undefined ? {} : { base: push.base }) });

// 相談のセッションの指示に添える、相談の印・選んだ材料・push するコミット
const consultationFields = (row: SessionContainerRow, { withConsultations, materials }: Added) =>
  withConsultations && row.consultation !== undefined ? { consultation: { ...withoutMaterials(row.consultation), web: true }, ...(materials.has(row.session_id) ? { materials: materials.get(row.session_id) } : {}), ...pushedCommit(row) } : {};

// nd ランタイムへ渡す指示 1 つ
const instructionOf = (row: SessionContainerRow, kind: NonNullable<SessionContainerRow["instruction"]>, added: Added) => ({
  session_id: row.session_id,
  generation: row.generation,
  kind,
  repository: row.repository,
  branch: row.branch,
  confirmed: row.confirmed,
  team_id: row.team_id,
  ...givenMarks(row, added),
  ...startMarks(row, added),
  ...(kind === "run" && row.continued_run !== undefined ? { issue: row.continued_run.issue } : {}),
  ...(added.hands.has(row.session_id) ? { handover: added.hands.get(row.session_id) } : {}),
  ...(added.withForces && isForced(row) ? { force: true as const } : {}),
  ...(added.withRestarts && kind === "stop" && row.restart_at !== undefined ? { restart: true as const } : {}),
  ...(added.moving.includes(row) ? { carry: true as const } : {}),
  ...consultationFields(row, added),
});

// まだ終えていない指示を、作った順（セッションの ID の順）に返す。withTeams なら、使用するチームを添えて nd ランタイムに判定させ、
// 判定できない前の版には、使用するチームの外（席を失ったか、オフにした）の start を渡さない。
// シークレットを受け取れない前の版には、渡すシークレットのある start を渡さず、失敗にする（値の無いまま始めさせない）。
// withConsultations でない前の版には、相談の start と push を渡さない。withRuns でない前の版には、run を渡さない。
// withClis なら、渡すシークレットと、証明を渡すクラウドが要る CLI を start に添える。
// withCloudTokens なら、クラウドの 1 時間の証明を渡すと決めた start に印を付ける。受け取れない前の版には付けず、連携を渡さない
// withHandoffs なら、「前のセッションから続ける」で始めた最初の start に印を付ける。再開では付けない（置いた文書は、新しい会話が書き直していることがある）
// withLanguages なら、start に持ち主の対話の言語を載せる（session-claude.md の「対話の言語」）
// withHandovers なら、まだ渡していない hand を、渡す文を添えて 1 回だけ返す。返す前に行の texts を消し、二度と返さない。消せなければ返さない（次の要求で返す）。
// 渡した後の hand と、withHandovers でない前の版への hand は返さない
// withMaterials なら、相談の start に、選んだ材料のうち持ち主に今見えるものを載せる（work-repository.md の「材料を足す」）。consultation には選んだ ID を載せない
// 別の PC から移す準備の start には、コピーを戻す印 carry を付ける。withMoves でない版には渡さない（起こしてよいかを確かめずに起こす）
// withExtension なら、start に、会話の量の上限の延長に答えられる印を付ける（context-extension.md の「nd ランタイムと API」）
// withForces なら、強制の stop と delete に印を付ける。受けられない前の版には付けず、区切ってから止めさせる
// withRestarts なら、再起動の途中の stop に印を付ける。印を知らない前の版には付けない
// withPauses なら、一時停止とそこからの再開（pause・unpause）を返す。扱えない版と、フィーチャートグル session_pause が Off の間は返さない
type Supports = { readonly withPauses?: boolean; readonly withExtension?: boolean; readonly withForces?: boolean; readonly withRestarts?: boolean; readonly withMoves?: boolean; readonly withMaterials?: boolean; readonly withTeams: boolean; readonly withSecrets: boolean; readonly withConsultations: boolean; readonly withRuns: boolean; readonly withClis: boolean; readonly withCloudTokens?: boolean; readonly withHandoffs?: boolean; readonly withLanguages?: boolean; readonly withHandovers?: boolean; readonly nowMs: number };

export async function sessionInstructions(db: Db, machine: Machine, { withPauses = false, withExtension = false, withForces = false, withRestarts = false, withMoves = false, withMaterials = false, withTeams, withSecrets, withConsultations, withRuns, withClis, withCloudTokens = false, withHandoffs = false, withLanguages = false, withHandovers = false, nowMs }: Supports): Promise<{ instructions: SessionInstruction[]; enabled_team_ids?: Id<"team">[] }> {
  const all = await readContainers(db, machine.machine_id);
  const unable = withSecrets ? [] : all.filter((row) => startsWithSecrets(row, machine));
  for (const row of unable) await write(db, patched(row, { state: "failed", step: "secrets", problem: { code: "runtime_outdated", text: "" }, instruction: null }, new Date(nowMs).toISOString()));
  const hands = new Map<string, NonNullable<ReturnType<typeof handoverToDeliver>>["instruction"]>();
  for (const row of withConsultations && withHandovers ? all : []) {
    const deliver = handoverToDeliver(row);
    if (deliver !== null && (await write(db, patched(row, { handover: deliver.after }, new Date(nowMs).toISOString())))) hands.set(row.session_id, deliver.instruction);
  }
  const moving = (await Promise.all(all.map(async (row) => (row.instruction === "start" && (await openSourceOf(db, row)) !== null ? [row] : [])))).flat();
  const handed = all.filter((row) => !unable.includes(row) && (withMoves || !moving.includes(row)) && (withRuns || row.instruction !== "run") && (withPauses || (row.instruction !== "pause" && row.instruction !== "unpause")) && (row.instruction !== "hand" || hands.has(row.session_id)) && (withConsultations || row.consultation === undefined || row.instruction === "stop" || row.instruction === "delete"));
  const clis = new Map(
    await Promise.all(
      handed
        .filter((row) => withClis && (startsWithSecrets(row, machine) || (withCloudTokens && startsWithClouds(row))))
        .map(async (row) => [row.session_id, clisFor(await givenSecrets(db, machine, row), withCloudTokens ? (row.clouds ?? []) : [])] as const),
    ),
  );
  const language = withLanguages && handed.some((row) => row.instruction === "start") ? await conversationLanguageOfUser(db, machine.user_id) : null;
  const materials = new Map(
    await Promise.all(
      handed
        .filter((row) => withMaterials && withConsultations && row.instruction === "start" && row.consultation !== undefined)
        .map(async (row) => [row.session_id, await materialsFor(db, machine.user_id, row.project_id, row.consultation?.materials ?? [], nowMs)] as const),
    ),
  );
  const added: Added = { machine, withCloudTokens, withHandoffs, withExtension, withForces, withRestarts, withConsultations, clis, language, hands, moving, materials };
  const open = handed.flatMap((row) => (row.instruction === null ? [] : [instructionOf(row, row.instruction, added)]));
  const teams = [...new Set(open.map((i) => i.team_id as Id<"team">))];
  const usable = await Promise.all(teams.map(async (id) => teamEnabled(machine, id) && (await seatOf(db, id, machine.user_id as Id<"usr">)) !== null));
  const enabled = teams.filter((_, index) => usable[index]);
  if (withTeams) return { instructions: open, enabled_team_ids: enabled };
  return { instructions: open.filter((i) => i.kind !== "start" || enabled.includes(i.team_id as Id<"team">)).map(({ team_id: _team, ...i }) => i) };
}
