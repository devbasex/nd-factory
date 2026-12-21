import { shortSessionId } from "@nd-factory/contracts/rows/local";
import { type ReactNode, useContext } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatShortDateTime } from "../../i18n/format.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import type { RouteId } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { WorkingNote } from "../../ui/working-note.tsx";
import { lostOnForce, minutesLeft, restOf, STOP_STEPS, type StopStep, stopStepOf } from "../local/machine-rest.ts";
import { SessionFeedContext } from "../local/session-feed.ts";
import { usePollWhile } from "./poll.ts";
import { useSettingsAction } from "./settings-action.ts";
import { ActionNotes, AskDialog } from "./settings-parts.tsx";

// PC を休ませる・戻す（#1769。docs/nd-factory/pc-stop.md の「フロントと操作の形」、モックは docs/nd-factory/mock/pc-stop/）。
// R19 の動作環境の下に、状態の行と状態に合うボタンを置く。どれも戻せる操作なので、確認のダイアログを出さない。
// 「戻す」のボタンは、左の一覧と会話の帯にも置く

type Machine = ListRow<"machines.list">;

const POLL_MS = 3_000;

const STEP_KEYS: Record<StopStep, MessageKey> = {
  refuse: "local.rest.steps.refuse",
  tell: "local.rest.steps.tell",
  settle: "local.rest.steps.settle",
  handoff: "local.rest.steps.handoff",
  push: "local.rest.steps.push",
  stop: "local.rest.steps.stop",
};

type Props<R extends RouteId> = {
  machine: Machine;
  client: RouteClient<R>;
  io: ScreenIo;
  returnTo: string;
  reload: () => void;
};

/** セッションの ID を、フロントの呼び名（S12 acme/web）にする。自分のコンテナの一覧に無ければ、ID の代わりの語にする */
function useSessionLabel(): (sessionId: string) => string {
  const { t } = useI18n();
  const { containers } = useContext(SessionFeedContext);
  return (sessionId) => {
    const row = containers.find((container) => container.session_id === sessionId);
    const words = [row?.short_id == null ? null : shortSessionId(row.short_id), row?.repository ?? null].filter((word) => word !== null);
    return words.length === 0 ? t("local.rest.aSession") : words.join(" ");
  };
}

/** R19 の、休ませる・戻すの状態の行とボタン */
export function MachineStop<R extends RouteId>({ machine, client, io, returnTo, reload }: Props<R>) {
  const { t, locale, timeZone, now } = useI18n();
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.me.failed", reload });
  const online = io.online();
  const label = useSessionLabel();
  const { phase, mark, progress } = restOf(machine);
  usePollWhile(reload, phase === "asking" || phase === "stopping" || phase === "starting", POLL_MS, io);
  // 登録を待つ・止めたマシンは休ませられない。stop の無い写し（この項目ができる前に端末へ置いたもの）は、読み直すまで出さない
  if (machine.state === "pending" || machine.state === "suspended" || machine.stop === undefined) return null;
  const ids = { ids: { machine_id: machine.machine_id } };
  const rest = (force: boolean, done: MessageKey) => action.run("machine_stops.create", force ? { force: true } : {}, ids, done);
  const restButton = (key: MessageKey) => (
    <Button needsConnection={!online} disabled={action.busy} onClick={() => rest(false, "local.rest.asked")} data-op="rest">
      {t(key)}
    </Button>
  );

  let body: ReactNode;
  if (phase === "running") {
    body = (
      <>
        <p role="status" className="nd-machine-stop-state">
          {t("local.rest.state.running")}
        </p>
        {machine.stop?.supported === true ? (
          <>
            {restButton("local.rest.action")}
            <p className="nd-note">{t("local.rest.lead")}</p>
          </>
        ) : (
          // 更新のボタンと手順は、すぐ上の nd ランタイムの更新が出す
          <p className="nd-note">{t("local.rest.unsupported")}</p>
        )}
      </>
    );
  } else if (phase === "asking") {
    body = (
      <>
        <WorkingNote label={t("local.rest.state.asking")} />
        {machine.state === "offline" ? <p className="nd-note">{t("local.rest.offline")}</p> : null}
      </>
    );
  } else if (phase === "stopping") {
    const current = stopStepOf(progress);
    const lost = lostOnForce(progress);
    const lostRows = [
      ...lost.unsettled.map((id) => t("local.rest.lost.unsettled", { session: label(id) })),
      ...lost.git.map(({ sessionId, command }) => t("local.rest.lost.git", { session: label(sessionId), command })),
      ...(lost.commits === 0 ? [] : [t("local.rest.lost.commits", { commits: String(lost.commits) })]),
    ];
    body = (
      <>
        <WorkingNote label={t("local.rest.state.stopping")} steps={{ step: current, total: STOP_STEPS.length }} since={mark?.stopped_at ?? null} />
        <ol className="nd-machine-stop-steps">
          {STOP_STEPS.map((step, index) => {
            const at = index < current ? "done" : index === current ? "now" : "todo";
            return (
              <li key={step} data-step={at} aria-current={at === "now" ? "step" : undefined}>
                {t(STEP_KEYS[step])}
                {at === "done" ? <span className="nd-note">{` ${t("local.rest.done")}`}</span> : null}
              </li>
            );
          })}
        </ol>
        {lost.git.map(({ sessionId, command }) => (
          <p key={sessionId} className="nd-note" data-part="rest-waiting">
            {t("local.rest.waiting", { session: label(sessionId), command })}
          </p>
        ))}
        {progress?.failed === true ? <p role="alert">{t("local.rest.failed")}</p> : <p className="nd-note">{t("local.rest.left", { minutes: String(minutesLeft(progress)) })}</p>}
        <div data-part="rest-now">
          <p>{t("local.rest.nowLead")}</p>
          {lostRows.length === 0 ? (
            <p className="nd-note">{t("local.rest.lost.none")}</p>
          ) : (
            <ul>
              {lostRows.map((row) => (
                <li key={row}>{row}</li>
              ))}
            </ul>
          )}
          <Button needsConnection={!online} disabled={action.busy} onClick={() => rest(true, "local.rest.forced")} data-op="rest-now">
            {t("local.rest.now")}
          </Button>
        </div>
        {progress?.failed === true ? restButton("local.rest.again") : null}
      </>
    );
  } else if (phase === "rested" && mark !== null) {
    const sessions = mark.sessions.map(label);
    body = (
      <>
        <p role="status" className="nd-machine-stop-state">
          {t("local.rest.state.rested", { at: formatShortDateTime(mark.stopped_at, now(), { locale, timeZone }) })}
        </p>
        <p className="nd-note">{sessions.length === 0 ? t("local.rest.resumeNone") : t("local.rest.resumeOnly", { sessions: sessions.join("・") })}</p>
        {mark.left.length === 0 ? null : (
          <>
            <p role="alert">{t("local.rest.notStopped", { names: mark.left.join("・") })}</p>
            {restButton("local.rest.again")}
          </>
        )}
        <StartButton machine={machine} client={client} io={io} returnTo={returnTo} reload={reload} />
        <p className="nd-note">{t("local.rest.fromPc")}</p>
      </>
    );
  } else {
    body = (
      <>
        <WorkingNote label={t("local.rest.state.starting")} />
        {machine.state === "offline" ? <p className="nd-note">{t("local.rest.offline")}</p> : null}
      </>
    );
  }
  return (
    <div data-part="machine-stop" data-phase={phase}>
      {body}
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
    </div>
  );
}

/** 「戻す」。押したときに見えていた印の世代を送り、その後に PC で操作していれば PC が戻さない。休ませ終えていなければ何も描かない */
export function StartButton<R extends RouteId>({ machine, client, io, returnTo, reload }: Props<R>) {
  const { t } = useI18n();
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.me.failed", reload });
  const online = io.online();
  const { phase, mark } = restOf(machine);
  if (phase !== "rested" || mark === null || mark.kind !== "rest") return null;
  return (
    <span data-part="rest-start">
      <Button
        variant="primary"
        needsConnection={!online}
        disabled={action.busy || machine.stop?.supported !== true}
        onClick={() => action.run("machine_starts.create", {}, { ids: { machine_id: machine.machine_id }, check: { generation: mark.generation } }, "local.rest.started")}
        data-op="start"
      >
        {t("local.rest.start")}
      </Button>
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
    </span>
  );
}
