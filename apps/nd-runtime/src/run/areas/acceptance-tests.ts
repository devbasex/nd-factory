import { join } from "node:path";
import { type AcceptanceSummaries, type AcceptanceTestsCreateRequest, acceptanceTestsCreateResponse } from "@nd-factory/contracts/machine-endpoint";
import { type AcceptanceList, acceptanceListsOf, requestsOf, savedAcceptanceLists, summariesOf } from "../../acceptance-tests.ts";
import { cloneOf } from "../../session-approvals.ts";
import { readAsks } from "../../session-asks.ts";
import { readTextOrNull, writeSmall } from "../../state.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";
import type { Step } from "../link.ts";

type SessionId = AcceptanceTestsCreateRequest["session_id"];

/** 起動し直しても残す一覧（状態ディレクトリの中）。検証依頼の回答を待つ行は NDF の一覧に無いので、前の一覧が要る */
const LISTS_FILE = "acceptance-tests.json";

/** 残しておいた一覧。無いか、読めないか、別の版が書いた形なら空から始める */
async function readSaved(dir: string): Promise<Map<string, AcceptanceList[]>> {
  try {
    return new Map(Object.entries(savedAcceptanceLists.parse(JSON.parse((await readTextOrNull(join(dir, LISTS_FILE))) ?? "{}"))));
  } catch {
    return new Map();
  }
}

/** 受け入れテストの一覧の要約値と数をハートビートに載せ、サーバーが求めた一覧を送る（docs/nd-factory/detail/acceptance-tests.md） */
export function createArea({ base: { dir, log, signal, status }, link: { exchange, finish }, sessions, queues }: RunContext): RunArea {
  /** セッションごとの一覧。止まったセッションの分も持つ。初めて読むまでは null */
  let lists: Map<string, AcceptanceList[]> | null = null;
  /** 知らせる要約値と数。行を持つ NDF から読めた、動いているセッションの分だけ */
  const summaries = new Map<SessionId, AcceptanceSummaries["lists"]>();
  /** 一覧にした読み取りの時刻と、送らなかった行の数 */
  const readAt = new Map<string, number>();
  const droppedCounts = new Map<string, number>();
  let written = "";
  let reported = "[]";
  /** 送る途中の一覧。1 つのリポジトリの要求を順に送る */
  let sending: AcceptanceTestsCreateRequest[][] = [];

  const summariesNow = (): AcceptanceSummaries[] => [...summaries].map(([session_id, listed]) => ({ session_id, lists: listed }));

  /** 回答を待つ検証依頼の行の ID。読めなければ null */
  const readAsked = async (sessionId: string): Promise<ReadonlySet<string> | null> => {
    const place = (await sessions.places()).find(({ container_id }) => container_id === sessionId);
    const clone = place === undefined ? null : await cloneOf(place, signal);
    const asks = place === undefined || clone === null ? null : await readAsks(place.run("ndf"), clone.path, signal);
    return asks === null ? null : new Set(asks.waiting.flatMap(({ material }) => material.verify?.acceptance_test_id ?? []));
  };

  /** キューと一緒に読んだ行を一覧にする。知らせるものが変わったら真 */
  const readSessions = async (): Promise<boolean> => {
    const known = (lists ??= await readSaved(dir));
    const { sessions: listed } = await sessions.manager.state();
    if (listed === undefined) return false;
    for (const { session_id, state } of listed) {
      const facts = state === "running" ? queues.issueFacts.get(session_id) : undefined;
      const read = facts?.acceptance ?? null;
      if (facts === undefined || read === null) {
        summaries.delete(session_id);
        readAt.delete(session_id);
        continue;
      }
      if (readAt.get(session_id) === read.at) continue;
      const built = await acceptanceListsOf({
        rows: read.rows,
        readAt: new Date(read.at).toISOString(),
        previous: known.get(session_id) ?? [],
        githubOf: (path) => facts.origins.get(path) ?? null,
        readAsked: async () => await readAsked(session_id),
      });
      if (built === null) continue;
      readAt.set(session_id, read.at);
      known.set(session_id, built.lists);
      summaries.set(session_id, summariesOf(built.lists));
      if (built.dropped > 0 && droppedCounts.get(session_id) !== built.dropped) log("acceptance_tests_dropped", { session_id, count: built.dropped });
      droppedCounts.set(session_id, built.dropped);
    }
    const ids = new Set<string>(listed.map(({ session_id }) => session_id));
    for (const held of [known, summaries, readAt, droppedCounts]) for (const id of held.keys()) if (!ids.has(id)) (held as Map<string, unknown>).delete(id);
    // 読んだ時刻だけが変わった一覧は書き直さない。書けなければ、次の回に書き直す
    const content = JSON.stringify([...known].map(([id, one]) => [id, summariesOf(one)]));
    if (content !== written && (await writeSmall(join(dir, LISTS_FILE), JSON.stringify(Object.fromEntries(known))))) written = content;
    return JSON.stringify(summariesNow()) !== reported;
  };

  /** 求められた一覧の次の要求を送る。受けられない一覧と、行が足りないと返った一覧はやめ、次のハートビートで求められたら初めから送る */
  const send = async (): Promise<Step> => {
    const [current] = sending;
    const request = current?.[0];
    if (current === undefined || request === undefined) return {};
    const { data, failed } = await exchange("acceptance_tests", "acceptance_tests/create", request, acceptanceTestsCreateResponse);
    if (failed?.kind === "rejected" || data?.result === "incomplete") current.length = 0;
    else if (data !== null) current.shift();
    sending = sending.filter((requests) => requests.length > 0);
    return await finish(failed);
  };

  return {
    steps: { acceptance_tests: send },
    due: () => ({ acceptanceTestsDue: sending.length > 0 }),
    unreported: () => !status.paused && JSON.stringify(summariesNow()) !== reported,
    // 要らなくなった一覧と、期限の近い一覧をサーバーが見分けるので、変わらなくても毎回載せる
    heartbeat: () => (status.paused || summaries.size === 0 ? {} : { acceptance_tests: summariesNow() }),
    // 送る間に変わった分は、送り終えたことにしない
    reported: (body) => {
      reported = JSON.stringify(body.acceptance_tests ?? []);
    },
    heard: (response) => {
      if (status.paused) return;
      for (const { session_id, github } of response.acceptance_tests_wanted ?? []) {
        if (sending.some(([request]) => request?.session_id === session_id && request.github.toLowerCase() === github.toLowerCase())) continue;
        const list = lists?.get(session_id)?.find((one) => one.github.toLowerCase() === github.toLowerCase());
        if (list !== undefined) sending.push(requestsOf(session_id, list));
      }
    },
    readSessions,
  };
}
