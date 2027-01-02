import { useContext, useEffect, useId, useRef, useState } from "react";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { routePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { ConfirmDialog } from "../../ui/confirm-dialog.tsx";
import { restOf } from "../local/machine-rest.ts";
import { CapacityNote } from "./capacity-note.tsx";
import { Order, OrderNotes, POLL_MS, useOrder, useSessionLabel } from "./machine-stop.tsx";
import { usePollWhile } from "./poll.ts";
import { ReasonStep } from "./refusal-next-step.tsx";
import type { SettingsAction } from "./settings-action.ts";

// つながっている PC の切り離し（docs/nd-factory/detail/pc-stops.md の「つながっている PC の切り離しのフロント」）。
// フロントは、始める指示と、変更ごとに選んだ答えを送るだけで、止める・数える・残す・消すのは PC の nd ランタイムが行う

type Machine = ListRow<"machines.list">;
type Progress = NonNullable<Machine["detach"]["progress"]>;
type Phase = Progress["phase"];
type Change = NonNullable<Progress["changes"]>[number];
type Choice = Change["choices"][number];

const OPERATION = "machine_detaches.create";
// PC を持っている人が選んで手放すので、盗難・紛失にはしない
const REMOVAL_KIND = "no_longer_used";
const CHOICES: readonly Choice[] = ["push", "export", "discard"];

const STATE_KEYS: Record<Phase, MessageKey> = {
  stopping: "local.detach.connected.state.stopping",
  choosing: "local.detach.connected.state.choosing",
  answered: "local.detach.connected.state.saving",
  saving: "local.detach.connected.state.saving",
  failed: "local.detach.connected.state.failed",
};
/** PC が進めている段。読み直して結果を待つ */
const WORKING: ReadonlySet<Phase> = new Set(["stopping", "answered", "saving"]);
/** 答えを受けた後の段。ここから一覧に無くなった PC は、残し終えて自分で登録を解除した */
const LEAVING: ReadonlySet<Phase> = new Set(["answered", "saving"]);

/** 切り離しの進み。切り離していないか、受けられない版の PC なら null。detach は、この項目ができる前に端末へ置いた写しには無い */
const progressOf = (machine: Machine): Progress | null => (machine.detach?.supported === true ? machine.detach.progress : null);

/**
 * 休ませる・戻すの行を出さない間か。PC が止め始める前に「休ませる」を出すと、切り離しが始まっていないように見える。
 * 変更を残し始めた後の「戻す」は、API が断る
 */
export function hidesRest(machine: Machine): boolean {
  const phase = progressOf(machine)?.phase;
  return phase === "saving" || (phase === "stopping" && restOf(machine) === null);
}

const useIsDetachOn = (): boolean => useContext(FeatureFlagsContext).get("machine_detach") === true;

/** 切り離しの様子の文。切り離していなければ null */
export function useDetachStateKey(): (machine: Machine) => MessageKey | null {
  const isOn = useIsDetachOn();
  return (machine) => {
    const progress = isOn ? progressOf(machine) : null;
    return progress === null ? null : STATE_KEYS[progress.phase];
  };
}

/** 切り離しが進む間は読み直し、終えて一覧から消えた PC の名前を返す。machines は今読めた一覧で、写しか読めていなければ null */
export function useDetachedMachine(machines: readonly Machine[] | null, reload: () => void, io: ScreenIo) {
  const isOn = useIsDetachOn();
  const leaving = useRef(new Map<string, string>());
  const [name, setName] = useState<string | null>(null);
  usePollWhile(reload, isOn && machines?.some((machine) => WORKING.has(progressOf(machine)?.phase ?? "choosing")) === true, POLL_MS, io);
  useEffect(() => {
    if (machines === null) return;
    const listed = new Set<string>(machines.map(({ machine_id }) => machine_id));
    const gone = [...leaving.current].find(([machineId]) => !listed.has(machineId));
    leaving.current = new Map(machines.flatMap((machine) => (LEAVING.has(progressOf(machine)?.phase ?? "choosing") ? [[machine.machine_id, machine.name] as const] : [])));
    if (gone !== undefined) setName(gone[1]);
  }, [machines]);
  return {
    name,
    close: () => setName(null),
    /** フロントで登録を解除した PC は、切り離しを終えたと数えない */
    forget: (machineId: string) => void leaving.current.delete(machineId),
  };
}

/** 切り離した結果。PC は一覧から消えるので、閉じるまでページの上に出す */
export function DetachedNotice({ name, onClose }: { name: string; onClose: () => void }) {
  const { t } = useI18n();
  return (
    <section data-part="machine-detach-done">
      <p role="status">
        <strong>{t("local.detach.connected.done.title", { name })}</strong>
      </p>
      <p>{t("local.detach.connected.done.body")}</p>
      <Button onClick={onClose}>{t("local.detach.connected.done.close")}</Button>
    </section>
  );
}

function ChangeField({ change, session, picked, onPick }: { change: Change; session: string; picked: Choice | undefined; onPick: (choice: Choice) => void }) {
  const { t } = useI18n();
  const name = useId();
  const { kind, path, repository, choices, changes, commits, stashes } = change;
  const label = t(`local.detach.connected.kind.${kind}`);
  // 一覧に無いセッションは ID だけになるので、リポジトリを添える
  const from = session === change.session_id && repository !== null ? t("local.rest.session", { name: session, repository }) : session;
  return (
    <fieldset className="nd-choices" data-change={change.change_id}>
      <legend>
        <strong>{path === "" ? label : t("local.detach.connected.legend", { kind: label, path })}</strong>
      </legend>
      <p className="nd-note">{t("local.detach.connected.from", { session: from })}</p>
      {kind === "volume" ? null : <p>{t(`local.detach.connected.counts.${kind === "repo" ? "repo" : "files"}`, { changes, commits, stashes })}</p>}
      {change.unknown ? <p>{t("local.detach.connected.unknown")}</p> : null}
      {CHOICES.filter((choice) => choices.includes(choice)).map((choice) => (
        <label key={choice}>
          <input type="radio" name={name} value={choice} checked={picked === choice} onChange={() => onPick(choice)} />
          {t(`local.detach.connected.choice.${choice}`)}
        </label>
      ))}
    </fieldset>
  );
}

type Answer = Pick<Change, "change_id" | "changes" | "commits" | "stashes" | "digest"> & { readonly choice: Choice };
type ChangesProps = { machine: Machine; changes: readonly Change[]; busy: boolean; online: boolean; isConnected: boolean; onAnswer: (answers: readonly Answer[]) => void };

/** 変更の一覧と、消す直前の確認。すべて選び、PC がつながっているまで進めない。PC がつながらない間も、選んだ答えは残す。新しい一覧が届いたら、key を変えて選び直させる */
function DetachChanges({ machine, changes, busy, online, isConnected, onAnswer }: ChangesProps) {
  const { t } = useI18n();
  const labelOf = useSessionLabel(machine);
  const [picks, setPicks] = useState<ReadonlyMap<string, Choice>>(new Map());
  const [confirming, setConfirming] = useState(false);
  // 確かめた数は、選んだときに見えていた一覧のもの
  const answers = changes.flatMap(({ change_id, changes: files, commits, stashes, digest }): Answer[] => {
    const choice = picks.get(change_id);
    return choice === undefined ? [] : [{ change_id, choice, changes: files, commits, stashes, digest }];
  });
  const left = changes.length - answers.length;
  const countOf = (choice: Choice) => answers.filter((answer) => answer.choice === choice).length;
  return (
    <>
      <p>{t(changes.length === 0 ? "local.detach.connected.listNone" : "local.detach.connected.listLead")}</p>
      {changes.map((change) => (
        <ChangeField key={change.change_id} change={change} session={labelOf(change.session_id)} picked={picks.get(change.change_id)} onPick={(choice) => setPicks((before) => new Map(before).set(change.change_id, choice))} />
      ))}
      {changes.length === 0 ? null : <p className="nd-note">{t("local.detach.connected.recommend")}</p>}
      {left === 0 ? null : <p role="status">{t("local.detach.connected.left", { count: left })}</p>}
      <Button needsConnection={!online} disabled={left > 0 || !isConnected} busy={busy} onClick={() => setConfirming(true)}>
        {t("local.detach.connected.next")}
      </Button>
      <ConfirmDialog
        reason="lost"
        open={confirming}
        title={t("local.detach.connected.confirm.title")}
        body={t("local.detach.connected.confirm.body", { name: machine.name })}
        confirmLabel={t("local.detach.connected.confirm.submit")}
        onConfirm={() => {
          setConfirming(false);
          onAnswer(answers);
        }}
        onClose={() => setConfirming(false)}
      >
        <ul>
          {changes.length === 0 ? null : <li>{t("local.detach.connected.confirm.picked", { push: countOf("push"), export: countOf("export"), discard: countOf("discard") })}</li>}
          <li>{t("local.detach.connected.confirm.removed")}</li>
          <li>{t("local.detach.connected.confirm.kept")}</li>
        </ul>
      </ConfirmDialog>
    </>
  );
}

type Send = (connected: object) => void;
type StepProps = { machine: Machine; progress: Progress; action: SettingsAction; online: boolean; send: Send; onStart: () => void };

/** 進んでいる切り離しの、段ごとの説明と次の操作 */
function DetachStep({ machine, progress, action, online, send, onStart }: StepProps) {
  const { t } = useI18n();
  const { phase, changes, detach_id } = progress;
  const isConnected = machine.state === "online";
  const isChoosing = phase === "choosing";
  const isUnread = isChoosing && changes === null;
  const isFailed = phase === "failed";
  return (
    <>
      {phase === "stopping" ? <p className="nd-note">{t("local.detach.connected.stoppingHelp")}</p> : null}
      {LEAVING.has(phase) ? <p className="nd-note">{t("local.detach.connected.savingHelp")}</p> : null}
      {isChoosing && changes !== null ? (
        <DetachChanges key={`${detach_id} ${progress.at}`} machine={machine} changes={changes} busy={action.busy} online={online} isConnected={isConnected} onAnswer={(answers) => send({ step: "answer", detach_id, answers })} />
      ) : null}
      {isUnread ? <p>{t("local.detach.connected.listUnread")}</p> : null}
      {isConnected && (isFailed || isUnread) ? <Order action={action} online={online} labelKey="local.detach.connected.again" onPress={onStart} /> : null}
      {isChoosing || isFailed ? <p className="nd-note">{t("local.detach.connected.cancelHelp")}</p> : null}
    </>
  );
}

/** 切り離しの今の段と、進められなかった理由 */
function DetachState({ progress: { phase, problem, capacity } }: { progress: Progress }) {
  const { t } = useI18n();
  return (
    <>
      <p role="status">
        <strong>{t(STATE_KEYS[phase])}</strong>
      </p>
      {problem == null ? null : <p role="alert">{t(`local.detach.connected.problem.${problem}`)}</p>}
      {capacity === undefined ? null : <CapacityNote capacity={capacity} />}
    </>
  );
}

/** 所有PC の動作環境の、つながっている PC の「この PC を切り離す」・変更の一覧・進み。機能を知らせていない版の PC には、始めるボタンの代わりに、理由と更新へ進む一手を出す */
export function ConnectedDetach({ machine, client, io, reload }: { machine: Machine; client: RouteClient<"R19">; io: ScreenIo; reload: () => void }) {
  const { t } = useI18n();
  const action = useOrder({ client, io, returnTo: routePath("R19"), reload });
  const isOn = useIsDetachOn();
  const progress = progressOf(machine);
  const isConnected = machine.state === "online";
  // 切り離していないオフラインの PC は、無くした・壊れた PC として切り離す（machine-detach.tsx）
  // detach の無い写しは、機能を知らせているかが分からない
  if (!isOn || machine.detach === undefined || (!isConnected && progress === null)) return null;
  if (!machine.detach.supported) {
    return (
      <div data-part="machine-detach-connected" data-phase="unsupported">
        <p className="nd-note">{t("local.detach.connected.unsupported")}</p>
        <ReasonStep reason="runtime_outdated" machineId={machine.machine_id} />
      </div>
    );
  }
  const online = io.online();
  const send: Send = (connected) => action.run(OPERATION, { removal_kind: REMOVAL_KIND, connected }, { ids: { machine_id: machine.machine_id } }, "local.rest.sent");
  const start = () => send({ step: "start" });
  return (
    <div data-part="machine-detach-connected" data-phase={progress?.phase ?? "none"}>
      {progress === null ? null : <DetachState progress={progress} />}
      <OrderNotes action={action} online={online} />
      {isConnected ? null : (
        <>
          <p className="nd-note">{t("local.detach.connected.waitsConnection")}</p>
          <ReasonStep reason="machine_offline" machineId={machine.machine_id} />
        </>
      )}
      {progress === null ? (
        <>
          <p className="nd-note">{t("local.detach.connected.lead")}</p>
          <Order action={action} online={online} labelKey="local.detach.button" onPress={start} />
        </>
      ) : (
        <DetachStep {...{ machine, progress, action, online, send }} onStart={start} />
      )}
    </div>
  );
}
