import { APPROVAL_ANSWERS_MAX, approvalAnswerResultsResponse, approvalAnswersResponse, approvalResponse, type ApprovalTriageResult, approvalTriagesResponse, type HeartbeatResponse, type WantedApproval } from "@nd-factory/contracts/machine-endpoint";
import type { PlaceApprovals } from "@nd-factory/contracts/runtime-channel/sessions";
import { gateOf } from "@nd-factory/contracts/rows/decisions";
import { createAnswerRunner } from "../approval-answers.ts";
import { createTriageQueue, outcomeOf, type PlacedTriage, triagesOf } from "../approval-triages.ts";
import { withEarlierRefusal, withRejection } from "../approvals-status.ts";
import type { RefusalNotices } from "../refusal-notices.ts";
import { type FailedOutcome, failedOf } from "../rejected-requests.ts";
import { approvalKey, type Askers, keepWaiting, malformedAsks, sessionApprovalDue, unreadRepositories, waitingPlaces } from "../session-approvals.ts";
import { createApprovalIntakes } from "./approval-intakes.ts";
import type { RunArea } from "./area.ts";
import type { RunBase } from "./base.ts";
import { isSettled, isUnanswered, type Link, type Step } from "./link.ts";
import type { Sessions } from "./sessions.ts";

// セッションのコンテナの実行が待っている承認と、その答え・オーガナイザーの返し

export type Approvals = ReturnType<typeof createApprovals>;

export type ApprovalsDeps = {
  readonly link: Link;
  readonly sessions: Sessions;
  readonly askersOf: (containerId: string) => Askers;
  /** 次の間隔を待たずに、コンテナの中の `ndf` の様子を読む */
  readonly readSoon: () => void;
  /** 人が触ったコンテナ */
  readonly onTouched: (containerIds: string[]) => void;
  /** 断られた・待たせていることを、出した側の会話へ 1 回だけ知らせる */
  readonly tellRefusal: RefusalNotices["tell"];
};

type AnswersDeps = Pick<ApprovalsDeps, "link" | "sessions" | "readSoon" | "onTouched"> & { readonly runningIds: () => Promise<string[]> };

/** フロントからの答えを受け取って渡し、渡せなかった結果を送る */
function createAnswers({ dir, log, now, signal }: RunBase, { link: { exchange, finish, handleFailure }, sessions: { jobs, manager }, runningIds, readSoon, onTouched }: AnswersDeps) {
  /** フロントからの答えの受け渡し。終わりは待たず、会話の送信を止めない */
  const answerRunner = createAnswerRunner({
    dir,
    nowMs: now,
    isRunning: async (containerId) => (await runningIds()).includes(containerId),
    jobs,
    takesEvidence: manager.takesApprovalEvidence,
    placeEvidence: manager.placeApprovalEvidence,
    signal,
    // 答えを渡した後は、次の間隔を待たずに待っている承認を読む
    onDone: readSoon,
    onProblem: (reason) => log("approval_answer_not_done", { reason }),
  });
  let answersDue = false;

  /** 承認への答えを受け取り、裏で渡し始める */
  const doAnswers = async (): Promise<Step> => {
    answersDue = false;
    // 断られても、ここでは何もしない: 受け取りの要求で失うものは無く、繰り返さないことは下で answersDue に残す
    const { data, failed } = await exchange("answers", "approval_answers/list", {}, approvalAnswersResponse, [], () => undefined);
    if (failed !== null) {
      // 読めない応答と拒まれた要求は繰り返さない（次のハートビートの応答で、また知らされる）
      answersDue = isUnanswered(failed);
      return handleFailure(failed);
    }
    answerRunner.accept(data.answers);
    onTouched(data.answers.map((a) => a.container_id));
    return await finish(null);
  };

  /** 渡せなかった答えの結果を送る。閉じたと返った結果（もう答えを待っていない依頼）も、片付ける */
  const doAnswerResults = async (): Promise<Step> => {
    const results = answerRunner.results().slice(0, APPROVAL_ANSWERS_MAX);
    // 断られても、ここでは何もしない: 受けられたときと同じく、下で結果を片付けて送り直さない。会話への知らせは要求の列が出す
    const { failed } = await exchange("answer_results", "approval_answer_results/create", { results }, approvalAnswerResultsResponse, results.map((r) => r.container_id), () => undefined);
    if (isSettled(failed)) answerRunner.sent(results);
    return await finish(failed);
  };

  return {
    steps: { answers: doAnswers, answer_results: doAnswerResults },
    due: () => ({ answersDue, answerResultsDue: answerRunner.results().length > 0 }),
    /** サーバーに答えがある */
    heard: () => {
      answersDue = true;
    },
  };
}

type TriagesDeps = Pick<ApprovalsDeps, "link" | "sessions" | "readSoon"> & {
  readonly runningIds: () => Promise<string[]>;
  /** 最後に読んだ、そのコンテナが待っている承認 */
  readonly waitingOf: (containerId: string) => PlaceApprovals | undefined;
  readonly intakeOf: ReturnType<typeof createApprovalIntakes>["of"];
};

/** オーガナイザーの返しをサーバーへ送り、結果をコンテナへ書き戻す */
function createTriages({ log, signal }: RunBase, { link: { exchange, finish }, sessions: { jobs }, runningIds, waitingOf, intakeOf, readSoon }: TriagesDeps) {
  /** オーガナイザーの返し（`nd-approvals answer|escalate|withdraw`。#1385）。コンテナの中のコマンドが結果を待つので、承認の読み取りより短い間隔で見に行く */
  const triages = createTriageQueue();
  /** サーバーの結果をコンテナへ書き戻す。rejected は、要求ごと断られたときの返し。取り下げは、NDF で質問を取り下げてから書く。終わりは待たず、会話の送信を止めない */
  const finishTriages = (items: readonly PlacedTriage[], results: readonly ApprovalTriageResult[], rejected?: FailedOutcome): void => {
    void (async () => {
      const running = await runningIds();
      for (const [index, item] of items.entries()) {
        const session_id = item.container_id;
        if (!running.includes(session_id)) continue;
        const found = waitingOf(session_id)?.approvals.find((a) => a.digest === item.digest);
        const retract = async (question_id: string, reason: string): Promise<string | null> =>
          found === undefined ? "質問を出したリポジトリのクローンが見つからない" : await jobs.retract_ask({ session_id, repository: found.repository, question_id, reason });
        // 捌きの控えに書く Issue（#1447）
        const issue = found === undefined || found.issue === null ? null : `${found.repository}#${found.issue}`;
        // 断られた取り次ぎの資料に、元の質問の使える選択肢を添える（#1489）
        const askLabels = found?.material?.ask?.options.map((o) => o.label) ?? null;
        // 断られた要求の承認に、モックの直し方を添える（#1698・#2560）
        const gate = found === undefined ? null : gateOf(found.step);
        const outcome = withEarlierRefusal(await outcomeOf(item, results[index], retract, issue, askLabels, gate, found), intakeOf(session_id, item.digest));
        await jobs.write_triage_outcome({ session_id, request_id: item.request_id, outcome: withRejection(outcome, rejected) });
      }
      // 取り下げた質問は、次の読み取りで待ちから消える
      readSoon();
    })().catch(() => {
      if (signal?.aborted !== true) log("approval_triages_not_written", { reason: "error" });
    });
  };

  /** オーガナイザーの返しを送り、結果をコンテナへ書き戻す。拒まれた要求は、断られたとしてコマンドへ返す */
  const doTriages = async (): Promise<Step> => {
    const items = triages.next();
    if (items.length === 0) return {};
    const { data, failed } = await exchange("triages", "approval_triages/create", { triages: items }, approvalTriagesResponse, items.map((t) => t.container_id), (rejected) => {
      finishTriages(items, items.map(() => ({ result: "refused" as const, status: rejected.status, reason: "item_invalid" as const })), failedOf(rejected));
      triages.settle(items);
    });
    if (data !== null) {
      finishTriages(items, data.results);
      triages.settle(items);
    }
    return await finish(failed);
  };

  return {
    steps: { triages: doTriages },
    due: () => ({ triagesDue: triages.next().length > 0 }),
    add: triages.add,
  };
}

export function createApprovals(base: RunBase, { link, sessions, askersOf, readSoon, onTouched, tellRefusal }: ApprovalsDeps) {
  const { log, signal } = base;
  const { exchange, finish } = link;
  const { jobs } = sessions;
  /** 動いているセッションの ID */
  const runningIds = async (): Promise<string[]> => (await sessions.places()).map((place) => place.container_id);
  /** セッションのコンテナの実行が待っている承認（読み終えるまでは null）と、最後の応答が資料を求めたもの、最後に 2xx を受けた要約値と形に合わない質問の一覧（メモリ） */
  let placeApprovals: PlaceApprovals[] | null = null;
  let wantedApprovals: readonly WantedApproval[] = [];
  let sentWaiting: string | null = null;
  const intakes = createApprovalIntakes({ log, signal }, { sessions, tellRefusal });
  /** ハートビートの応答。送った一覧と照らす（reported）まで持つ */
  let heardResponse: HeartbeatResponse | null = null;
  /** サーバーが拒んだ承認（approvalKey）。資料が変わるか待たなくなるまで送らない（メモリ） */
  const rejectedApprovals = new Set<string>();
  const waitingNow = (): string | null => (placeApprovals === null ? null : JSON.stringify([waitingPlaces(placeApprovals), malformedAsks(placeApprovals), unreadRepositories(placeApprovals)]));
  /** 待っている承認を読み直す。変わっていれば真 */
  const read = async (at: number): Promise<boolean> => {
      const found = await jobs.read_approvals({ session_ids: await runningIds(), now: at });
      // 一時停止中のセッションの分は、読む間に凍ったものも、最後に読めた値を残す
      const paused = await sessions.pausedIds();
      const waiting = [...found, ...(placeApprovals ?? []).filter(({ container_id: id }) => paused.has(id) && !found.some((one) => one.container_id === id))];
      if (signal?.aborted === true) return false;
      const changed = JSON.stringify(waiting) !== JSON.stringify(placeApprovals);
      placeApprovals = waiting;
      keepWaiting(rejectedApprovals, waiting);
      intakes.waiting(waiting);
    return changed;
  };
  const answers = createAnswers(base, { link, sessions, runningIds, readSoon, onTouched });
  const triages = createTriages(base, { link, sessions, runningIds, waitingOf: (containerId) => placeApprovals?.find((p) => p.container_id === containerId), intakeOf: intakes.of, readSoon });
  const nextApproval = () => sessionApprovalDue(wantedApprovals, placeApprovals ?? [], rejectedApprovals, askersOf);

  /** 求められた承認資料を 1 件送る。受けたら次のハートビートの応答が求めるまで、拒まれたら資料が変わるまで送らない */
  const doApproval = async (): Promise<Step> => {
    const request = nextApproval();
    if (request === null) return {};
    const { data, failed } = await exchange("approval", "approvals/create", request, approvalResponse, [request.container_id], (rejected) => {
      intakes.rejected(request, rejected);
      rejectedApprovals.add(approvalKey(request));
      log("approval_rejected", { step: request.step, status: rejected.status, reason: rejected.reason });
    });
    if (data !== null) intakes.answered(request, data);
    if (isSettled(failed)) wantedApprovals = wantedApprovals.filter((w) => w.container_id !== request.container_id || w.digest !== request.digest);
    return await finish(failed);
  };

  return {
    read,
    /** 最後に読んだ、待っている承認（読み終えるまでは null） */
    waiting: (): readonly PlaceApprovals[] | null => placeApprovals,
    area: {
      steps: { approval: doApproval, ...answers.steps, ...triages.steps },
      due: () => ({
        // 会話を送らない設定（muted）でも、答えは渡す
        ...answers.due(),
        ...triages.due(),
        approvalDue: nextApproval() !== null,
      }),
      unreported: () => waitingNow() !== sentWaiting,
      reported: (body) => {
        if (body.approvals_waiting !== undefined) sentWaiting = JSON.stringify([body.approvals_waiting, body.malformed_asks ?? [], body.approvals_unread_repositories ?? []]);
        intakes.heartbeat(body.approvals_waiting, heardResponse);
        heardResponse = null;
      },
      heard: (response) => {
        if (response.has_approval_answers === true) answers.heard();
        wantedApprovals = response.approvals_wanted ?? [];
        heardResponse = response;
      },
      readRequests: async (reading) => triages.add(triagesOf(reading)),
    } satisfies RunArea as RunArea,
  };
}
