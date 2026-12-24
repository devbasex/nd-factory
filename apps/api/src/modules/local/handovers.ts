import type { HandoverInstruction } from "@nd-factory/contracts/machine-endpoint";
import type { ConsultationHandover, HandoverTexts, MachineRow, SessionContainerRow, SessionProblemCode } from "@nd-factory/contracts/rows/local";
import { repositoryCodec } from "@nd-factory/contracts/rows/projects";
import type { HandlerContext } from "@nd-factory/core/dispatch";
import { handoverDigest, handoverFindings, hasMvvPrerequisite } from "@nd-factory/core/handover-check";
import type { Id } from "@nd-factory/core/ids";
import { supportsFeature } from "../machines/features.ts";
import { loadAll, loadProject, projectPk, workRepositoryNameOf } from "../projects/rows.ts";
import { seatOf } from "../teams/seats-of.ts";
import type { LocalDeps } from "./index.ts";

// 相談から既存のプロジェクトへ伝える（docs/nd-factory/detail/work-repository.md の「既存のプロジェクトへ伝える」）。
// 人がフロントで読んだ文だけを、本人のマシンの nd ランタイムが本人の GitHub のログインで Issue にする（I39）。
// 渡す文は、nd ランタイムへ 1 回だけ渡し、渡したらサーバーから消す。応答が無くても、二重に作らない。文とパスはログと記録に出さない

export type HandItem = { readonly project_id: string; readonly repository: string; readonly private: boolean; readonly texts: HandoverTexts; readonly read: string };

/**
 * 渡してよいか。よければ、行に残す渡すもの。だめなら断る理由と状態の番号。
 * 照らす順: 送信先が見えるか → 仕事のリポジトリでないか → 方針の見直しの前提の行 → 読んだときの値と同じか → 渡せない文字 → 今の公開の範囲（GitHub に聞く）
 */
export async function handoverOf(deps: LocalDeps, ctx: HandlerContext, row: SessionContainerRow, machine: MachineRow, item: HandItem): Promise<ConsultationHandover | { readonly status: number; readonly reason: string }> {
  if (!supportsFeature(machine, "handover")) return { status: 409, reason: "runtime_outdated" };
  const project = await loadProject(ctx.db, item.project_id);
  const teamId = project?.row.current_team_id as Id<"team"> | undefined;
  // 見えないプロジェクトは、無いときと同じに断る
  if (project === null || teamId === undefined || (await seatOf(ctx.db, teamId, machine.user_id as Id<"usr">)) === null) return { status: 404, reason: "not_found" };
  const work = await workRepositoryNameOf(ctx.db, machine.user_id);
  if (item.project_id === row.project_id || item.repository.toLowerCase() === work) return { status: 409, reason: "repository_is_work" };
  const destination = (await loadAll(ctx.db, repositoryCodec, projectPk(item.project_id), "REPO#")).find((r) => r.row.github_repo.toLowerCase() === item.repository.toLowerCase())?.row;
  if (destination === undefined) return { status: 409, reason: "repo_not_in_project" };
  if (!hasMvvPrerequisite(item.texts)) return { status: 409, reason: "mvv_prerequisite_missing" };
  // 読んだ後に文・送信先・公開の範囲のどれかが変わった
  if (handoverDigest(item) !== item.read) return { status: 409, reason: "read_changed" };
  // API が知るのは仕事のリポジトリの名前と、相談が theme.md を置くフォルダだけ。テーマと文書のパスはフロントが照らす
  const paths = row.consultation?.folder === undefined ? [] : [row.consultation.folder];
  if (handoverFindings(item.texts, { workRepository: work ?? row.repository, paths }).blocked.length > 0) return { status: 409, reason: "handover_blocked" };
  // 確かめられなければ公開とみなす。読んだときに private と見せていれば、違うので作らない
  if (((await deps.isPrivateRepository?.(destination)) === true) !== item.private) return { status: 409, reason: "visibility_changed" };
  const count = item.texts.issues.length + (item.texts.mvv === null ? 0 : 1);
  return { project_id: project.row.project_id, repository: destination.github_repo, private: item.private, count, texts: item.texts, state: "waiting", urls: [], problem: null };
}

/** 渡す文を除いた、行に残すもの */
export const withoutTexts = ({ texts: _texts, ...rest }: ConsultationHandover): Omit<ConsultationHandover, "texts"> => rest;

/** nd ランタイムへ渡す hand の中身。まだ渡していない（texts が残る）ときだけ。渡したら、行の state を creating にし、texts を消す */
export function handoverToDeliver(row: SessionContainerRow): { readonly instruction: HandoverInstruction; readonly after: ConsultationHandover } | null {
  const h = row.handover;
  if (row.instruction !== "hand" || h?.state !== "waiting" || h.texts === undefined) return null;
  return { instruction: { repository: h.repository, private: h.private, texts: h.texts }, after: { ...withoutTexts(h), state: "creating" } };
}

/** hand が別の指示に替わったとき。渡す前なら作っていない、渡した後なら作ったかを確かめられない */
export function interruptedHandover(row: SessionContainerRow): ConsultationHandover | null {
  const h = row.handover;
  if (row.instruction !== "hand" || h === undefined) return null;
  const code: SessionProblemCode = h.state === "creating" ? "hand_unknown" : "hand_failed";
  return { ...withoutTexts(h), state: "failed", problem: { code, text: "" } };
}
