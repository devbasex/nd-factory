import type { MessageFeature } from "@nd-factory/contracts/feature-flags";
import { lazy, type ReactNode, Suspense } from "react";
import { useI18n } from "../../i18n/context.ts";
import { PollingShownContext } from "../shared/foreground-polling.ts";
import { LocalEnvs, LocalEnvsSummary } from "../shared/local-envs.tsx";
import { PlaceContext } from "../shared/place.tsx";
import { Button } from "../../ui/button.tsx";
import { ScenarioPanel } from "../mission/mission-scenarios.tsx";
import { AcceptanceDetail } from "./acceptance-detail.tsx";
import { ApprovalPanel, QueuePanel } from "./approval-panel.tsx";
import { OpenFileTitle } from "./editor-files.tsx";
import { placeFlags } from "./local-session-panels.ts";
import { scenariosBlockedOf, type TalkState } from "./local-session-state.ts";
import type { Talk } from "./local-session-talk.ts";
import { KnownReposContext } from "./queue-panel.tsx";
import { RunContent } from "./run-detail.tsx";
import { ControlButtons } from "./session-control.tsx";
import { SessionQueuePanel } from "./session-queue-panel.tsx";
import { type PanelKind, panelOf, panelTabs, ProgressPin, SidePanel } from "./side-panel.tsx";
import { TerminalSingle, TerminalSwitch } from "./terminal-single.tsx";

// 会話の横のパネルと、その中身

// エディターのパネル（CodeMirror 6）は、開いたときだけ読み込む。会話を開くまでに読む JS を増やさない（web-foundation.md の「性能の目標」）
const EditorPanel = lazy(async () => ({ default: (await import("./editor-panel.tsx")).EditorPanel }));

/** search は、そのパネルが指す中身の URL の後ろの値 */
type BodyProps = { talk: Talk; state: TalkState; search: string };

function MaterialBody({ talk, state: { session } }: BodyProps) {
  const { t } = useI18n();
  const { client, io, frame, writing, panels, approvals } = talk;
  // 承認資料の「質問する」は、質問のカードと同じ下書きの入口で入力欄へ入れる
  const ask = (title: string) => {
    writing.appendDraft(t("local.approval.askDraft", { title }));
    // パネルが会話を覆っていれば、閉じて入力欄を見せる
    if (panels.panel !== null) panels.closePanel();
  };
  const isBlocked = session.role === "conductor" || talk.refused || talk.stopped || writing.action.busy;
  return <ApprovalPanel client={client} io={io} frame={frame} onAsk={isBlocked ? null : ask} onSettled={approvals.reload} />;
}

function RunBody({ talk, state, search, kind }: BodyProps & { kind: "run" | "talk" }) {
  const { client, place, queueRow, approvals, repos, panels } = talk;
  return (
    <RunContent client={client} kind={kind} search={search} machineId={place.opened.machine_id} containerId={place.opened.container_id} queueRow={queueRow} approvals={approvals} halted={state.queueHalted} frozenAt={talk.queue.frozenAt} known={repos.knownRepos} now={panels.now} back />
  );
}

/** このセッションのプロジェクトの、この PC の検証環境。閉じて始める。フィーチャートグル local_environment が Off の間と、プロジェクトの検証環境を使わないミッションのセッションでは出さない */
function TalkLocalEnv({ talk }: Pick<BodyProps, "talk">) {
  const { t } = useI18n();
  const { client, io, place, container, isSession, stopped, refused, returnTo, writing, panels } = talk;
  if (!isSession || container === null || container.consultation !== null || place.flags.get("local_environment") !== true) return null;
  const source = { client, io, returnTo, target: { machineId: container.machine_id, projectId: container.project_id } };
  const ask = () => {
    writing.appendDraft(t("local.env.askDraft"));
    // パネルが会話を覆っていれば、閉じて入力欄を見せる
    if (panels.panel !== null) panels.closePanel();
  };
  return (
    <section className="nd-queue-card" data-card="local-env" aria-label={t("local.env.title")}>
      <details>
        <summary>
          {t("local.env.title")}{" "}
          <span className="nd-note">
            <LocalEnvsSummary {...source} />
          </span>
        </summary>
        <LocalEnvs {...source} empty={<Button disabled={stopped || refused} onClick={ask}>{t("local.env.ask")}</Button>} />
      </details>
    </section>
  );
}

function QueueBody({ talk, state, search }: BodyProps) {
  const { client, io, place, queueRow, approvals, queue, panels } = talk;
  const { machine_id: machineId, container_id: containerId } = place.opened;
  return (
    <>
      <TalkLocalEnv talk={talk} />
      <QueuePanel
        waiting={approvals.waiting}
        queue={talk.isSession ? <SessionQueuePanel client={client} device={io.device} machineId={machineId} containerId={containerId} waiting={approvals.asks} queue={queue.queue} place={queueRow === null ? null : { machine_id: queueRow.machine_id, session_id: queueRow.session_id }} triage={queueRow ?? {}} receivedAt={queue.receivedAt} halted={state.halted} beforeResume={queue.beforeResume} frozenAt={queue.frozenAt} search={search} opened={panels.content} now={panels.now} ordering={queue.ordering} own={queue.own} /> : null}
      />
    </>
  );
}

function ScenariosBody({ talk, state: { session } }: BodyProps) {
  const { sending } = talk.writing;
  // 始めたら会話を見せる。送れなくても入力欄へは戻さない。書きかけの文を消さず、もう一度選べば送れる
  const start = (text: string, feature: MessageFeature) => {
    sending.send(text, [], () => {}, feature);
    talk.panels.backToTalk();
  };
  return <ScenarioPanel blocked={scenariosBlockedOf(talk, session)} sending={sending.busy || sending.sending !== null} onSend={start} />;
}

function EditorBody({ talk }: BodyProps) {
  const { client, container, control, editorMachine, editorMenuHost, panels } = talk;
  const { openFile } = panels;
  if (container === null || openFile === undefined) return null;
  return (
    <Suspense fallback={null}>
      <EditorPanel key={openFile.id} client={client} machine={editorMachine} container={container} id={openFile.id} name={null} menuHost={editorMenuHost} onFind={panels.openFileSearch} resume={control === null ? null : <ControlButtons control={control} only={["resume"]} />} />
    </Suspense>
  );
}

function TestBody({ talk: { client, io, place }, search }: BodyProps) {
  return <AcceptanceDetail key={search} client={client} io={io} machineId={place.opened.machine_id} containerId={place.opened.container_id} search={search} back />;
}

const TerminalBody = ({ talk }: BodyProps) => <TerminalSingle containerId={talk.place.opened.container_id} />;

/** パネルの種類ごとの中身 */
const BODIES: Readonly<Record<PanelKind, (props: BodyProps) => ReactNode>> = {
  approval: MaterialBody,
  question: MaterialBody,
  verification: MaterialBody,
  queue: QueueBody,
  scenarios: ScenariosBody,
  editor: EditorBody,
  talk: (props) => <RunBody {...props} kind="talk" />,
  run: (props) => <RunBody {...props} kind="run" />,
  test: TestBody,
  terminal: TerminalBody,
};

function PanelBody({ kind, ...props }: BodyProps & { kind: PanelKind }) {
  const Body = BODIES[kind];
  return (
    <KnownReposContext value={props.talk.repos.knownRepos}>
      <Body {...props} />
    </KnownReposContext>
  );
}

type SideProps = Omit<BodyProps, "search">;

/** URL が指す、会話の中に描くパネル */
function CoveringPanel({ talk, state }: SideProps) {
  const { place, panels } = talk;
  const { panel } = panels;
  const { search } = place.location;
  if (panel === null) return null;
  const { container_id: containerId } = place.opened;
  const title = panel === "editor" ? <OpenFileTitle containerId={containerId} menuHost={talk.setEditorMenuHost} /> : panel === "terminal" ? <TerminalSwitch containerId={containerId} /> : null;
  return (
    <SidePanel
      key={panel}
      kind={panel}
      stay={panels.stay}
      tabFocus={panels.tabFocus}
      tabs={panelTabs(search, panels.content, place.scenariosOn)}
      onTab={panels.openTab}
      onClose={panels.closePanel}
      goesBack={panels.isFromFiles}
      title={title}
    >
      <PanelBody kind={panel} talk={talk} state={state} search={search} />
    </SidePanel>
  );
}

/** パネルの配置で、枠の横のパネルへ描く、この会話の中身 */
function DockedPanels({ talk, state }: SideProps) {
  const { t } = useI18n();
  const { place, panels } = talk;
  const { dock, tab } = place;
  if (dock === null) return null;
  return place.ownDocks.map(({ id, place: at }) => {
    const kind = panelOf(at.search);
    if (kind === null) return null;
    const { stay, tabFocus } = placeFlags(at.state);
    return (
      <PlaceContext key={id} value={at}>
        {/* 会話のタブが見えない間も、パネルの中身は見えている */}
        <PollingShownContext value>
          <SidePanel
            key={kind}
            dock={id}
            kind={kind}
            stay={stay}
            tabFocus={tabFocus}
            tabs={[]}
            onTab={panels.openTab}
            onClose={() => dock.close(id)}
            heading={id === "progress" ? <ProgressPin name={tab?.name ?? t("local.session.flow")} /> : null}
          >
            <PanelBody kind={kind} talk={talk} state={state} search={at.search} />
          </SidePanel>
        </PollingShownContext>
      </PlaceContext>
    );
  });
}

/** 会話の横のパネル */
export function TalkPanels(props: SideProps) {
  return (
    <>
      <CoveringPanel {...props} />
      <DockedPanels {...props} />
    </>
  );
}
