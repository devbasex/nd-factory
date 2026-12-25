import { useContext, useEffect, useMemo, useRef } from "react";
import type { RouteScreenProps } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { Loading } from "../../ui/loading.tsx";
import { PageTitleContext } from "../../ui/top-bar.tsx";
import { isByFocus } from "../frame/dock-places.ts";
import { DetailTabContext } from "../frame/detail-tab.ts";
import { isInputRefused } from "../shared/dev-container-input.tsx";
import { usePlace } from "../shared/place.tsx";
import { RunPanel, type SessionApprovals, useSessionApprovals } from "./approval-panel.tsx";
import { type KnownRepos, KnownReposContext, RunDetailBody, useRunTitle } from "./queue-panel.tsx";
import { type QueueRow, repositoryOfRun } from "./queue-view.ts";
import { RunTalkBody } from "./run-talks.tsx";
import { conversationWith } from "./session-chain.ts";
import { SessionFeedContext } from "./session-feed.ts";
import { sessionRepoOf } from "./session-links.ts";
import { containerOfRow, isBeforeResume, isContainerStopped, isHalted, SESSION_CONTAINER } from "./session-list.ts";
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
  known: KnownRepos;
  now: number;
  // 進捗へ戻るリンクを出すか。進捗が別のパネルにあれば出さない
  back: boolean;
};

/** 実行の詳細か、実行の会話の中身。会話の中のパネル（640 px 未満）と、実行の詳細のパネルが同じものを描く */
export function RunContent({ client, kind, search, machineId, containerId, queueRow, approvals, halted, known, now, back }: RunContentProps) {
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
      detail={isSession ? <RunDetailBody waiting={approvals.asks} queue={queue} halted={halted} {...target} search={search} now={now} triage={queueRow ?? {}} back={back} /> : null}
    />
  );
}

/**
 * 実行の詳細のパネル（docs/nd-factory/panel-layout-waiting.md の「詳細のタブ」）の中身。会話の部品に頼らず、開いた実行のセッションの値を枠の一覧から引く。
 * 会話のタブを閉じても、ほかの会話へ移っても、同じ実行を出し続ける
 */
export function RunDetailScreen({ client, io, frame, params }: RouteScreenProps<"R17">) {
  const i18n = useI18n();
  const { t } = i18n;
  const feed = useContext(SessionFeedContext);
  const place = usePlace();
  const { search } = place;
  const kind = panelOf(search) === "talk" ? "talk" : "run";
  const opened = { machine_id: params["machineId"] ?? "", container_id: params["containerId"] ?? "", session_id: params["sessionId"] ?? "" };
  // 別の PC で再開したセッションは、再開した先の値を読む
  const { machine_id: machineId, container_id: containerId } = currentPlaceIn(feed, opened);
  const rows = [...feed.rows, ...feed.movedAway];
  const row = conversationWith(rows, opened)?.row ?? null;
  // 一覧に無い会話（止まった置き場の会話）の実行なら、名前を出せるよう止まった置き場の会話も読む
  const { watchPast } = feed;
  const unlisted = feed.kind === "ready" && row === null;
  useEffect(() => (unlisted ? watchPast() : undefined), [unlisted, watchPast]);
  const machine = feed.machines.find((one) => one.machine_id === machineId) ?? null;
  const container = containerOfRow({ machine_id: machineId, container_id: containerId }, feed.containers);
  const queueRow = useSessionQueue(client, machineId, containerId, search);
  const at = useMemo(() => ({ machine_id: machineId, container_id: containerId }), [machineId, containerId]);
  const approvals = useSessionApprovals({ client, io, frame, session: isInputRefused(machine, containerId) ? null : at });
  const stopped = container === null ? row !== null && isContainerStopped({ places: machine?.places ?? [] }, row, null) : isHalted(container);
  const halted = stopped || (container !== null && isBeforeResume(container, queueRow?.received_at ?? null));
  const projectId = container?.project_id ?? null;
  const known: KnownRepos = {
    session: container?.repository ?? sessionRepoOf(row?.status)?.repository ?? null,
    repositories: feed.repositories.filter((one) => one.project_id === projectId).map((one) => one.github_repo),
  };
  const now = useStatusNow(io.clock);

  // タブの題は、実行の会話を開いている間もその実行の題にする。計画の判断の会話は、どの実行のものでもない
  const titleOf = useRunTitle();
  const { repo, name } = runTarget(search);
  const title = titleOf(queueRow?.queue ?? null, repo, name) ?? (kind === "talk" && name === null ? t("local.queue.talk.judgeCard") : null);
  const tab = useContext(DetailTabContext);
  useEffect(() => tab?.named(title), [title]);
  // 初めから見つからない実行（覚えた配置に残った、消したセッションの実行など）は、URL がほかへ移ったらタブを外す。一度出した実行は残す
  const everShown = useRef(false);
  if (title !== null) everShown.current = true;
  const gone = queueRow !== undefined && title === null && !everShown.current && SESSION_CONTAINER.test(containerId);
  useEffect(() => {
    if (gone) tab?.gone();
  }, [gone]);

  // 行かリンクから開いたら、同じ行をもう一度押したときも、パネルへフォーカスを移す。タブを選んだだけのときと、配置を開き直したときは移さない
  const panel = useRef<HTMLElement>(null);
  const stays = isByFocus(place) || (place.state as { stay?: unknown } | null)?.stay === true;
  useEffect(() => {
    if (!stays) panel.current?.focus({ preventScroll: true });
  }, [place.key, kind]);

  const Title = useContext(PageTitleContext) ? "h1" : "h2";
  const session = sessionNameOf(rows, currentPlaceIn(feed, opened), i18n);
  const label = t(`local.panel.${kind}`);
  return (
    <aside ref={panel} tabIndex={-1} className="nd-panel" aria-label={title === null ? label : t("frame.panels.run.name", { kind: label, name: title })} data-panel={kind}>
      <Title className="nd-visually-hidden">{label}</Title>
      {session === null ? null : (
        <p className="nd-progress-pin">
          <span data-part="run-session">{t("frame.panels.run.session", { name: session })}</span>
        </p>
      )}
      <div className="nd-panel-body">
        {queueRow === undefined && io.online() ? (
          <Loading />
        ) : (
          <KnownReposContext value={known}>
            <RunContent client={client} kind={kind} search={search} machineId={machineId} containerId={containerId} queueRow={queueRow ?? null} approvals={approvals} halted={halted} known={known} now={now} back={false} />
          </KnownReposContext>
        )}
      </div>
    </aside>
  );
}
