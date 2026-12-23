import { githubRequestsResponse } from "@nd-factory/contracts/machine-endpoint";
import { join } from "node:path";
import { createIsolatedDockerExec } from "../../docker-config.ts";
import { createGithubGate, GITHUB_WRITES_FILE } from "../../github-gate.ts";
import { createGithubLinks } from "../../github-links.ts";
import { readTextOrNull, writeFileAtomic } from "../../state.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";
import { isUnanswered, type Step } from "../link.ts";

/** ミッションのセッションの git と gh を通す、GitHub の仲立ち（work-repository.md の「GitHub の仲立ち」） */
export async function createArea({ base: { deps, dir, io, log, now, signal, status, waker }, link: { exchange, finish, handleFailure }, sessions }: RunContext): Promise<RunArea> {
  const sessionContainers = sessions.manager;
  const githubGate = await createGithubGate({
    ...(deps.githubFetch === undefined ? {} : { fetch: deps.githubFetch }),
    readToken: () => sessionContainers.githubToken(),
    now,
    store: {
      load: async () => JSON.parse((await readTextOrNull(join(dir, GITHUB_WRITES_FILE))) ?? "[]") as unknown,
      save: async (writes) => await writeFileAtomic(join(dir, GITHUB_WRITES_FILE), JSON.stringify(writes), 0o600),
    },
    onDue: () => waker.wake(),
    log,
  });
  let githubRequestsDue = false;
  // 起こしてから見つけたミッションのセッション。初めて見つけたら、効いている許可を受け取る
  const knownMissions = new Set<string>();
  const githubLinks = createGithubLinks({
    exec: deps.editorExec ?? createIsolatedDockerExec(dir, io.env, io.home),
    container: (sessionId) => sessions.containerOf(sessionId),
    handle: (session, call) => githubGate.handle(session, call),
    log,
  });
  const readMissions = async (): Promise<boolean> => {
    let found = false;
    const missions = await sessionContainers.missions();
    // 読んでいる間に止めたら、張り直さない
    githubLinks.follow(status.paused || signal?.aborted === true ? [] : missions);
    if (missions.some((mission) => !knownMissions.has(mission.sessionId))) {
      githubRequestsDue = true;
      found = true;
    }
    for (const mission of missions) knownMissions.add(mission.sessionId);
    return found;
  };

  /** GitHub の仲立ちの依頼・結果・扱った書き込みを送り、本人の答えを受け取る。公開の文は、受け取った 1 回だけ出す（work-repository.md の「GitHub の仲立ち」） */
  const doGithubRequests = async (): Promise<Step> => {
    githubRequestsDue = false;
    const sent = githubGate.next() ?? { asks: [], results: [], writes: [] };
    const { data, failed } = await exchange("github_requests", "github_requests/update", sent, githubRequestsResponse);
    if (failed !== null) {
      githubRequestsDue = isUnanswered(failed);
      return handleFailure(failed);
    }
    // 数だけを残す。宛先と文は書かない
    log("github_requests_exchanged", { asks: sent.asks.length, results: sent.results.length, writes: sent.writes.length, grants: data.grants.length, publications: data.publications.length, checks: data.checks?.length ?? 0 });
    // 公開の文を出すのは待たず、会話の送信を止めない
    void githubGate.settle(sent, data).catch(() => log("github_gate_failed", { reason: "settle" }));
    return await finish(null);
  };
  return {
    steps: { github_requests: doGithubRequests },
    due: () => ({ githubRequestsDue: githubRequestsDue || githubGate.next() !== null }),
    heard: (response) => {
      if (response.has_github_requests === true) githubRequestsDue = true;
    },
    readMissions,
    pausing: () => githubLinks.follow([]),
    close: () => githubLinks.follow([]),
  };
}
