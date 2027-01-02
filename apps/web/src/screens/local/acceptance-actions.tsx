import { STOPPED_CONTAINER_STATES } from "@nd-factory/contracts/rows/local";
import { type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { browserEnvironment, browserName, environmentFit } from "../../app/browser-environment.ts";
import { useExtensionReady } from "../../app/browser-extension.ts";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { CopyResult, useCopy } from "../../ui/copy-button.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { AnswerPart, useApproval } from "../shared/approval-answer.tsx";
import { SearchLink, usePlace } from "../shared/place.tsx";
import { ReasonStep } from "../shared/refusal-next-step.tsx";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { TruncatedNote } from "../shared/truncated-note.tsx";
import { isDoneAsk, VerifyMaterial } from "../shared/verify-material.tsx";
import { type AcceptanceList, type AcceptanceTest, isAskedElsewhere, listedTests } from "./acceptance-view.ts";
import { registeredBrowser } from "./browser-link.ts";
import { MachineFix } from "./machine-fix.tsx";
import { controlBlock, controlMachineBlock } from "./session-control.tsx";
import { SessionFeedContext } from "./session-feed.ts";
import { isStarting } from "./session-list.ts";
import { containerPath, useSessionName } from "./session-nav.tsx";
import { useResume } from "./session-secrets.tsx";
import { withoutPanel, withPanel } from "./side-panel.tsx";

// 受け入れテストの詳細の操作（docs/nd-factory/human-checks.md の「テスト開始」「この環境で代える」「人の番」「答えた後」）。
// 始める・要らない・取り下げる・もう一度送ると、人の番の答えと、終わった後の結果

type ContainerRow = ListRow<"session_containers.list">;
type Started = NonNullable<AcceptanceTest["started"]>;
type Actual = Started["actual"];
type Environment = AcceptanceTest["environment"];

/** 一覧から外れるまで見ていたテストの終わり方。drop は「このテストは要らない」。approvalId は答えた依頼で、drop では null */
export type Ending = { readonly test: AcceptanceTest; readonly word: "as_expected" | "different" | "drop"; readonly approvalId: string | null };

/** 答えが反映されないまま、この時間を過ぎたら、Issue を見るよう出す */
const REFLECT_MS = 10 * 60_000;

/** 要る環境の名前。OS が決まっていれば添える */
export function usePlaceName(): (environment: Environment) => string {
  const { t } = useI18n();
  return ({ place, os }) => `${t(`local.queue.acceptance.places.${place}`)}${os === null ? "" : `${t("local.queue.acceptance.detail.colon")}${t(`local.queue.acceptance.detail.os.${os}`)}`}`;
}

/** 実際の環境の名前（「macOS の Chrome」など）。OS を見分けられなければ null */
function useActualName(): (actual: Actual) => string | null {
  const { t } = useI18n();
  return ({ os, browser, device }) => {
    if (os === null) return null;
    const environment = t("local.queue.acceptance.action.browserOn", { os: t(`local.queue.acceptance.detail.os.${os}`), browser: browser ?? t("local.queue.acceptance.action.anyBrowser") });
    return device === "tablet" ? t("local.queue.acceptance.action.tablet", { environment }) : environment;
  };
}

const isStopped = (container: ContainerRow | null): container is ContainerRow => container !== null && STOPPED_CONTAINER_STATES.includes(container.state);

type ActionsProps = {
  client: RouteClient<"R17">;
  io: ScreenIo;
  machineId: string;
  containerId: string;
  container: ContainerRow | null;
  search: string;
  test: AcceptanceTest;
  lists: readonly AcceptanceList[];
  // このテストの今の始めた記録で、もう答えたもの。無ければ null
  ending: Ending | null;
  onEnded: (ending: Ending) => void;
};

/** 今の様子に合う操作。待っているものがあるテストと、「承認待ち・問い合わせ」で答えるテストには、何も出さない */
export function AcceptanceActions(props: ActionsProps) {
  const { test, ending } = props;
  const approvalId = ending?.approvalId ?? (test.state === "turn" ? test.approval_id : null);
  if (approvalId === null && test.state === null && (test.waiting !== null || isAskedElsewhere(test))) return null;
  return (
    <div className="nd-acceptance-actions" data-part="acceptance-actions">
      {approvalId !== null ? <Turn key={approvalId} {...props} approvalId={approvalId} /> : test.state === "elsewhere" ? <Elsewhere test={test} /> : <Organizer {...props} />}
    </div>
  );
}

/** ほかのセッションで始めているテスト。その会話への入口だけを出す */
function Elsewhere({ test: { started } }: { test: AcceptanceTest }) {
  const { t } = useI18n();
  const feed = useContext(SessionFeedContext);
  const nameOf = useSessionName(feed);
  const container = feed.containers.find((one) => one.machine_id === started?.machine_id && one.session_id === started.session_id);
  if (container === undefined) return <p role="status">{t("local.queue.acceptance.action.elsewhereUnknown")}</p>;
  const name = nameOf(container);
  return (
    <>
      <p role="status">{t("local.queue.acceptance.action.elsewhere", { name })}</p>
      <div className="nd-answer-bar">
        <Link className="nd-button" to={containerPath(feed, container)}>
          {t("local.queue.acceptance.action.openElsewhere", { name })}
        </Link>
      </div>
    </>
  );
}

type StartValues = Pick<Started, "kind" | "substituted" | "actual"> & { github: string; test_id: string; local_browser_id: string | null; replace_start_id?: string };

/** オーガナイザーへ送る操作。始めていないテストと、送っている・届かなかった・進めているテストに出す */
function Organizer({ client, io, machineId, containerId, container, search, test, lists }: ActionsProps) {
  const { t } = useI18n();
  const feed = useContext(SessionFeedContext);
  const nameOf = useSessionName(feed);
  const { pathname } = usePlace();
  const hasExtension = useExtensionReady();
  const action = useSettingsAction(client, io, { returnTo: `${pathname}${search}`, failed: "local.answer.actionFailed" });
  const link = useCopy(`${window.location.origin}${pathname}${search}`);
  const [isAsking, setAsking] = useState(false);
  const [isPreparing, setPreparing] = useState(false);
  // 送った後、始めた記録の載った一覧が届くまで押せなくする
  const latest = useRef(lists);
  latest.current = lists;
  const [sentOn, setSentOn] = useState<readonly AcceptanceList[] | null>(null);
  const toStart = useRef<StartValues | null>(null);

  const { state, started, delivery, waiting } = test;
  const ids = { machine_id: machineId, session_id: containerId };
  const online = io.online();
  const machine = feed.machines.find((one) => one.machine_id === machineId) ?? null;
  const stopped = isStopped(container);
  const teamId = feed.projects.find((one) => one.project_id === container?.project_id)?.team_id ?? null;
  const block = stopped && online ? controlBlock("resume", { online, machine, teamId }) : null;
  const actual: Actual = { ...browserEnvironment(), browser: browserName() };

  const awaitList = () => setSentOn(latest.current);
  const send = (values: StartValues) => action.run("acceptance_tests.start", values, { ids }, "local.queue.acceptance.action.sent", awaitList);
  // 再開できなければ理由だけを出し、始めた記録を残さない
  const resume = useResume(client, (values) =>
    action.run("session_containers.resume", values, { ids }, "local.start.started", () => {
      if (toStart.current !== null) send(toStart.current);
    }),
  );
  const busy = action.busy || isPreparing || resume.reading || sentOn === lists;

  const begin = async (kind: Started["kind"], substituted: boolean) => {
    setAsking(false);
    setPreparing(true);
    const local_browser_id = hasExtension && kind === "test" ? await registeredBrowser(client) : null;
    setPreparing(false);
    const values: StartValues = { github: test.github, test_id: test.test_id, kind, substituted, actual, local_browser_id, ...(started === null ? {} : { replace_start_id: started.start_id }) };
    if (!stopped) return send(values);
    toStart.current = values;
    resume.press(container);
  };
  /** 合わないか見分けられなければ、送る前に聞く。同じテストで一度代えると答えていれば、聞き直さない */
  const press = () => {
    const fit = environmentFit(test.environment, actual);
    const isOther = fit === "differs" || fit === "unknown";
    if (isOther && started?.substituted !== true) setAsking(true);
    else void begin("test", isOther);
  };

  const target = (
    <p className="nd-note" data-part="acceptance-to">
      {[container === null ? null : t("local.queue.acceptance.action.to", { name: nameOf(container) }), stopped ? t("local.queue.acceptance.action.stopped") : null, block === null ? null : t(block)].filter((one) => one !== null).join(" ・ ")}{" "}
      {block === null ? null : <MachineFix block={controlMachineBlock("resume", { online, machine, teamId })} machine={machine} />}
    </p>
  );
  const openTalk = (
    <SearchLink className="nd-button" search={withoutPanel(search)}>
      {t("local.queue.acceptance.action.openTalk")}
    </SearchLink>
  );
  const sendButton = (key: MessageKey, onClick: () => void, variant: "primary" | "normal" = "primary") => (
    <Button variant={variant} needsConnection={!online} disabled={block !== null} busy={busy} onClick={onClick}>
      {t(key)}
    </Button>
  );
  const when = sendingWhen({ container, machine });
  const parts = (): { note: ReactNode; bar: ReactNode } => {
    if (isAsking)
      return {
        note: <EnvironmentAsk environment={test.environment} actual={actual} result={<CopyResult result={link.result} />} />,
        bar: (
          <>
            {sendButton("local.queue.acceptance.action.substitute", () => void begin("test", true))}
            <Button onClick={link.copy}>{t("local.queue.acceptance.action.copy")}</Button>
          </>
        ),
      };
    if (state === null)
      return {
        note: target,
        bar: (
          <>
            {sendButton(stopped ? "local.queue.acceptance.action.resumeStart" : "local.queue.acceptance.action.start", press)}
            {sendButton("local.queue.acceptance.action.drop", () => void begin("drop", false), "normal")}
          </>
        ),
      };
    if (state === "sending" || (state === "dropping" && delivery?.state !== "delivered"))
      return {
        note: (
          <>
            <p role="status">
              {t(started?.kind === "drop" ? "local.queue.acceptance.action.sendingDrop" : "local.queue.acceptance.action.sending")} {when === null ? null : t(when.key)}
            </p>
            {when?.reason === undefined ? null : <ReasonStep reason={when.reason} machineId={machineId} />}
          </>
        ),
        bar: (
          <Button needsConnection={!online} busy={busy} onClick={() => started !== null && action.run("local_inputs.withdraw", {}, { ids: { machine_id: started.machine_id, input_id: started.input_id } }, "local.queue.acceptance.action.withdrawn", awaitList)}>
            {t("local.queue.acceptance.action.withdraw")}
          </Button>
        ),
      };
    const failed = state === "failed";
    // 届かなかったテストは、待っているものができていれば始められない。届いた後の送り直しは受ける
    const canResend = waiting === null || delivery?.state === "delivered";
    return {
      note: failed ? <p role="alert">{t(delivery?.failure === "unconfirmed" ? "local.queue.acceptance.action.unconfirmed" : "local.queue.acceptance.action.notDelivered")}</p> : <p role="status">{t(state === "dropping" ? "local.queue.acceptance.action.dropping" : "local.queue.acceptance.action.running")}</p>,
      bar: (
        <>
          {canResend ? sendButton("local.queue.acceptance.action.resend", started?.kind === "drop" ? () => void begin("drop", false) : press, failed ? "primary" : "normal") : null}
          {openTalk}
        </>
      ),
    };
  };
  const { note, bar } = parts();
  return (
    <>
      {note}
      <ActionNotes action={action} online={online} />
      <div className="nd-answer-bar">{bar}</div>
      {resume.dialog}
      <AskDialog action={action} />
    </>
  );
}

/** 送った文がまだ届かないわけ。応答の途中のほかに分かるものだけを返す。reason は、次の一手を持つ理由のコード */
function sendingWhen({ container, machine }: { container: ContainerRow | null; machine: ListRow<"machines.list"> | null }): { key: MessageKey; reason?: string } | null {
  if (machine !== null && machine.state !== "online") return { key: "local.queue.acceptance.action.sendingOffline", reason: "machine_offline" };
  if (machine?.runtime_outdated === true) return { key: "local.queue.acceptance.action.sendingOutdated", reason: "runtime_outdated" };
  return isStarting(container) ? { key: "local.queue.acceptance.action.sendingResume" } : null;
}

/** 要る環境に合わないか、見分けられないときの問い */
function EnvironmentAsk({ environment, actual, result }: { environment: Environment; actual: Actual; result: ReactNode }) {
  const { t } = useI18n();
  const placeName = usePlaceName();
  const name = useActualName()(actual);
  return (
    <div className="nd-acceptance-ask" role="status" data-part="acceptance-environment-ask">
      <p>
        {environment.place === "unspecified" ? t("local.queue.acceptance.action.needUnknown") : t("local.queue.acceptance.action.need", { place: placeName(environment) })}
        {name === null ? t("local.queue.acceptance.action.currentUnknown") : t("local.queue.acceptance.action.current", { environment: name })}
        {t("local.queue.acceptance.action.canSubstitute")}
      </p>
      <p className="nd-note">{t("local.queue.acceptance.action.copyNext")}</p>
      {result}
    </div>
  );
}

/** 人の番。検証依頼の手順と答えの欄を出し、答えた後は反映を待つ */
function Turn({ client, io, container, search, test, lists, approvalId, onEnded }: ActionsProps & { approvalId: string }) {
  const { t, now } = useI18n();
  const { pathname } = usePlace();
  const placeName = usePlaceName();
  const actualName = useActualName();
  const open = useApproval({ client, io, approvalId, returnTo: `${pathname}${search}` });
  const { read, approval } = open;
  const verify = approval?.material?.verify;
  const answer = approval?.state === "answered" ? approval.answer : null;
  // 着手の条件の無い依頼は、答えても行が一覧に残って AI が続け、「後で」の後は始めていない状態に戻るので、終わりにしない
  const word = !isDoneAsk(verify) && (answer?.word === "different" || answer?.word === "as_expected") ? answer.word : null;
  useEffect(() => {
    if (word !== null) onEnded({ test, word, approvalId });
  }, [word]);
  if (read.kind === "loading") return <Loading />;
  if (approval === null || verify === undefined) return read.kind === "offline" ? <p className="nd-note">{t("state.offlineNotCached")}</p> : <ErrorNotice code="unavailable" onRetry={read.reload} />;
  const { started, issue } = test;
  const instead = started?.substituted === true ? actualName(started.actual) : null;
  return (
    <>
      {approval.state === "waiting" ? (
        <>
          <p role="status">
            <strong>{t(isDoneAsk(verify) ? "local.queue.acceptance.action.turnMiddle" : "local.queue.acceptance.action.turn")}</strong>
          </p>
          <VerifyMaterial approvalId={approvalId} verify={verify} />
          <TruncatedNote material={approval.material} />
          {started === null || instead === null || isDoneAsk(verify) ? null : (
            <p className="nd-note" data-part="acceptance-instead">
              {t("local.queue.acceptance.action.instead", { place: placeName(started.required), environment: instead })}
            </p>
          )}
        </>
      ) : null}
      <AnswerPart open={open} io={io} acceptance={{ substituted: started?.substituted === true }} />
      {word === null || answer === null ? null : (
        <>
          <p role="status" data-part="acceptance-reflecting">
            {t(isStopped(container) ? "local.queue.acceptance.action.reflectAfterResume" : now() - Date.parse(answer.answered_at) > REFLECT_MS ? "local.queue.acceptance.action.slow" : "local.queue.acceptance.action.reflecting", { issue })}
          </p>
          <Onward test={test} lists={lists} search={search} />
        </>
      )}
    </>
  );
}

const DONE_KEYS = { as_expected: "local.queue.acceptance.action.doneOk", different: "local.queue.acceptance.action.doneBad", drop: "local.queue.acceptance.action.doneDrop" } as const satisfies Record<Ending["word"], MessageKey>;

/** 一覧から外れたテストの結果 */
export function AcceptanceResult({ ending: { test, word }, lists, search }: { ending: Ending; lists: readonly AcceptanceList[]; search: string }) {
  const { t } = useI18n();
  const { issue, github } = test;
  const count = lists.filter((list) => list.github === github).flatMap(({ tests }) => tests).filter((one) => one.issue === issue).length;
  return (
    <div className="nd-acceptance-actions" data-part="acceptance-result" data-word={word}>
      <p role="status">
        {t(DONE_KEYS[word], { issue })} {word === "different" ? null : count === 0 ? t("local.queue.acceptance.action.leftNone", { issue }) : t("local.queue.acceptance.action.left", { issue, count })}
      </p>
      <Onward test={test} lists={lists} search={search} />
    </div>
  );
}

/** 答えた後に進む所。元の Issue と、カードに並ぶ順で次の、まだ始めていないテスト */
function Onward({ test, lists, search }: { test: AcceptanceTest; lists: readonly AcceptanceList[]; search: string }) {
  const { t } = useI18n();
  const next = listedTests(lists).find((one) => one.state === null && !(one.github === test.github && one.test_id === test.test_id));
  return (
    <div className="nd-answer-bar">
      {next === undefined ? null : (
        <SearchLink className="nd-button" data-variant="primary" search={withPanel(search, { panel: "test", repo: next.github, item: next.test_id })}>
          {t("local.queue.acceptance.action.next")}
        </SearchLink>
      )}
      <a className="nd-button" href={test.url} target="_blank" rel="noopener noreferrer">
        {t("local.queue.acceptance.action.openIssue", { issue: test.issue })}
      </a>
    </div>
  );
}
