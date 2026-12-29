import { useContext, useEffect, useMemo, useRef } from "react";
import type { RouteScreenProps } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { Loading } from "../../ui/loading.tsx";
import { DetailTabContext } from "../frame/detail-tab.ts";
import { isInputRefused } from "../shared/dev-container-input.tsx";
import { usePlace } from "../shared/place.tsx";
import { RunPanel, type SessionApprovals, useSessionApprovals } from "./approval-panel.tsx";
import { DetailPanel } from "./detail-panel.tsx";
import { type KnownRepos, KnownReposContext, RunDetailBody, useRunTitle } from "./queue-panel.tsx";
import { type QueueRow, repositoryOfRun } from "./queue-view.ts";
import { RunTalkBody } from "./run-talks.tsx";
import { conversationWith } from "./session-chain.ts";
import { SessionFeedContext } from "./session-feed.ts";
import { sessionRepoOf } from "./session-links.ts";
import { containerOfRow, frozenAtOf, isBeforeResume, isContainerStopped, isHalted, SESSION_CONTAINER } from "./session-list.ts";
import { currentPlaceIn } from "./session-move-chain.ts";
import { sessionNameOf } from "./session-nav.tsx";
import { useSessionQueue } from "./session-queue.ts";
import { useStatusNow } from "./session-status-view.tsx";
import { type PanelKind, panelOf, runTarget } from "./side-panel.tsx";

type RunContentProps = Pick<RouteScreenProps<"R17">, "client"> & {
  kind: Extract<PanelKind, "run" | "talk">;
  // 実行か会話を指す、URL の後ろの値
  search: string;
  // セッションのコンテナ
  machineId: string;
  containerId: string;
  queueRow: QueueRow | null;
  approvals: Pick<SessionApprovals, "waiting" | "asks">;
  halted: boolean;
  // 一時停止で値が止まった時刻（session-list.ts の frozenAtOf）。一時停止中でなければ null
  frozenAt: string | null;
  known: KnownRepos;
  now: number;
  // 進捗へ戻るリンクを出すか。進捗が別のパネルにあれば出さない
  back: boolean;
};

/** 実行の詳細か、実行の会話の中身。会話の中のパネル（640 px 未満）と、実行の詳細のパネルが同じものを描く */
export function RunContent({ client, kind, search, machineId, containerId, queueRow, approvals, halted, frozenAt, known, now, back }: RunContentProps) {
  const isSession = SESSION_CONTAINER.test(containerId);
  const queue = isSession ? (queueRow?.queue ?? null) : null;
  if (kind === "talk") {
    // 実行の会話は読むだけにする。承認待ちの行も添えない（#1458）
    const talk = new URLSearchParams(search).get("talk");
    return isSession ? <RunTalkBody key={talk ?? ""} client={client} place={{ machine_id: machineId, session_id: containerId }} queue={queue} talk={talk} search={search} halted={halted} nowMs={now} /> : null;
  }
  const target = runTarget(search);
  return (
    <RunPanel
      waiting={approvals.waiting}
      repository={repositoryOfRun(queue, target.repo, known)}
      detail={isSession ? <RunDetailBody waiting={approvals.asks} queue={queue} halted={halted} frozenAt={frozenAt} {...target} search={search} now={now} triage={queueRow ?? {}} back={back} /> : null}
    />
  );
}

/** 開いた実行のセッションの、枠の一覧から引く今の値。rows は、別の PC へ移した会話も含む一覧 */
function useOpenedSession(params: RouteScreenProps<"R17">["params"]) {
  const feed = useContext(SessionFeedContext);
  const opened = { machine_id: params["machineId"] ?? "", container_id: params["containerId"] ?? "", session_id: params["sessionId"] ?? "" };
  // 別の PC で再開したセッションは、再開した先の値を読む
  const place = currentPlaceIn(feed, opened);
  const rows = [...feed.rows, ...feed.movedAway];
  const row = conversationWith(rows, opened)?.row ?? null;
  // 一覧に無い会話（止まった置き場の会話）の実行なら、名前を出せるよう止まった置き場の会話も読む
  const { watchPast } = feed;
  const unlisted = feed.kind === "ready" && row === null;
  useEffect(() => (unlisted ? watchPast() : undefined), [unlisted, watchPast]);
  const machine = feed.machines.find((one) => one.machine_id === place.machine_id) ?? null;
  return { place, rows, row, machine, container: containerOfRow(place, feed.containers), repositories: feed.repositories };
}
type OpenedSession = ReturnType<typeof useOpenedSession>;

/** 実行が進んでいないとみなすか。receivedAt は、キューの値を受けた時刻 */
function isRunHalted({ row, machine, container }: OpenedSession, receivedAt: string | null): boolean {
  if (container === null) return row !== null && isContainerStopped({ places: machine?.places ?? [] }, row, null);
  return isHalted(container) || isBeforeResume(container, receivedAt);
}

/** 実行のリポジトリの名前を引く、セッションとプロジェクトのリポジトリ */
function knownReposOf({ row, container, repositories }: OpenedSession): KnownRepos {
  const projectId = container?.project_id ?? null;
  return {
    session: container?.repository ?? sessionRepoOf(row?.status)?.repository ?? null,
    repositories: repositories.filter((one) => one.project_id === projectId).map((one) => one.github_repo),
  };
}

/** 題をタブへ知らせ、初めから見つからない実行（覚えた配置に残った、消したセッションの実行など）なら、URL がほかへ移ったらタブを外させる。一度出した実行は残す */
function useTabNotice(title: string | null, isRead: boolean): void {
  const tab = useContext(DetailTabContext);
  useEffect(() => tab?.named(title), [title]);
  const everShown = useRef(false);
  if (title !== null) everShown.current = true;
  const gone = isRead && title === null && !everShown.current;
  useEffect(() => {
    if (gone) tab?.gone();
  }, [gone]);
}

/**
 * 実行の詳細のパネル（docs/nd-factory/panel-layout-waiting.md の「詳細のタブ」）の中身。会話の部品に頼らず、開いた実行のセッションの値を枠の一覧から引く。
 * 会話のタブを閉じても、ほかの会話へ移っても、同じ実行を出し続ける
 */
export function RunDetailScreen({ client, io, frame, params }: RouteScreenProps<"R17">) {
  const i18n = useI18n();
  const { search } = usePlace();
  const kind = panelOf(search) === "talk" ? "talk" : "run";
  const opened = useOpenedSession(params);
  const { place, rows, machine, container } = opened;
  const { machine_id: machineId, container_id: containerId } = place;
  const queueRow = useSessionQueue(client, machineId, containerId, search);
  const at = useMemo(() => ({ machine_id: machineId, container_id: containerId }), [machineId, containerId]);
  const approvals = useSessionApprovals({ client, io, frame, session: isInputRefused(machine, containerId) ? null : at });
  const receivedAt = queueRow?.received_at ?? null;
  const known = knownReposOf(opened);
  const now = useStatusNow(io.clock);

  // タブの題は、実行の会話を開いている間もその実行の題にする。計画の判断の会話は、どの実行のものでもない
  const titleOf = useRunTitle();
  const { repo, name } = runTarget(search);
  const title = titleOf(queueRow?.queue ?? null, repo, name) ?? (kind === "talk" && name === null ? i18n.t("local.queue.talk.judgeCard") : null);
  useTabNotice(title, queueRow !== undefined && SESSION_CONTAINER.test(containerId));

  return (
    <DetailPanel kind={kind} title={title} session={sessionNameOf(rows, place, i18n)}>
      {queueRow === undefined && io.online() ? (
        <Loading />
      ) : (
        <KnownReposContext value={known}>
          <RunContent
            client={client}
            kind={kind}
            search={search}
            machineId={machineId}
            containerId={containerId}
            queueRow={queueRow ?? null}
            approvals={approvals}
            halted={isRunHalted(opened, receivedAt)}
            frozenAt={frozenAtOf(container, receivedAt)}
            known={known}
            now={now}
            back={false}
          />
        </KnownReposContext>
      )}
    </DetailPanel>
  );
}
