import { lazy, Suspense } from "react";
import type { ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { routePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { EmptyState } from "../../ui/empty-state.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { TopBar } from "../../ui/top-bar.tsx";
import { WatchMachine } from "../shared/machine-messages.tsx";
import { EditorOpenerContext } from "./editor-open.tsx";
import { withGivenName } from "./group-sessions.ts";
import { TalkChat } from "./local-session-chat.tsx";
import { TalkPanels } from "./local-session-side.tsx";
import { type TalkState, talkStateOf } from "./local-session-state.ts";
import type { Talk } from "./local-session-talk.ts";
import type { SessionRow, TalkRead } from "./local-session-types.ts";
import { QueueBand } from "./queue-panel.tsx";
import { LocalSessionHead } from "./session-head.tsx";
import { DockLoading, PanelToggle, ProgressOpen } from "./side-panel.tsx";
import { TranscriptDetailToggle } from "./transcript-detail-toggle.tsx";

// 手元の会話のページ。見出し・流れ・横のパネルを並べる

// 手元の Chrome への接続の帯。フィーチャートグル local_browser が On の人だけが読み込む
const BrowserBar = lazy(async () => ({ default: (await import("./browser-connection.tsx")).BrowserBar }));

/** 読めたことが無いとき。つながっていなければ読めないことを、読み出しが失敗したなら失敗を言う */
function UnreadBody({ io, read }: { io: ScreenIo; read: TalkRead }) {
  const online = io.online();
  if (!online && (io.device === null || read.cacheChecked)) return <EmptyState kind="offlineNotCached" nextTo={routePath("R2")} />;
  if (online && !read.polling.online) return <ErrorNotice code="unavailable" onRetry={() => void read.retry().catch(() => {})} />;
  return <Loading />;
}

/** 会話がまだ読めていないか、見つからないときのページ */
export function UnreadTalk({ io, read }: { io: ScreenIo; read: TalkRead }) {
  const { t } = useI18n();
  const isMissing = read.status === "notFound";
  return (
    <>
      <TopBar title={t("routes.localSession.title")} />
      {isMissing ? <EmptyState kind="notFound" nextTo={routePath("R2")} /> : <UnreadBody io={io} read={read} />}
      {isMissing ? null : <DockLoading />}
    </>
  );
}

type PageProps = { talk: Talk; state: TalkState };

function TalkHead({ talk, state }: PageProps) {
  const { t } = useI18n();
  const { client, io, place, read, container, control, panels, writing } = talk;
  const { feed, dock, scenariosOn } = place;
  return (
    <LocalSessionHead
      project={talk.repos.project}
      client={client}
      io={io}
      machine={read.machine}
      session={withGivenName(state.session, feed.containers)}
      branch={read.branch}
      state={state.state}
      ended={state.running !== null}
      container={container}
      control={control}
      noticesDocked={talk.dockedControl !== null}
      reload={feed.reload}
      panelToggle={dock === null ? <PanelToggle open={panels.openPanel} /> : <ProgressOpen open={panels.openProgress} />}
      editorButton={
        talk.editorAllowed && !talk.phoneWidth ? (
          <Button onClick={() => panels.openEditorPanel(false)} data-part="editor-open">
            {t("local.panel.editor")}
          </Button>
        ) : null
      }
      detailToggle={<TranscriptDetailToggle detail={writing.detail} onChange={writing.setDetail} />}
      onScenarios={scenariosOn ? panels.openScenarios : null}
    />
  );
}

/** 流れの上に固定する、見出しと進捗の帯と、手元の Chrome への接続の帯 */
function TalkTop({ talk, state }: PageProps) {
  const { client, io, place, container } = talk;
  const { machine_id: machineId, container_id: containerId } = place.opened;
  const [answerable] = state.answerables;
  return (
    <div className="nd-local-top">
      <TalkHead talk={talk} state={state} />
      <QueueBand
        queue={talk.queue.queue}
        halted={state.queueHalted}
        frozenAt={talk.queue.frozenAt}
        search={place.location.search}
        session={talk.isSession}
        onOpen={talk.panels.forgetClosed}
        answers={answerable === undefined ? null : { count: state.answerables.length, path: answerable.path }}
        standbyAt={container?.state === "running" ? (container.standby_at ?? null) : null}
      />
      {talk.browserOn ? (
        <Suspense fallback={null}>
          <BrowserBar client={client} io={io} machineId={machineId} sessionId={containerId} returnTo={talk.returnTo} elsewhere={talk.cards.browserElsewhere} />
        </Suspense>
      ) : null}
    </div>
  );
}

/** つながりの知らせ。最後に読めた時刻と、つながらない間は古い分を読めないこと */
function ConnectionNotes({ talk: { io, place, read }, state }: PageProps) {
  const { t } = useI18n();
  const { machine, readAt, polling } = read;
  const online = io.online();
  return (
    <>
      {machine === null || !place.owner ? null : <WatchMachine machineId={machine.machine_id} saysOffline={state.saysOffline} />}
      {readAt !== null && (!online || !polling.online) ? (
        <p className="nd-note">
          {t("local.session.lastRead")} <TimeText iso={new Date(readAt).toISOString()} mode="relative" />
        </p>
      ) : null}
      {!online ? <p className="nd-note">{t("local.session.olderOffline")}</p> : null}
    </>
  );
}

/** 読み終えた会話のページ */
export function OpenTalk({ talk, session, onDeleted }: { talk: Talk; session: SessionRow; onDeleted: (() => void) | undefined }) {
  const state = talkStateOf(talk, session);
  return (
    <EditorOpenerContext value={talk.panels.editorOpener}>
      <div className="nd-local-session" data-state="rows" data-paneled={talk.panels.panel !== null}>
        <div className="nd-local-main">
          <TalkTop talk={talk} state={state} />
          <ConnectionNotes talk={talk} state={state} />
          <TalkChat talk={talk} state={state} onDeleted={onDeleted} />
        </div>
        <TalkPanels talk={talk} state={state} />
      </div>
    </EditorOpenerContext>
  );
}
