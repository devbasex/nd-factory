import type { FrontSeen, FrontSides, FrontView } from "@nd-factory/contracts/front-check";
import { FRONT_DIGEST_VERSION, FRONT_STATE_TARGETS, queueDigest, statusDigest } from "@nd-factory/contracts/front-states";
import type { HeartbeatContainers, HeartbeatRequest } from "@nd-factory/contracts/machine-endpoint";
import type { SessionContainerRow } from "@nd-factory/contracts/rows/local";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { readStatuses } from "./rows.ts";
import { readQueue } from "./session-containers/queues.ts";

// 照らし（docs/nd-factory/detail/decisions.md の「食い違いの照らし」）の、セッションと会話の状態・計画と実行の側の読み手。行は書かない

type Digests = NonNullable<HeartbeatRequest["front_digests"]>;
type Reported = NonNullable<HeartbeatContainers["sessions"]>[number];
type Sessions = ReadonlyMap<string, SessionContainerRow>;
type Report = Pick<HeartbeatRequest, "front_digests" | "containers">;

/** 比べられる要約値が載っているか。載せない版と、作り方の版が違う要約値は比べない */
export const hasFrontDigests = (report: Report): report is Report & { readonly front_digests: Digests } => report.front_digests?.version === FRONT_DIGEST_VERSION;

/** 見張りの行の候補が指す値。会話の状態は会話ごとに、コンテナの様子と計画はセッションごとに分ける */
const CONTAINER_REF = "container";
const QUEUE_REF = "queue";
const statusRef = (sessionId: string): string => `status:${sessionId}`;

/** 行の今の値と違うものと、行の側の要約値（行が無ければ null）。費用が半分の結果整合で読み、違ったものだけを強い整合で読み直す */
async function differingOf<T extends { readonly digest: string }>(sent: readonly T[], stored: (asked: readonly T[], consistent: boolean) => Promise<readonly (string | null)[]>): Promise<readonly (T & { readonly stored: string | null })[]> {
  let left = sent.map((one) => ({ ...one, stored: null as string | null }));
  for (const consistent of [false, true]) {
    if (left.length === 0) break;
    const digests = await stored(left, consistent);
    left = left.map((one, n) => ({ ...one, stored: digests[n] ?? null })).filter(({ digest, stored: now }) => now !== digest);
  }
  return left;
}

/** セッションの行の状態が、PC にあるコンテナと違うか。指示の途中と、失敗・移動済みなどは、コンテナの様子と違ってよいので比べない */
function isContainerDiffering(row: SessionContainerRow, reported: Reported | undefined): boolean {
  if (row.instruction !== null || (row.state !== "running" && row.state !== "stopped" && row.state !== "paused")) return false;
  return reported?.state !== row.state || (reported.standby_at !== undefined && reported.standby_at !== (row.standby_at ?? null));
}

const digestSides = ({ digest, stored }: { readonly digest: string; readonly stored: string | null }): FrontSides => ({ runtime: `要約値 ${digest}`, server: stored === null ? "行が無い" : `要約値 ${stored}` });
const containerWord = (state: string, standbyAt: string | null | undefined): string => (typeof standbyAt === "string" ? `${state}（待機モード）` : state);
const containerSides = (row: SessionContainerRow, reported: Reported | undefined): FrontSides => ({ runtime: reported === undefined ? "コンテナが無い" : containerWord(reported.state, reported.standby_at), server: containerWord(row.state, row.standby_at) });

/** nd ランタイムが最後に読んだ値の要約値と、フロントへ返す行を比べる。要約値を比べられなければ空 */
export async function frontStates(db: Db, machineId: Id<"mch">, report: Report, sessions: Sessions, nowMs: number): Promise<readonly FrontView[]> {
  if (!hasFrontDigests(report)) return [];
  const { session, queue } = FRONT_STATE_TARGETS;
  const containers = report.containers?.sessions;
  // 上限で切った回は、載っていない会話と計画が無くなったのか、載せきれなかったのかが分からない
  const isPartial = report.front_digests.partial === true;
  const statuses = report.front_digests.statuses.filter(({ container_id }) => sessions.has(container_id));
  const queues = report.front_digests.queues.filter(({ session_id }) => sessions.has(session_id));
  const [statusesDiffering, queuesDiffering] = await Promise.all([
    differingOf(statuses, async (asked, consistent) => {
      const rows = await readStatuses(db, machineId, asked, nowMs, consistent);
      return asked.map(({ container_id, session_id }) => {
        const row = rows.get(`${container_id}#${session_id}`);
        return row === undefined ? null : statusDigest(row.status);
      });
    }),
    differingOf(queues, (asked, consistent) =>
      Promise.all(
        asked.map(async ({ session_id }) => {
          const row = await readQueue(db, machineId, session_id, nowMs, consistent);
          return row === null ? null : queueDigest(row.queue);
        }),
      ),
    ),
  ]);
  const containersDiffering = (containers === undefined ? [] : [...sessions.values()]).flatMap((row): FrontSeen[] => {
    const reported = containers?.find(({ session_id }) => session_id === row.session_id);
    return isContainerDiffering(row, reported) ? [{ ref: CONTAINER_REF, session_id: row.session_id, reason: "differs", sides: containerSides(row, reported) }] : [];
  });
  const statusKeys = new Set(statuses.map(({ container_id, session_id }) => `${container_id}#${statusRef(session_id)}`));
  const queueKeys = new Set<string>(queues.map(({ session_id }) => session_id));
  const isStatusMissing = ({ session_id, ref }: Pick<FrontSeen, "session_id" | "ref">): boolean => ref !== CONTAINER_REF && !statusKeys.has(`${session_id}#${ref}`);
  const isQueueMissing = ({ session_id }: Pick<FrontSeen, "session_id">): boolean => !queueKeys.has(session_id);
  return [
    {
      target: session,
      seen: [
        ...containersDiffering,
        ...statusesDiffering.map((one): FrontSeen => ({ ref: statusRef(one.session_id), session_id: one.container_id, reason: "differs", sides: digestSides(one) })),
      ],
      // Docker に聞けなかった回は、コンテナの状態が分からない
      isUnread: (held) => (held.ref === CONTAINER_REF && containers === undefined) || (isPartial && isStatusMissing(held)),
      isGone: (held) => !isPartial && isStatusMissing(held),
    },
    {
      target: queue,
      seen: queuesDiffering.map((one): FrontSeen => ({ ref: QUEUE_REF, session_id: one.session_id, reason: "differs", sides: digestSides(one) })),
      isUnread: (held) => isPartial && isQueueMissing(held),
      isGone: (held) => !isPartial && isQueueMissing(held),
    },
  ];
}
