import { type ReactNode, useContext } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatDateTime } from "../../i18n/format.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { type RouteId, routePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { gitWaits, lossesOf, type MachineRest, REST_STEPS, restMinutes, restOf, restStepOf } from "../local/machine-rest.ts";
import { SessionFeedContext } from "../local/session-feed.ts";
import { useSessionName } from "../local/session-nav.tsx";
import { usePollWhile } from "./poll.ts";
import { CommandBlock } from "./run-on-machine.tsx";
import { ReasonStep } from "./refusal-next-step.tsx";
import { type SettingsAction, useSettingsAction } from "./settings-action.ts";
import { ActionNotes, AskDialog } from "./settings-parts.tsx";
import { RemainingNote } from "./truncated-note.tsx";

// PC を休ませる・終了する・戻す（docs/nd-factory/pc-stop.md）。R19 の動作環境の状態の行とボタンと、枠の一覧と会話のトーストに添える「戻す」。
// フロントは指示を送るだけで、止める・戻すのは PC の nd ランタイムが行う。どれも戻せる（終了した PC は PC で戻す）ので、確認のダイアログを出さない

type Machine = ListRow<"machines.list">;
type RestOfKind<K extends MachineRest["kind"]> = Extract<MachineRest, { kind: K }>;

/** 指示を送った後、PC が進めた結果を読み直す間隔 */
export const POLL_MS = 3_000;
const START_COMMAND = "node nd-runtime.mjs start";

type Props<R extends RouteId> = { machine: Machine; client: RouteClient<R>; io: ScreenIo; returnTo: string; reload: () => void };

/** 指示を送るボタン */
export function Order({ action, online, primary = false, labelKey, onPress }: { action: SettingsAction; online: boolean; primary?: boolean; labelKey: MessageKey; onPress: () => void }) {
  const { t } = useI18n();
  return (
    <Button variant={primary ? "primary" : "normal"} needsConnection={!online} busy={action.busy} onClick={onPress}>
      {t(labelKey)}
    </Button>
  );
}

/** 送った結果の文。断られたときと確かめられないときだけ出す（受けた後は、状態の行が変わる） */
export function OrderNotes({ action, online }: { action: SettingsAction; online: boolean }) {
  return (
    <>
      {action.note?.alert === true || action.left !== null ? <ActionNotes action={action} online={online} /> : null}
      <AskDialog action={action} />
    </>
  );
}

/** 指示を送る口 */
export const useOrder = <R extends RouteId>({ client, io, returnTo, reload }: Omit<Props<R>, "machine">): SettingsAction => useSettingsAction(client, io, { returnTo, failed: "screens.me.failed", reload });

type StopKind = "rest" | "quit";
/** 止めている印から、続ける操作。切り離しも、休ませるのと同じ印で止める */
const stopKindOf = ({ kind }: RestOfKind<"stopping">["mark"]): StopKind => (kind === "quit" ? "quit" : "rest");
const AGAIN_KEYS: Record<StopKind, MessageKey> = { rest: "local.rest.again", quit: "local.rest.quitAgain" };

const sendStop = (action: SettingsAction, { machine_id }: Machine, kind: StopKind, force: boolean): void => action.run("machine_stops.create", kind === "quit" ? { kind, force } : { force }, { ids: { machine_id } }, "local.rest.sent");
// 押したときに見えていた印の世代を基にする。PC で休ませ直していれば、API か PC が断る
const sendBack = (action: SettingsAction, { machine_id }: Machine, { mark }: RestOfKind<"rested">): void => action.run("machine_starts.create", { generation: mark.generation }, { ids: { machine_id } }, "local.rest.sent");

/** 休ませた PC の「戻す」。休ませ終えた PC でなければ描かない（終了した PC は、フロントから戻せない） */
export function RestBack<R extends RouteId>({ machine, ...props }: Props<R>) {
  const action = useOrder(props);
  const rest = restOf(machine);
  const online = props.io.online();
  return (
    <>
      <OrderNotes action={action} online={online} />
      {rest?.kind === "rested" ? <Order action={action} online={online} labelKey="local.rest.back" onPress={() => sendBack(action, machine, rest)} /> : null}
    </>
  );
}

/** セッションの名前とリポジトリ。一覧に無いセッションは ID で出す */
export function useSessionLabel(machine: Machine): (sessionId: string) => string {
  const { t } = useI18n();
  const feed = useContext(SessionFeedContext);
  const nameOf = useSessionName(feed);
  return (sessionId) => {
    const container = feed.containers.find((c) => c.machine_id === machine.machine_id && c.session_id === sessionId);
    if (container === undefined) return sessionId;
    const name = nameOf(container);
    return name === container.repository ? name : t("local.rest.session", { name, repository: container.repository });
  };
}

type Label = (sessionId: string) => string;

/** 段階・待っているもの・残りの見込み */
function StopProgress({ progress, labelOf }: { progress: NonNullable<RestOfKind<"stopping">["progress"]>; labelOf: Label }) {
  const { t } = useI18n();
  const now = REST_STEPS.indexOf(restStepOf(progress));
  return (
    <>
      <ol className="nd-rest-steps">
        {REST_STEPS.map((step, i) => (
          <li key={step} data-step={step} data-done={i < now} aria-current={i === now ? "step" : undefined}>
            {i < now ? <span aria-hidden="true">✓ </span> : null}
            {t(`local.rest.steps.${step}`)}
          </li>
        ))}
      </ol>
      {gitWaits(progress).map(({ session_id, git }) => (
        <p key={session_id} data-part="rest-waiting">
          {t("local.rest.waiting", { session: labelOf(session_id), git })}
        </p>
      ))}
      <p className="nd-note" data-part="rest-remaining">
        {t("local.rest.remaining", { minutes: restMinutes(progress) })}
      </p>
    </>
  );
}

/** 今すぐ止めると失われうるもの。無いものは並べない */
function StopLosses({ progress, labelOf }: { progress: RestOfKind<"stopping">["progress"]; labelOf: Label }) {
  const { t } = useI18n();
  if (progress === null) return <p>{t("local.rest.losses.unknown")}</p>;
  const { unsettled, handoffs, commits, uncounted } = lossesOf(progress);
  const names = (sessions: readonly { session_id: string }[]) => sessions.map(({ session_id }) => labelOf(session_id)).join(" ・ ");
  const lines = [
    unsettled.length === 0 ? null : t("local.rest.losses.unsettled", { names: unsettled.map(({ session_id, git }) => (git === null ? labelOf(session_id) : t("local.rest.losses.git", { session: labelOf(session_id), git }))).join(" ・ ") }),
    handoffs.length === 0 ? null : t("local.rest.losses.handoffs", { names: names(handoffs) }),
    commits === 0 ? null : t("local.rest.losses.commits", { count: commits }),
    uncounted.length === 0 ? null : t("local.rest.losses.uncounted", { names: names(uncounted) }),
  ].filter((line) => line !== null);
  if (lines.length === 0) return <p>{t("local.rest.losses.none")}</p>;
  return (
    <>
      <p>{t("local.rest.losses.lead")}</p>
      <ul>
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </>
  );
}

type PartProps<K extends MachineRest["kind"]> = { machine: Machine; rest: RestOfKind<K>; action: SettingsAction; online: boolean };

function Stopping({ machine, rest, action, online }: PartProps<"stopping">) {
  const { t } = useI18n();
  const labelOf = useSessionLabel(machine);
  const { progress, hasFailed, isHurried } = rest;
  const kind = stopKindOf(rest.mark);
  if (hasFailed) {
    return (
      <>
        <p role="alert">{t("local.rest.failed")}</p>
        <Order action={action} online={online} primary labelKey={AGAIN_KEYS[kind]} onPress={() => sendStop(action, machine, kind, false)} />
      </>
    );
  }
  return (
    <>
      {progress === null ? <p className="nd-note">{t("local.rest.noProgress")}</p> : <StopProgress progress={progress} labelOf={labelOf} />}
      {isHurried ? <p role="status">{t("local.rest.hurried")}</p> : null}
      {/* PC で打った終了は、打った人が続ける */}
      {isHurried || (kind === "quit" && rest.mark.from !== "front") ? null : (
        <div data-part="rest-now">
          <p>
            <strong>{t("local.rest.losses.title")}</strong>
          </p>
          <StopLosses progress={progress} labelOf={labelOf} />
          <Order action={action} online={online} labelKey="local.rest.now" onPress={() => sendStop(action, machine, kind, true)} />
        </div>
      )}
    </>
  );
}

function Rested({ machine, rest, action, online }: PartProps<"rested">) {
  const { t } = useI18n();
  const labelOf = useSessionLabel(machine);
  const { sessions, left } = rest.mark;
  const isUnfinished = rest.hasFailed || left.length > 0;
  return (
    <>
      <p>{sessions.length === 0 ? t("local.rest.backNone") : t("local.rest.backSessions", { names: sessions.map(labelOf).join(" ・ ") })}</p>
      {left.length === 0 ? null : <p role="alert">{t("local.rest.left", { names: left.join(" ・ ") })}</p>}
      {rest.hasFailed && left.length === 0 ? <p role="alert">{t("local.rest.failed")}</p> : null}
      <div className="nd-control-buttons">
        <Order action={action} online={online} primary labelKey="local.rest.back" onPress={() => sendBack(action, machine, rest)} />
        {isUnfinished ? <Order action={action} online={online} labelKey="local.rest.again" onPress={() => sendStop(action, machine, "rest", false)} /> : null}
      </div>
      <p className="nd-note">{t("local.rest.backCommand")}</p>
    </>
  );
}

function Quit({ machine, rest, action, online }: PartProps<"quit">) {
  const { t } = useI18n();
  const { left } = rest.mark;
  // 止まったと確かめられなければ、常駐サービスはまだ動いている
  if (rest.hasFailed || left.length > 0) {
    return (
      <>
        <p role="alert">{left.length === 0 ? t("local.rest.failed") : t("local.rest.left", { names: left.join(" ・ ") })}</p>
        <Order action={action} online={online} primary labelKey="local.rest.quitAgain" onPress={() => sendStop(action, machine, "quit", false)} />
      </>
    );
  }
  return (
    <>
      <p>{t("local.rest.quitHelp")}</p>
      <CommandBlock command={START_COMMAND} />
      <p className="nd-note">{t("local.rest.quitNote")}</p>
    </>
  );
}

/** 休ませていない PC の「このPC を休ませる」と「nd-factory を終了する」。終了した後はここから戻せないので、戻し方を押す前に読めるようにする */
function StopButtons({ machine, action, online }: Omit<PartProps<"asked">, "rest">) {
  const { t } = useI18n();
  // stop は、この項目ができる前に端末へ置いた写しには無い
  const update = <ReasonStep reason="runtime_outdated" machineId={machine.machine_id} />;
  if (machine.stop?.supported !== true) {
    return (
      <>
        <p className="nd-note">{t("local.rest.unsupported")}</p>
        {update}
      </>
    );
  }
  return (
    <>
      <Order action={action} online={online} labelKey="local.rest.rest" onPress={() => sendStop(action, machine, "rest", false)} />
      <p className="nd-note">{t("local.rest.restHelp")}</p>
      {machine.stop.quit_supported === true ? (
        <div data-part="machine-quit">
          <Order action={action} online={online} labelKey="local.rest.quit" onPress={() => sendStop(action, machine, "quit", false)} />
          <p className="nd-note">{t("local.rest.quitBefore", { command: START_COMMAND })}</p>
        </div>
      ) : (
        <>
          <p className="nd-note">{t("local.rest.quitUnsupported")}</p>
          {update}
        </>
      )}
    </>
  );
}

/** 状態の行の文。休ませていない PC は、動いていると確かめられたときだけ出す（オフラインと Docker の停止は、知らせが出す） */
function useStateText(machine: Machine, rest: MachineRest | null): string | null {
  const { t, locale, timeZone } = useI18n();
  if (rest === null) return machine.state === "online" && machine.containers === "ready" ? t("local.rest.state.running") : null;
  if (rest.kind === "quit" && (rest.hasFailed || rest.mark.left.length > 0)) return t("local.rest.state.quitUnfinished");
  if (rest.kind === "stopping") return t(rest.mark.kind === "rest" ? "local.rest.state.stopping" : "local.rest.state.quitting");
  return t(`local.rest.state.${rest.kind}`, rest.kind === "rested" || rest.kind === "quit" ? { at: formatDateTime(rest.mark.stopped_at, { locale, timeZone }) } : {});
}

/** 休ませた・終了した PC の、様子の 1 行。動作環境の項目の値に出す */
export const MachineStateText = ({ machine }: { machine: Machine }): string | null => useStateText(machine, restOf(machine));

/** 所有PC の動作環境の、状態の行と、休ませる・終了する・今すぐ止める・戻す・もう一度休ませるのボタン */
export function MachineStop({ machine, client, io, reload }: Omit<Props<"R19">, "returnTo">) {
  const { t } = useI18n();
  const action = useOrder({ client, io, returnTo: routePath("R19"), reload });
  const rest = restOf(machine);
  const text = useStateText(machine, rest);
  const online = io.online();
  const isWaiting = rest?.kind === "asked" || rest?.kind === "askedQuit" || rest?.kind === "returning";
  usePollWhile(reload, isWaiting || rest?.kind === "stopping", POLL_MS, io);
  if (machine.state === "pending" || machine.state === "suspended") return null;
  let body: ReactNode = null;
  if (rest === null) body = <StopButtons machine={machine} action={action} online={online} />;
  else if (rest.kind === "stopping") body = <Stopping machine={machine} rest={rest} action={action} online={online} />;
  else if (rest.kind === "rested") body = <Rested machine={machine} rest={rest} action={action} online={online} />;
  else if (rest.kind === "quit") body = <Quit machine={machine} rest={rest} action={action} online={online} />;
  return (
    <div data-part="machine-stop" data-rest={rest?.kind ?? "none"}>
      {text === null ? null : (
        <p role="status">
          <strong>{text}</strong>
        </p>
      )}
      <RemainingNote remaining={machine.stop?.reported?.sessions_remaining} all={t("local.rest.sessionsRemaining")} />
      {isWaiting && machine.state === "offline" ? (
        <>
          <p className="nd-note">{t("local.rest.waitsConnection")}</p>
          <ReasonStep reason="machine_offline" machineId={machine.machine_id} />
        </>
      ) : null}
      <OrderNotes action={action} online={online} />
      {body}
    </div>
  );
}
