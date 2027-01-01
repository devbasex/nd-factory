import type { ReactNode } from "react";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey, Translator } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { CapacityNote } from "../shared/capacity-note.tsx";
import { OpenStep } from "../shared/refusal-next-step.tsx";
import type { SettingsAction } from "../shared/settings-action.ts";
import { ContextLimitNotice } from "./context-limit.tsx";
import { DockLine } from "./dock-line.tsx";
import { isMidTurn } from "./local-session-sending.ts";
import type { TalkState } from "./local-session-state.ts";
import type { Talk } from "./local-session-talk.ts";
import { MessageComposer } from "./message-composer.tsx";
import { delayReasonOf, stoppedNoteOf } from "./message-delay.ts";
import { sentTexts } from "./message-history.ts";
import { responseStopOf } from "./response-stop.ts";
import { SessionActivity, SessionActivitySpoken } from "./session-activity-view.tsx";
import { ControlButtons, ProgressNotices } from "./session-control.tsx";
import { sessionPath } from "./session-nav.tsx";
import { SessionStatusBar } from "./session-status-view.tsx";
import { withPanel } from "./side-panel.tsx";

// 会話の下端に固定する、入力欄とその上の 1 行

/** 操作が確定したことの文言。エラーと、確定していないことの文言は含めない */
const SETTLED_NOTES: ReadonlySet<MessageKey> = new Set<MessageKey>([
  "local.answer.sent",
  "local.answer.withdrawn",
  "local.message.sent",
  "local.message.stopping",
  "local.message.withdrawn",
  "local.message.returned",
  "local.message.removed",
  "result.confirmed",
]);

/** 確定したことの文言。フロントの変わりで分かるので、読み上げだけで伝える */
const settledKey = ({ note }: SettingsAction): MessageKey | null => (note !== null && SETTLED_NOTES.has(note.key) ? note.key : null);

/** 入力欄の上の 1 行に、何よりも先に出すもの（操作のエラーと、確かめ直すボタン）。無ければ null */
function alertOf(action: SettingsAction, online: boolean, t: Translator): ReactNode {
  const { note, left } = action;
  if (left === null && (note === null || settledKey(action) !== null)) return null;
  const next = note?.refused?.next ?? null;
  const capacity = note?.capacity;
  return (
    <DockLine
      part="note"
      isOpen={capacity !== undefined}
      more={
        <>
          {capacity === undefined ? null : <CapacityNote capacity={capacity} />}
          {next?.kind === "wait" ? <OpenStep next={next} /> : null}
        </>
      }
      role={note?.alert === true ? "alert" : "status"}
      actions={
        <>
          {/* 断られた文と答えは欄に戻っているので、もう一度押すのは欄のボタンにする */}
          {next === null || next.kind === "wait" ? null : <OpenStep next={next} />}
          {left === null ? null : (
            <Button variant="primary" needsConnection={!online} disabled={action.busy} onClick={action.recheck}>
              {t("write.resume.recheck")}
            </Button>
          )}
        </>
      }
    >
      {note === null ? null : t(note.key)}
    </DockLine>
  );
}

type DockProps = { talk: Talk; state: TalkState };
type Lines = { statusLine: ReactNode; alert: ReactNode; activityLine: ReactNode };

function TalkComposer({ talk, state, statusLine, alert, activityLine }: DockProps & Lines) {
  const { writing, control, isSession, panels } = talk;
  const { machine, transcript } = talk.read;
  const { inputs, sending } = writing;
  const { session, stops, answerables } = state;
  const now = talk.io.clock.epochMs();
  const move = control?.move?.phase?.kind;
  return (
    <MessageComposer
      working={isMidTurn(session)}
      stopped={talk.stopped}
      stoppedNote={state.isCurrent ? stoppedNoteOf(talk.container, inputs) : null}
      resumable={isSession}
      movedAway={move === "moving" || move === "moved"}
      runningPath={state.running === null ? null : sessionPath(state.running)}
      now={now}
      delayReason={delayReasonOf({ machine, session, held: talk.held })}
      wait={talk.wait}
      preset={writing.preset}
      inputs={inputs}
      landed={writing.landed}
      history={() => sentTexts(transcript.units, inputs, writing.hasOlder)}
      online={talk.online}
      busy={sending.busy}
      takesImages={machine?.input_images === true}
      machineId={machine?.machine_id}
      send={sending.send}
      sending={sending.sending === null || sending.isListed ? null : { created: sending.sending.inputId !== null, cancel: sending.cancel }}
      withdraw={writing.withdrawMessage}
      cancelHanded={stops.cancelHanded}
      approvalPath={answerables.find(({ approval }) => approval)?.path ?? null}
      stop={stops.stop}
      stopState={writing.stopRequested ? "stopping" : responseStopOf(inputs, now)}
      covered={panels.panel !== null || !talk.shownTab}
      statusLine={statusLine}
      resume={control === null ? null : <ControlButtons control={control} only={["resume"]} />}
      alert={alert}
      activity={activityLine}
      kept={writing.kept}
      attached={writing.attached}
      commands={session.commands ?? null}
      skillsRemaining={session.skills_remaining}
    />
  );
}

/** 会話の下端。送れない会話では、入力欄の代わりに 1 行と状態だけを出す */
export function TalkDock({ talk, state }: DockProps) {
  const { t } = useI18n();
  const { io, queue, dockedControl, panels } = talk;
  const { action } = talk.writing;
  const { session, activitySource } = state;
  const settled = settledKey(action);
  const alert = alertOf(action, talk.online, t);
  const statusLine = <SessionStatusBar status={session.status ?? null} now={panels.now} ndf={session.ndf_version ?? null} />;
  const activityLine = state.full ? (
    <ContextLimitNotice session={session} queue={queue.beforeResume ? null : queue.queue} relayed={talk.isSession} />
  ) : (
    <SessionActivity source={activitySource} clock={io.clock} queueSearch={withPanel(talk.place.location.search, { panel: "queue" })} onOpenQueue={panels.forgetClosed} />
  );
  const readsOnly = session.role === "conductor";
  return (
    <>
      <p className="nd-visually-hidden" role="status">
        {settled === null ? null : t(settled)}
      </p>
      <SessionActivitySpoken source={activitySource} clock={io.clock} />
      {dockedControl === null ? null : (
        <div className="nd-dock-restart" data-part="dock-restart">
          <ProgressNotices control={dockedControl} />
        </div>
      )}
      {readsOnly || talk.refused ? (
        <>
          {alert ?? activityLine}
          {readsOnly ? <p className="nd-note">{t("local.session.readOnly")}</p> : null}
          {statusLine}
        </>
      ) : (
        <TalkComposer talk={talk} state={state} statusLine={statusLine} alert={alert} activityLine={activityLine} />
      )}
    </>
  );
}
