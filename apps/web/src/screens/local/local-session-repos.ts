import { useMemo, useRef } from "react";
import type { RefRepo } from "../../ui/github-ref.tsx";
import type { ContainerRow, SessionRow } from "./local-session-types.ts";
import type { KnownRepos } from "./queue-panel.tsx";
import type { SessionFeed } from "./session-feed.ts";
import { mainRepoOf, type SessionRepo, sessionRepoOf } from "./session-links.ts";

const refRepoOf = (main: SessionRepo | null, repositories: readonly string[]): RefRepo => ({ repo: main?.repository ?? null, redmine: main?.redmine ?? null, repositories });

/** 会話のリポジトリとプロジェクト。会話の番号とファイルの名前の行き先を引くのに使う */
export function useTalkRepos(feed: SessionFeed, container: ContainerRow | null, session: SessionRow | null) {
  const status = session?.status;
  const repo = useMemo(() => sessionRepoOf(status), [status]);
  const held = container?.repository ?? null;
  // 進捗と実行の詳細で、行のリポジトリの GitHub の owner/name を引くのに使う（#1153）。nd ランタイムが送らない前の行のため
  const sessionRepository = held ?? repo?.repository ?? null;
  const projectId = container?.project_id ?? null;
  const project = feed.projects.find((one) => one.project_id === projectId) ?? null;
  const knownRepos = useMemo<KnownRepos>(
    () => ({ session: sessionRepository, repositories: feed.repositories.filter((row) => row.project_id === projectId).map((row) => row.github_repo) }),
    [sessionRepository, projectId, feed.repositories],
  );
  // 会話の番号の行き先。状態と一覧は届くたびに作り直されるので、中身が同じなら同じ値を渡し、すべての発言を描き直さない
  const mainRepo = useRef<SessionRepo | null>(null);
  mainRepo.current = mainRepoOf(status, held, mainRepo.current);
  const refsKey = JSON.stringify(refRepoOf(mainRepo.current, knownRepos.repositories));
  const refs = useMemo(() => JSON.parse(refsKey) as RefRepo, [refsKey]);
  return { repo, sessionRepository, project, knownRepos, refs };
}
