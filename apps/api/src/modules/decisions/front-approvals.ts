import { FRONT_TARGETS, type FrontSeen, type FrontView } from "@nd-factory/contracts/front-check";
import type { UnreadRepositories, WaitingPlace } from "@nd-factory/contracts/machine-endpoint";
import type { ApprovalRow } from "@nd-factory/contracts/rows/decisions";
import type { SessionContainerRow } from "@nd-factory/contracts/rows/local";
import type { GithubApp } from "../projects/github-app.ts";
import { type AwaitDeps, sharedAwaitReads, withheldNow } from "./answerable.ts";
import { isFullyRead, type Open, openApprovals, undelivered, waitingApprovals } from "./waiting.ts";

// 照らし（docs/nd-factory/detail/decisions.md の「食い違いの照らし」）の、依頼の側の読み手。承認・質問・検証依頼、その回答、済んだ依頼の 3 つで、
// nd ランタイムの待っている一覧と、一覧を返す操作と同じ判定の結果を比べ、合わないものを返す。行は書かない

type FrontInput = {
  readonly machineId: string;
  /** nd ランタイムの待っている一覧。載せない版では undefined */
  readonly waiting: readonly WaitingPlace[] | undefined;
  readonly unreadRepositories: readonly UnreadRepositories[] | undefined;
  readonly sessions: ReadonlyMap<string, SessionContainerRow>;
  /** 見張りの行があるか。無ければ、この PC に待っている依頼は無い */
  readonly isWatched: boolean;
  readonly nowMs: number;
};
/** isWaiting は、nd ランタイムかサーバーに、待っている依頼があるか */
type FrontApprovals = { readonly views: readonly FrontView[]; readonly isWaiting: boolean };

const { request, settled_request, talk } = FRONT_TARGETS;

/** 同じ引数の読みを 1 度にまとめる */
function memo<Args extends readonly (string | number)[], T>(read: (...args: Args) => Promise<T>): (...args: Args) => Promise<T> {
  const held = new Map<string, Promise<T>>();
  return (...args) => {
    const key = JSON.stringify(args);
    const found = held.get(key) ?? read(...args);
    held.set(key, found);
    return found;
  };
}

const includes = ({ digests }: WaitingPlace, digest: string): boolean => (digests as readonly string[]).includes(digest);

/** まだ渡し終えていない回答。渡し始めた後は、結果だけを求める */
const answerSeen = ({ open, approval }: Open): FrontSeen[] =>
  approval === null || !undelivered(approval.row) || approval.row.answer_id === undefined
    ? []
    : [{ ref: approval.row.answer_id, session_id: open.row.container_id, reason: approval.row.delivery === "pending" ? "undelivered" : "result_missing" }];

/** この PC の依頼を照らす。どれも読むだけで、依頼を閉じることと答えることはしない */
export async function frontApprovals(deps: AwaitDeps & { readonly github: GithubApp | null }, { machineId, waiting, unreadRepositories, sessions, isWatched, nowMs }: FrontInput): Promise<FrontApprovals> {
  const { db, github } = deps;
  if (waiting === undefined) return { views: [request, settled_request, talk].map((target) => ({ target, seen: [], isUnread: () => true })), isWaiting: true };
  const placeOf = (sessionId: string): WaitingPlace | undefined => waiting.find(({ container_id }) => container_id === sessionId);
  const asked = waiting.flatMap(({ container_id, digests }) => digests.map((digest) => ({ session_id: container_id, digest })));
  const isIdle = !isWatched && asked.length === 0;
  const opens = isIdle ? [] : await openApprovals(db, machineId);

  // 同じ PR を複数の依頼が待っていても、GitHub は 1 回の照らしで 1 度だけ読む
  const asking = { ...deps, reads: sharedAwaitReads(), github: github === null ? null : { pullRequest: memo((...args: Parameters<GithubApp["pullRequest"]>) => github.pullRequest(...args)) } };
  const waitingOf = memo((projectId: string) => waitingApprovals(db, projectId));
  const withheld = async (sessionId: FrontSeen["session_id"], row: ApprovalRow): Promise<FrontSeen[]> => {
    const { reason, head } = await withheldNow(asking, row, await waitingOf(row.project_id), nowMs);
    if (reason === null) return [];
    const byTriager = row.triage === "butler" ? "held_butler" : "held_organizer";
    return [{ ref: row.material_digest, session_id: sessionId, reason: reason === "held" ? byTriager : reason, ...(head === null ? {} : { head }) }];
  };
  const requestSeen = async ({ session_id, digest }: (typeof asked)[number]): Promise<FrontSeen[]> => {
    const row = opens.find(({ open }) => open.row.container_id === session_id && open.row.digest === digest)?.approval?.row;
    if (row === undefined) return [{ ref: digest, session_id, reason: "request_missing" }];
    // 回答を渡し終えるまでは、回答の側で照らす
    return undelivered(row) ? [] : withheld(session_id, row);
  };
  // 一覧を全部は読めず、載っているかが分からない依頼。フロントでは、答えられない依頼の節に出ている
  const unconfirmed = opens.flatMap(({ open: { row: open }, approval }) => {
    const place = placeOf(open.container_id);
    return approval?.row.unconfirmed === undefined || (place !== undefined && includes(place, open.digest)) ? [] : [{ session_id: open.container_id, row: approval.row }];
  });

  const projects = isIdle ? [] : [...new Set<string>([...[...sessions.values()].map((row) => row.project_id), ...opens.map(({ open }) => open.row.project_id)])];
  const listed = (await Promise.all(projects.map((projectId) => waitingOf(projectId)))).flat().flatMap((row) => (row.origin?.machine_id === machineId ? [{ row, session_id: row.origin.container_id }] : []));
  const isOver = ({ row, session_id }: (typeof listed)[number]): boolean => {
    const place = placeOf(session_id);
    // 一覧に無いセッションは、読めなかったか止まっている。セッションがもう無いときだけ、待っていないと分かる
    if (place === undefined) return !sessions.has(session_id);
    return !includes(place, row.material_digest) && isFullyRead(row, place, unreadRepositories);
  };

  const isUnread: FrontView["isUnread"] = ({ session_id, ref }) => {
    const place = placeOf(session_id);
    return place === undefined || (place.complete === false && !includes(place, ref));
  };
  const seen = await Promise.all([...asked.map(requestSeen), ...unconfirmed.map(({ session_id, row }) => withheld(session_id, row))]);
  return {
    views: [
      { target: request, seen: seen.flat(), isUnread },
      { target: talk, seen: opens.flatMap(answerSeen), isUnread: () => false },
      { target: settled_request, seen: listed.filter(isOver).map(({ row, session_id }) => ({ ref: row.material_digest, session_id, reason: "still_listed" })), isUnread },
    ],
    isWaiting: asked.length + opens.length + listed.length > 0,
  };
}
