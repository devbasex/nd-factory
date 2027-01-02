import { type ReactNode, useCallback, useContext, useEffect, useId, useState } from "react";
import { Link } from "react-router";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatDateTime } from "../../i18n/format.ts";
import { machineSettingsPath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import type { CarryList } from "./editor-files-link.ts";
import { editorBlockOf } from "./editor-state.ts";
import { NewSessionDialog, NewSessionWriterContext, useMachineAuths } from "./new-session-dialog.tsx";
import { useRememberedFlag } from "./remembered-flag.ts";
import type { SessionFeed } from "./session-feed.ts";
import { type HandoffStart, useHandoffs } from "./session-handoffs.tsx";
import { LeftDelete, OmittedList } from "./session-left.tsx";
import { chosenOf, leftBehind, MOVE_BLOCK_KEYS, MOVE_FIXES, MOVE_STAGES, type MoveChoice, moveChoices, type MovePhase, movePhase, needsHandoff } from "./session-move.ts";
import { StartProblem } from "./start-problem.tsx";
import { containerPath } from "./session-nav.tsx";

// 停止中のセッションを別の PC で再開する操作（docs/nd-factory/session-move.md の「フロント」）。「再開」の横の PC の選択と、押した後の段階・取りやめ・失敗と、再開した後に引き継がなかったもの。
// 会話（R17）の停止・再開・削除の口（session-control.tsx）が使う

type ContainerRow = ListRow<"session_containers.list">;
type MoveClient = RouteClient<"R2"> | RouteClient<"R17">;

/** 会話の見出しと入力欄の場所で共有する、PC の選択と移している様子 */
export type SessionMove = {
  /** 選択肢。選ばせないとき（所有PC が 1 台・停止中でない・移している）は空 */
  readonly choices: readonly MoveChoice[];
  readonly chosen: MoveChoice | null;
  readonly choose: (machineId: string) => void;
  readonly phase: MovePhase | null;
  readonly carry: ContainerRow["carry"];
  readonly nameOf: (machineId: string) => string;
  /** 引き継がなかったものの一覧を、今の PC から受け取る。PC につながらない間は null */
  readonly readOmitted: (() => Promise<CarryList | null>) | null;
  /** 元の PC の分を削除する操作。元の PC に残っていなければ空 */
  readonly left: ReactNode;
  /** 再開した後の知らせを閉じる */
  readonly closeArrival: () => void;
  /** 移した先のセッションの URL。行が無ければ null */
  readonly targetPath: string | null;
  /** 再開できないときに勧める、このセッションの引継ぎ文書。勧めないか、届いた文書が無ければ null */
  readonly handoff: { readonly document: string; readonly receivedAt: string; readonly sourceName: string; readonly start: () => void } | null;
  /** 引継ぎ文書を選んだ「新しいセッション」のダイアログ */
  readonly handoffDialog: ReactNode;
};

/** PC の名前。登録を解除していれば ID のまま */
const nameIn = (machines: SessionFeed["machines"], machineId: string): string => machines.find((m) => m.machine_id === machineId)?.name ?? machineId;

/** 会話の動く PC へつないで、ファイルを受け取れるか */
const canReach = (machines: SessionFeed["machines"], container: ContainerRow): boolean => editorBlockOf(container, machines.find((m) => m.machine_id === container.machine_id) ?? null) === null;

/** 選べる PC。listed は、ほかの PC の NDF の認証を読む前の選択肢。facts が null（選ばせない）なら、どちらも空で、認証も読まない */
function useMoveChoices(facts: Omit<Parameters<typeof moveChoices>[0], "authOf"> | null, online: boolean): { readonly listed: readonly MoveChoice[]; readonly choices: readonly MoveChoice[] } {
  const writer = useContext(NewSessionWriterContext);
  const listed = facts === null ? [] : moveChoices({ ...facts, authOf: () => "unknown" });
  const others = listed.flatMap((c) => (c.isSource ? [] : [c.machine.machine_id]));
  const authOf = useMachineAuths(writer?.client ?? null, others.sort(), online);
  return { listed, choices: facts === null ? [] : moveChoices({ ...facts, authOf }) };
}

/** 引き継がなかったものの一覧を、今の PC から受け取る関数。つなぐ部品は、受け取るときに読み込む */
function useReadOmitted(client: MoveClient, container: ContainerRow | null): () => Promise<CarryList | null> {
  const { machine_id, session_id } = container ?? {};
  return useCallback(async () => {
    if (machine_id === undefined || session_id === undefined) return null;
    const { readOmitted } = await import("./session-move-omitted.ts");
    // feed を渡す口は会話のページ（R17）だけ
    return await readOmitted(client as RouteClient<"R17">, { machine_id, session_id });
  }, [client, machine_id, session_id]);
}

/** 再開できない会話（stranded）に勧める引継ぎ文書と、それを選んだ「新しいセッション」のダイアログ。勧めるときだけ、文書の一覧を読む */
function useHandoffOffer(stranded: ContainerRow | null, feed: SessionFeed | null, teamId: string | null, online: boolean): Pick<SessionMove, "handoff" | "handoffDialog"> {
  const writer = useContext(NewSessionWriterContext);
  const document = useHandoffs(writer?.client ?? null, stranded?.project_id, stranded?.repository ?? "", online).find((row) => row.session_id === stranded?.session_id);
  // 開いている間に元の PC がつながっても、選んだまま閉じない
  const [starting, setStarting] = useState<HandoffStart | null>(null);
  if (feed === null) return { handoff: null, handoffDialog: null };
  const handoffDialog = starting === null ? null : <NewSessionDialog open onClose={() => setStarting(null)} feed={feed} teamId={teamId} owned={[]} from={starting} />;
  if (stranded === null || document === undefined) return { handoff: null, handoffDialog };
  const { project_id, repository, machine_id } = stranded;
  const { session_id, name, purpose, received_at } = document;
  return {
    handoff: {
      document: purpose ?? name,
      receivedAt: received_at,
      sourceName: nameIn(feed.machines, machine_id),
      start: () => setStarting({ project_id, repository, continue_from: { session_id, name } }),
    },
    handoffDialog,
  };
}

/** feed を渡した口だけが PC を選べる。フィーチャートグル session_move が Off の間は null で、何も出さず何も読まない */
export function useSessionMove(client: MoveClient, io: ScreenIo, feed: SessionFeed | null, container: ContainerRow | null, teamId: string | null, returnTo: string): SessionMove | null {
  const isOn = useContext(FeatureFlagsContext).get("session_move") === true;
  const online = io.online();
  const [picked, setPicked] = useState<string | null>(null);
  const facts = feed === null || container === null || !isOn ? null : { container, machines: feed.machines, containers: feed.containers, teamId };
  const { listed, choices } = useMoveChoices(facts, online);
  const offer = useHandoffOffer(container !== null && needsHandoff(container, listed) ? container : null, feed, teamId, online);
  // 閉じたことは、移すたびに分けて端末に覚える
  const [closed, setClosed] = useRememberedFlag(`nd-move-closed:${container?.session_id}:${container?.carried?.created_at}`);
  const readOmitted = useReadOmitted(client, container);
  if (feed === null || facts === null) return null;
  const found = movePhase(facts.container, feed.containers);
  const phase = found?.kind === "arrived" && closed ? null : found;
  return {
    choices,
    chosen: chosenOf(choices, picked),
    choose: setPicked,
    phase,
    carry: facts.container.carry,
    nameOf: (machineId) => nameIn(feed.machines, machineId),
    readOmitted: online && canReach(feed.machines, facts.container) ? readOmitted : null,
    left: leftBehind(feed, facts.container).map((left) => <LeftDelete key={left.machine_id} {...{ client: client as RouteClient<"R17">, io, feed, returnTo }} container={left} />),
    closeArrival: () => setClosed(true),
    targetPath: phase?.kind === "moved" && phase.target !== null ? containerPath(feed, phase.target) : null,
    ...offer,
  };
}

/** 「再開」の横の PC の選択と、選んだ PC で引き継ぐもの・理由を直すページへのリンク */
export function MovePicker({ move, disabled }: { move: SessionMove; disabled: boolean }) {
  const i18n = useI18n();
  const { t } = i18n;
  const id = useId();
  const { choices, chosen, carry } = move;
  if (chosen === null) return null;
  // 登録を解除した PC もコピーの宛先に残るので、今ある所有PC だけを出す
  const names = choices.flatMap(({ machine, isSource }) => (!isSource && carry?.recipients.includes(machine.machine_id) ? [machine.name] : []));
  return (
    <div className="nd-move-pick" data-part="move-pick">
      <label htmlFor={id}>{t("local.move.pick")}</label>
      <select id={id} value={chosen.machine.machine_id} disabled={disabled} onChange={(event) => move.choose(event.target.value)}>
        {choices.map(({ machine, isSource, block }) => (
          <option key={machine.machine_id} value={machine.machine_id} disabled={block !== null}>
            {[isSource ? t("local.move.source", { name: machine.name }) : machine.name, block === null ? t("local.move.ready") : t(MOVE_BLOCK_KEYS[block])].join(" ・ ")}
          </option>
        ))}
      </select>
      {carry === undefined ? null : chosen.isSource ? (
        names.length === 0 ? null : (
          <p className="nd-note" data-part="move-ready">
            {t("local.move.copied", { names: names.join(" ・ "), until: formatDateTime(carry.expires_at, i18n) })}
          </p>
        )
      ) : (
        <p className="nd-note" data-part="move-carries">
          {t("local.move.carries")} {carry.omitted === 0 ? null : t("local.move.omitted", { count: carry.omitted })}
        </p>
      )}
      {choices.map(({ machine, isSource, block }) => {
        const fix = block === null || isSource ? null : (MOVE_FIXES[block] ?? null);
        return fix === null ? null : (
          <Link key={machine.machine_id} className="nd-link-block" data-move-fix={block} to={machineSettingsPath(machine.machine_id, fix.item)}>
            {t(fix.labelKey, { name: machine.name })}
          </Link>
        );
      })}
    </div>
  );
}

/** 元の PC が切れていて再開用のコピーも無いときの、引継ぎ文書から新しく始める案内。続くものと続かないものを、押す前に並べる */
export function HandoffOffer({ handoff, disabled }: { handoff: NonNullable<SessionMove["handoff"]>; disabled: boolean }) {
  const i18n = useI18n();
  const { t } = i18n;
  const { document, receivedAt, sourceName, start } = handoff;
  return (
    <section className="nd-move-handoff" data-part="move-handoff" aria-label={t("local.move.handoff.start")}>
      <p>{t("local.move.handoff.lead", { name: sourceName })}</p>
      <dl>
        <dt>{t("local.move.handoff.keeps")}</dt>
        <dd>{t("local.move.handoff.kept", { document, at: formatDateTime(receivedAt, i18n) })}</dd>
        <dt>{t("local.move.handoff.loses")}</dt>
        <dd>{t("local.move.handoff.lost")}</dd>
      </dl>
      <p className="nd-note">{t("local.move.handoff.note", { name: sourceName })}</p>
      <div className="nd-move-actions">
        <Button data-control="move-handoff" disabled={disabled} onClick={start}>
          {t("local.move.handoff.start")}
        </Button>
      </div>
    </section>
  );
}

type ArrivalProps = Pick<SessionMove, "readOmitted" | "left" | "closeArrival"> & { name: string; carried: NonNullable<ContainerRow["carried"]> };

/** 別の PC で再開した後の 1 行。引き継がなかったものは、開いたときに PC から受け取る。閉じるまで残す */
function MoveArrival({ name, carried, readOmitted, left, closeArrival }: ArrivalProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [omitted, setOmitted] = useState<CarryList["omitted"] | null>(null);
  const [reading, setReading] = useState(false);
  // 後の分を受け取り終えて数が変わったら、読み直す
  useEffect(() => {
    if (!open || readOmitted === null) return;
    let stale = false;
    setReading(true);
    void readOmitted()
      .catch(() => null)
      .then((read) => {
        if (stale) return;
        setReading(false);
        if (read !== null) setOmitted(read.omitted);
      });
    return () => {
      stale = true;
      setReading(false);
    };
  }, [open, readOmitted, carried.omitted, carried.receiving]);
  const title = t("local.move.arrived.title", { name });
  return (
    <div className="nd-move-arrived" data-part="move-arrived">
      {carried.omitted === 0 ? (
        <p>{title}</p>
      ) : (
        <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
          <summary>
            {title} ・ {t("local.move.arrived.left", { count: carried.omitted })}
          </summary>
          {omitted !== null ? (
            <OmittedList omitted={omitted} label={t("local.move.arrived.left", { count: carried.omitted })} />
          ) : (
            <p className="nd-note" role="status" data-part="move-omitted-state">
              {t(reading ? "local.move.arrived.reading" : "local.move.arrived.unreachable", { name })}
            </p>
          )}
        </details>
      )}
      <Button data-control="move-arrived-close" onClick={closeArrival}>
        {t("local.move.arrived.close")}
      </Button>
      {carried.receiving ? (
        <p className="nd-note" role="status" data-part="move-receiving">
          {t("local.move.arrived.receiving")}
        </p>
      ) : null}
      {left}
    </div>
  );
}

type NoticeProps = {
  move: SessionMove;
  disabled: boolean;
  onCancel: () => void;
  onResume: (machineId: string | null) => void;
  /** 元の PC で再開できない理由があるか */
  sourceBlocked: boolean;
};

/** 移している段階と取りやめ・失敗か待ちの理由と次の操作・移した先への案内・移ってきた後の知らせ */
export function MoveNotice({ move, disabled, onCancel, onResume, sourceBlocked }: NoticeProps) {
  const { t } = useI18n();
  const { phase } = move;
  if (phase === null) return null;
  const name = move.nameOf(phase.machineId);
  if (phase.kind === "arrived") return <MoveArrival key={`${phase.machineId} ${phase.carried.created_at}`} name={name} carried={phase.carried} readOmitted={move.readOmitted} left={move.left} closeArrival={move.closeArrival} />;
  if (phase.kind === "moved") {
    return (
      <p role="status" data-part="move-done">
        {t("local.move.moved", { name })} {move.targetPath === null ? null : <Link to={move.targetPath}>{t("local.move.open")}</Link>}
      </p>
    );
  }
  if (phase.kind === "failed") {
    const target = move.choices.find((c) => c.machine.machine_id === phase.machineId);
    const block = target?.block ?? null;
    const isWaiting = phase.problem.waiting !== undefined;
    return (
      <div role={isWaiting ? "status" : "alert"} data-part={isWaiting ? "move-waiting" : "move-failed"} data-code={phase.problem.code}>
        <p>
          <strong>{t(isWaiting ? "local.move.waiting" : "local.move.failed", { name })}</strong>
        </p>
        <StartProblem problem={phase.problem} again="local.move.retry" />
        <p className="nd-note">{t("local.move.kept")}</p>
        {block === null ? null : (
          <p className="nd-note" data-part="move-retry-block">
            {name}: {t(MOVE_BLOCK_KEYS[block])}
          </p>
        )}
        <div className="nd-move-actions">
          <Button data-control="move-retry" disabled={disabled || target === undefined || block !== null} onClick={() => onResume(phase.machineId)}>
            {t("local.move.retry")}
          </Button>
          <Button data-control="move-source" disabled={disabled || sourceBlocked} onClick={() => onResume(null)}>
            {t("local.move.resumeSource")}
          </Button>
        </div>
      </div>
    );
  }
  const at = MOVE_STAGES.indexOf(phase.stage);
  return (
    <section data-part="move-stages" data-stage={phase.stage} aria-label={t("local.move.moving", { name })}>
      <p role="status">{t("local.move.moving", { name })}</p>
      <ol className="nd-prep-steps">
        {MOVE_STAGES.map((stage, i) => (
          <li key={stage} aria-current={i === at ? "step" : undefined}>
            <StatusBadge tone={i < at ? "done" : i === at ? "running" : "pending"} labelKey={i < at ? "local.start.prep.done" : i === at ? "local.start.prep.current" : "local.start.prep.waiting"} /> {t(`local.move.stage.${stage}`)}
          </li>
        ))}
      </ol>
      {phase.cancellable ? (
        <Button data-control="move-cancel" disabled={disabled} onClick={onCancel}>
          {t("local.move.cancel")}
        </Button>
      ) : null}
    </section>
  );
}
