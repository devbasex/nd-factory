import type { AreaJobs } from "@nd-factory/contracts/runtime-channel";
import { acceptanceListsOf, readAskedTests } from "../acceptance-tests.ts";
import { allotSlots, applyLimit } from "../concurrency.ts";
import { readDefaultBranch, recommendPhase } from "../default-branches.ts";
import { orderSupervisor } from "../ndf-runs.ts";
import { createOwnIssuesReads } from "../own-issues.ts";
import { checkQueueAdd, giveQueueAdd, settleQueueAdd } from "../queue-adds.ts";
import { cloneFor, type SessionPlace } from "../session-approvals.ts";
import { readSessionQueue } from "../session-queues.ts";
import { statusRunner } from "../session-status.ts";
import type { SessionJobsDeps, UnknownResults } from "./area.ts";

// キューの範囲の仕事。セッションのキューの組み立て・並び順・計画への追加・自分の Issue・受け入れテストの読み取りと、同時実行の割り振り
// （docs/nd-factory/detail/session-queues.md の「どこで読み、どこで決めるか」）

export function createJobs({ runnerOf, maskedRunnerOf, sharedRunnerOf, signal }: SessionJobsDeps): AreaJobs<"queues"> {
  const placeOf = (sessionId: string): SessionPlace => ({ container_id: sessionId, run: (command) => runnerOf(sessionId, command) });
  return {
    read_queue: async ({ session_id, now, facts, viewed }) => {
      const problems: string[] = [];
      const shell = { raw: (command: string) => runnerOf(session_id, command), masked: (command: string) => maskedRunnerOf(session_id, command), status: statusRunner({ sharedRunnerOf }, session_id, { startedFor: now, masked: true }) };
      const queue = await readSessionQueue(shell, now, facts, (reason) => problems.push(reason), signal, viewed);
      return { queue, facts, problems };
    },
    allot_slots: async (params) => allotSlots(params),
    limit_queue: async ({ session_id, limit, command }) => await applyLimit(runnerOf(session_id, "sh"), limit, command, signal),
    find_clone: async ({ session_id, repository }) => (await cloneFor(placeOf(session_id), repository, signal))?.path ?? null,
    order_queue: async ({ session_id, path, names }) => await orderSupervisor(runnerOf(session_id, "ndf"), path, names, signal),
    read_own_issues: createOwnIssuesReads(placeOf, signal),
    read_default_branch: async ({ session_id, repository }) => await readDefaultBranch(runnerOf(session_id, "gh"), repository, signal),
    recommend_phase: async ({ session_id }) => await recommendPhase(runnerOf(session_id, "sh"), signal),
    check_queue_add: async (params) => await checkQueueAdd(params, placeOf(params.add.session_id), signal),
    give_queue_add: async (params) => await giveQueueAdd(params, placeOf(params.add.session_id), signal),
    settle_queue_add: async (params) => await settleQueueAdd(params, placeOf(params.add.session_id), signal),
    build_acceptance_lists: async ({ session_id, rows, read_at, previous, origins }) =>
      await acceptanceListsOf({ rows, readAt: read_at, previous, githubOf: (path) => origins.get(path) ?? null, readAsked: async () => await readAskedTests(placeOf(session_id), signal) }),
  };
}

export const UNKNOWN_RESULTS: UnknownResults<"queues"> = {
  order_queue: { state: "unknown", text: "並び順を ndf が受けたか分からない" },
  give_queue_add: { state: "unknown", text: null },
};
