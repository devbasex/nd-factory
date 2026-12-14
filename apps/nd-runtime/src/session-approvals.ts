import { type SessionApprovalRequest, WAITING_APPROVALS_MAX, type WaitingPlace, type WantedApproval } from "@nd-factory/contracts/machine-endpoint";
import type { Approval } from "./approvals.ts";
import type { CommandRunner } from "./command.ts";
import { githubRepoOf, readLaneStatus, readReleases } from "./ndf-runs.ts";

// セッションのコンテナの中で流した `ndf run` と `ndf queue` の、今待っている承認を読む
// （docs/nd-factory/detail/decisions.md の「セッションの承認」）

/** 動いているセッションのコンテナ 1 つ。`run` は、コンテナの中でコマンドを打つ実行器を返す */
export type SessionPlace = { container_id: WaitingPlace["container_id"]; run: (command: string) => CommandRunner };
/** コンテナ 1 つの、今待っている承認 */
export type PlaceApprovals = { container_id: WaitingPlace["container_id"]; repository: string; approvals: readonly (Approval & { pr: number | null })[] };

/** コンテナの中のリポジトリのクローンの場所と、`origin` の指すリポジトリ。読めなければ null */
export async function cloneOf(place: SessionPlace, signal?: AbortSignal): Promise<{ path: string; repository: string } | null> {
  const result = await place.run("sh")(["-c", 'printf %s "$ND_RELAY_CONTAINER_NAME"'], { timeoutMs: 30_000, ...(signal === undefined ? {} : { signal }) }).catch(() => null);
  signal?.throwIfAborted();
  const name = result?.code === 0 ? result.stdout.trim() : "";
  if (!/^[A-Za-z0-9._-]+$/.test(name)) return null;
  const path = `/work/${name}`;
  const repository = await githubRepoOf(place.run("git"), path, signal);
  return repository === null ? null : { path, repository };
}

/** 動いているコンテナの承認。読めなかったコンテナは載せない（サーバーは前の依頼を保つ） */
export async function readSessionApprovals(places: readonly SessionPlace[], signal?: AbortSignal): Promise<PlaceApprovals[]> {
  const out: PlaceApprovals[] = [];
  for (const place of places) {
    const clone = await cloneOf(place, signal);
    if (clone === null) continue;
    const status = await readLaneStatus(place.run("ndf"), clone.path, signal, true);
    const releases = status === null ? null : await readReleases(place.run("ndf"), clone.path, signal);
    if (status === null || releases === null) continue;
    const prOf = (issue: number | null): number | null => status.items.find((item) => item.issue === issue)?.pr ?? null;
    const approvals = [...status.approvals, ...releases.map(({ level: _level, ...release }) => release)].map((approval) => ({ ...approval, pr: prOf(approval.issue) }));
    out.push({ container_id: place.container_id, repository: clone.repository, approvals });
  }
  return out;
}

/** ハートビートに載せる、待っている承認の要約値 */
export const waitingPlaces = (places: readonly PlaceApprovals[]): WaitingPlace[] =>
  places.map(({ container_id, repository, approvals }) => ({ container_id, repository, digests: approvals.slice(0, WAITING_APPROVALS_MAX).map(({ digest }) => digest) }));

/** サーバーが求めるセッションの承認のうち、今も待っているものの最初の 1 件 */
export function sessionApprovalDue(wanted: readonly WantedApproval[], places: readonly PlaceApprovals[]): SessionApprovalRequest | null {
  for (const { container_id, digest } of wanted) {
    const place = places.find((p) => p.container_id === container_id);
    const approval = place?.approvals.find((a) => a.digest === digest);
    if (place !== undefined && approval !== undefined) return { container_id, repository: place.repository, ...approval };
  }
  return null;
}
