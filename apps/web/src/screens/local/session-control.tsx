import { type ReactNode, useContext, useId, useState } from "react";
import { useNavigate } from "react-router";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatShortDateTime } from "../../i18n/format.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { ConfirmDialog } from "../../ui/confirm-dialog.tsx";
import { MenuGroup, type MenuIcon, MenuItem, MenuToggle } from "../../ui/menu.tsx";
import { WorkingNote } from "../../ui/working-note.tsx";
import { type SettingsAction, useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { RemainingNote } from "../shared/truncated-note.tsx";
import { DockerProblemNote } from "./docker-help.tsx";
import { refusalOf } from "./message-delay.ts";
import { preparingPath } from "./new-session-dialog.tsx";
import { isResting, PREP_STEP_LIMITS } from "./machine-rest.ts";
import { MachineFix } from "./machine-fix.tsx";
import { BLOCK_KEYS, type MachineBlock, machineBlock, startBlock } from "./new-session.ts";
import { type SessionFeed, SessionFeedContext } from "./session-feed.ts";
import { LeftKept } from "./session-left.tsx";
import { hasQueueRunning, isFrozen } from "./session-list.ts";
import { leftBehind, MOVE_BLOCK_KEYS } from "./session-move.ts";
import { HandoffOffer, MoveNotice, MovePicker, type SessionMove, useSessionMove } from "./session-move-view.tsx";
import { useGive, useResume } from "./session-secrets.tsx";
import { UnsavedCounts } from "./unsaved-counts.tsx";
import type { SessionQueue } from "./queue-view.ts";
import { StartProblem } from "./start-problem.tsx";
import { SubProblemsNote } from "./sub-problems-note.tsx";
import { SessionFrontNotices } from "./session-front-notices.tsx";
import { SessionRefusalsNote } from "./session-refusals-note.tsx";
import { UnregisteredHandoffsNote } from "./unregistered-handoffs-note.tsx";

// セッションの停止・再開・再起動・削除（docs/nd-factory/detail/local-conversation.md の「停止・再開・削除」と session-containers.md の「再起動」）と、一時停止とそこからの再開（docs/nd-factory/session-pause.md）と、動いているセッションへシークレットを渡す口
// （docs/nd-factory/detail/secrets.md の「動いているセッションへ後から渡す」）。
// 枠の一覧の行と、会話（R17）の見出しが使う。フロントは指示を送るだけで、止める・消すのはマシンの nd ランタイムが行う

type ContainerRow = ListRow<"session_containers.list">;
type MachineRow = ListRow<"machines.list">;
type Unsaved = NonNullable<ContainerRow["unsaved"]>;

// unpause は一時停止中からの再開。項目の名前は停止中からの再開（resume）と同じだが、起動し直さず、凍った所から続ける
export type ControlKind = "give" | "restart" | "pause" | "unpause" | "stop" | "resume" | "delete";

// 状態ごとに出す操作。停止と削除の途中は、終わるまで何も出さない（再起動の途中は、停止と削除で再開を取りやめられる）
const KINDS: Record<ContainerRow["state"], readonly ControlKind[]> = {
  preparing: ["stop", "delete"],
  running: ["give", "restart", "pause", "stop", "delete"],
  resuming: ["stop", "delete"],
  stopping: [],
  stopped: ["resume", "delete"],
  failed: ["resume", "delete"],
  deleting: [],
  // 移した先の PC の行で操作する
  moved: [],
  pausing: ["stop", "delete"],
  paused: ["unpause", "stop", "delete"],
  unpausing: ["stop", "delete"],
};

// 止める前の支度の段階（session-restarts.md の「支度の進みと切り替え」）と、それぞれの上限（ミリ秒）。上限を過ぎたら、待ち続けるか強制に切り替えるかを選ばせる。
// 区切りは 120 秒とスーパーバイザーの後始末の 30 秒、引継ぎは会話ごとの 120 秒と後始末の 30 秒（会話は並べて待つ）、push はリポジトリごとに 60 秒。
// 止める段階と削除の段階は、ほかの文言で出す
type PrepStep = "settle" | "handoff" | "push" | "stop" | "delete";
const PREP_LIMITS: Record<PrepStep, number | null> = { ...PREP_STEP_LIMITS, stop: null, delete: null };
const isPrepStep = (step: ContainerRow["step"]): step is PrepStep => step !== null && step in PREP_LIMITS;

/** 支度の間なら、その段階と、上限を過ぎたか。強制で止めている途中は支度をしないので null @internal */
export function prepOf(container: Pick<ContainerRow, "state" | "step" | "force" | "updated_at">, nowMs: number): SessionControl["prep"] {
  if ((container.state !== "stopping" && container.state !== "deleting") || container.force === true || !isPrepStep(container.step)) return null;
  const limit = PREP_LIMITS[container.step];
  return { step: container.step, overdue: limit !== null && nowMs - Date.parse(container.updated_at) > limit };
}

/** 再起動の途中（停止の後に、サーバーが再開を指示する）か */
const isRestarting = (container: Pick<ContainerRow, "state" | "restarting">): boolean => container.state === "stopping" && container.restarting === true;

// 再起動の途中に出す操作。停止か削除を押すと、再開しない
const RESTARTING_KINDS: readonly ControlKind[] = ["stop", "delete"];

// 止める指示が失敗したセッション（理由 stop_failed）に出す操作。コンテナが動いたままのことがあるので、もう一度止められるようにする（#1602）
const STOP_FAILED_KINDS: readonly ControlKind[] = ["stop", "delete"];

/** 今の状態で出す操作 */
function kindsOfContainer(container: Pick<ContainerRow, "state" | "problem" | "restarting" | "consultation" | "pausable" | "pause_outdated">): readonly ControlKind[] {
  const kinds = isRestarting(container) ? RESTARTING_KINDS : container.state === "failed" && container.problem?.code === "stop_failed" ? STOP_FAILED_KINDS : KINDS[container.state];
  // ミッションのセッションには、アカウントのシークレットがすべて渡る。選んで渡す口は出さない
  // 一時停止は、API が今受けると返したセッションにだけ出す（フィーチャートグル session_pause が Off なら返らない）。nd ランタイムが古くて扱えないだけなら、押せない理由と次の一手を添えて出す
  return kinds.filter((kind) => (kind !== "give" || container.consultation === null) && (kind !== "pause" || container.pausable === true || container.pause_outdated === true));
}

// コンテナは動いているが Claude Code だけが終わったセッションに出す操作
const ENDED_KINDS: readonly ControlKind[] = ["resume", "stop", "delete"];

// 失敗の理由を出す状態。途中の状態では、次の知らせを待つ
const PROBLEM_STATES: readonly ContainerRow["state"][] = ["failed", "stopped", "running", "paused"];

// 途中であることの文言
const PROGRESS: Partial<Record<ContainerRow["state"], MessageKey>> = {
  preparing: "local.control.progress.preparing",
  resuming: "local.control.progress.preparing",
  stopping: "local.control.progress.stopping",
  deleting: "local.control.progress.deleting",
  pausing: "local.control.progress.pausing",
  unpausing: "local.control.progress.unpausing",
};

/** 途中のセッションの進みの文言。途中でなければ undefined */
function progressOf(container: ContainerRow): MessageKey | undefined {
  if (isRestarting(container)) return "local.control.progress.restarting";
  if (container.state === "stopping" && container.problem?.code === "restart_cancelled") return "local.control.progress.restartCancelled";
  return PROGRESS[container.state];
}

type ControlPlace = { online: boolean; machine: MachineRow | null; teamId: string | null };

/** 押せない理由のうち、PC の状態によるもの。チームでの使用を見るのは再開だけにし、席を外れた後も自分のマシンを片付けられるようにする */
export function controlMachineBlock(kind: ControlKind, { online, machine, teamId }: ControlPlace): MachineBlock | null {
  // 渡したシークレットは行に残り、PC がつながったときに届くので、PC の状態では止めない
  if (!online || kind === "give") return null;
  if (machine === null) return "offline";
  // NDF の認証の不足では止めない。再開で足りなければ、準備の段階が失敗として出す
  // 休ませた PC でも、止める・削除する指示は届く
  return kind === "resume" || kind === "restart" || kind === "unpause" ? startBlock(machine, kind === "resume" ? teamId : null, "unknown") : machineBlock(machine, null, "unknown");
}

/** 押せない理由の文言。null は押せる */
export function controlBlock(kind: ControlKind, place: ControlPlace): MessageKey | null {
  if (!place.online) return "common.needsConnection";
  const block = controlMachineBlock(kind, place);
  return block === null ? null : BLOCK_KEYS[block];
}

export type SessionControl = {
  container: ContainerRow;
  kinds: readonly ControlKind[];
  action: SettingsAction;
  // 指示を送った後に行が変わったか。変わったら「指示しました」を出し続けない
  moved: boolean;
  online: boolean;
  // 再開で渡るシークレットを読んでいる間と、渡るものの確かめ
  resuming: boolean;
  resumeDialog: ReactNode;
  // シークレットを渡すときに、渡せるものを読んでいる間と、選ぶダイアログ
  giving: boolean;
  giveDialog: ReactNode;
  block: (kind: ControlKind) => MessageKey | null;
  // PC の状態で押せないときの理由と、その PC。別の PC を選んでいる間の理由は、PC の選択（MovePicker）が出す
  machineBlock: (kind: ControlKind) => { block: MachineBlock; machine: MachineRow | null } | null;
  // force は強制（強制再起動・強制停止・強制削除。session-restarts.md の「止める前の支度と強制」）
  press: (kind: ControlKind, force?: boolean) => void;
  // 開いている削除の確かめのダイアログ。unsaved は、開いたときに見せた数（送るのもこの数にする）。force は強制削除
  asking: { kind: "delete"; unsaved: Unsaved | null; force: boolean } | null;
  // 止める前の支度の段階と、その段階が上限を過ぎたか（session-restarts.md の「支度の進みと切り替え」）。支度の間でなければ null
  prep: { step: PrepStep; overdue: boolean } | null;
  // 途中のまま、PC の nd ランタイムから連絡が無い（つながるまで進まない）
  unreachable: boolean;
  // 支度の途中から強制に切り替える（再起動は再開の印を残したまま、削除は確かめた数のまま）
  forceNow: () => void;
  // 止める支度を取りやめ、動かし続ける（止める途中だけ）
  cancel: () => void;
  // 別の PC で再開する操作（session-move-view.tsx）。選ばせない口と、フィーチャートグル session_move が Off の間は null
  move: SessionMove | null;
  // PC を指して再開する。null は元の PC
  resumeOn: (machineId: string | null) => void;
  // 移すのを取りやめる
  cancelMove: () => void;
  confirm: () => void;
  close: () => void;
};

type ControlSource<R extends "R2" | "R17"> = {
  client: RouteClient<R>;
  io: ScreenIo;
  container: ContainerRow | null;
  machine: MachineRow | null;
  // プロジェクトのチーム。分からなければ null
  teamId: string | null;
  returnTo: string;
  reload: () => void;
  // コンテナは動いているが、Claude Code だけが終わったか（会話のページだけが分かる）
  claudeEnded?: boolean;
  // 渡すと、再開する PC を選ばせる（会話のページだけ）
  feed?: SessionFeed;
};

/** 停止・再開・削除の口。フロントから始めたセッションでなければ null */
export function useSessionControl<R extends "R2" | "R17">({ client, io, container, machine, teamId, returnTo, reload, claudeEnded = false, feed }: ControlSource<R>): SessionControl | null {
  const navigate = useNavigate();
  const action = useSettingsAction(client, io, { returnTo, failed: "local.answer.actionFailed", reload });
  const [asking, setAsking] = useState<SessionControl["asking"]>(null);
  const online = io.online();
  // 指示を送ったときの行の時刻と操作。シークレットを渡したことは、行が変わっても出し続ける（渡すと行の版が上がるため）
  const [sent, setSent] = useState<{ at: string; kind: ControlKind } | null>(null);
  const move = useSessionMove(client, io, feed ?? null, container, teamId, returnTo);
  const ids = { machine_id: container?.machine_id ?? "", session_id: container?.session_id ?? "" };
  // 準備の段階と失敗の直し方は準備のページが出し、動き始めたら会話へ戻す
  const resume = useResume(client, (values) => action.run("session_containers.resume", values, { ids }, "local.start.started", () => void navigate(preparingPath(ids.machine_id, ids.session_id))));
  // 再起動と停止は、強制でも再開すれば続けられるので、確かめずにすぐ送る。一時停止とそこからの再開も同じ
  const send = (kind: SentKind, force = false) => {
    setSent({ at: container?.updated_at ?? "", kind });
    action.run(`session_containers.${kind}`, force ? { force: true } : {}, { ids }, kind === "stop" && container !== null && isRestarting(container) ? "local.control.restartCancelSent" : SENT[kind][force ? 1 : 0]);
  };
  const give = useGive(
    client,
    (secret_ids) => {
      setSent({ at: container?.updated_at ?? "", kind: "give" });
      action.run("session_secrets.give", { secret_ids }, { ids }, "local.give.sent");
    },
    () => send("restart"),
  );
  if (container === null) return null;
  const restarting = isRestarting(container);
  const resumeOn = (machineId: string | null) => {
    if (machineId === null) return resume.press(container);
    // 渡すシークレットとクラウドは、省いて今の組を写させる。会話のページに残り、段階を出す
    setSent({ at: container.updated_at, kind: "resume" });
    action.run("session_containers.resume", { to_machine_id: machineId }, { ids }, "local.move.sent");
  };
  const target = move?.chosen?.isSource === false ? move.chosen : null;
  const isOnTarget = (kind: ControlKind) => kind === "resume" && target !== null;
  const machineBlockOf = (kind: ControlKind) => controlMachineBlock(kind, { online, machine, teamId }) ?? (online && kind === "pause" && container.pause_outdated === true ? "outdated" : null);

  return {
    container,
    // 移している間は、取りやめるまでほかの操作を受けない
    kinds: move?.phase?.kind === "moving" ? [] : claudeEnded ? ENDED_KINDS : kindsOfContainer(container),
    action,
    moved: sent === null || (sent.kind !== "give" && container.updated_at !== sent.at),
    online,
    resuming: resume.reading,
    resumeDialog: resume.dialog,
    giving: give.reading,
    giveDialog: give.dialog,
    block: (kind) => {
      if (!online) return "common.needsConnection";
      const block = isOnTarget(kind) ? (target?.block ?? null) : machineBlockOf(kind);
      return block === null ? null : MOVE_BLOCK_KEYS[block];
    },
    machineBlock: (kind) => {
      const block = isOnTarget(kind) ? null : machineBlockOf(kind);
      return block === null ? null : { block, machine };
    },
    move,
    resumeOn,
    cancelMove: () => {
      setSent({ at: container.updated_at, kind: "stop" });
      action.run("session_containers.stop", {}, { ids }, "local.move.cancelled");
    },
    press: (kind, force = false) => {
      if (kind === "resume") resumeOn(target?.machine.machine_id ?? null);
      else if (kind === "give") give.press(container);
      else if (kind === "delete") setAsking({ kind, unsaved: container.unsaved, force });
      else send(kind, force);
    },
    asking,
    prep: prepOf(container, io.clock.epochMs()),
    unreachable: progressOf(container) !== undefined && machine !== null && !isResting(machine) && machineBlock(machine, null, "unknown") === "offline",
    forceNow: () => {
      setSent({ at: container.updated_at, kind: container.state === "deleting" ? "delete" : restarting ? "restart" : "stop" });
      if (container.state === "deleting") action.run("session_containers.delete", { force: true }, { ids }, "local.control.forceDeleteSent");
      else action.run(restarting ? "session_containers.restart" : "session_containers.stop", { force: true }, { ids }, SENT[restarting ? "restart" : "stop"][1]);
    },
    cancel: () => {
      setSent({ at: container.updated_at, kind: "resume" });
      action.run("session_containers.resume", {}, { ids }, "local.control.cancelSent");
    },
    confirm: () => {
      if (asking === null) return;
      setAsking(null);
      setSent({ at: container.updated_at, kind: asking.kind });
      action.run("session_containers.delete", { ...(asking.unsaved === null ? {} : { confirmed: asking.unsaved }), ...(asking.force ? { force: true as const } : {}) }, { ids }, "local.control.deleteSent");
    },
    close: () => setAsking(null),
  };
}

type SentKind = "restart" | "stop" | "pause" | "unpause";
// 送ったときの文。[ふだん, 強制]。一時停止とそこからの再開に、強制は無い
const SENT: Record<SentKind, readonly [MessageKey, MessageKey]> = {
  restart: ["local.control.restartSent", "local.control.forceRestartSent"],
  stop: ["local.control.stopSent", "local.control.forceStopSent"],
  pause: ["local.control.pauseSent", "local.control.pauseSent"],
  unpause: ["local.control.unpauseSent", "local.control.unpauseSent"],
};
const LABELS: Record<ControlKind, MessageKey> = { give: "local.give.open", restart: "local.control.restart", pause: "local.control.pause", unpause: "local.control.resume", stop: "local.control.stop", resume: "local.control.resume", delete: "local.control.delete" };
// 削除の確かめの文言。[ふだん, 強制] の [数を知らない, 未保存の数を見せる]
const CONFIRMS = [
  ["delete", "deleteUnsaved"],
  ["forceDelete", "forceDeleteUnsaved"],
] as const;
// 強制モードで名前が替わる項目
const FORCE_LABELS: Partial<Record<ControlKind, MessageKey>> = { restart: "local.control.forceRestart", stop: "local.control.forceStop", delete: "local.control.forceDelete" };
// 項目に添える説明
const NOTES: Partial<Record<ControlKind, MessageKey>> = { pause: "local.control.pauseNote" };
const ICONS: Record<ControlKind, MenuIcon> = { give: "key", restart: "restart", pause: "pause", unpause: "resume", stop: "stop", resume: "resume", delete: "trash" };

// 今の状態で出す操作のうち、その場所に置くもの
const kindsOf = (control: SessionControl, only: readonly ControlKind[]) => control.kinds.filter((kind) => only.includes(kind));
const isBusy = (control: SessionControl): boolean => control.action.busy || control.resuming || control.giving;

// 理由と次の一手を出す操作。止める・削除するは、始め直すための一手を要らない
const FIXED_KINDS: readonly ControlKind[] = ["resume", "restart", "pause", "unpause"];

/** 出している操作のうち、最初の押せない理由。同じ PC の理由なので、次の一手は 1 つだけ出す */
const fixOf = (control: SessionControl, kinds: readonly ControlKind[]) => kinds.filter((kind) => FIXED_KINDS.includes(kind)).flatMap((kind) => control.machineBlock(kind) ?? [])[0] ?? null;

type ControlItemsProps = {
  control: SessionControl;
  only: readonly ControlKind[];
  // 押した後に呼ぶ（メニューを閉じる）
  after?: () => void;
  // 強制モード（ForceMode）のチェックが入っているか
  force?: boolean;
};

/** 「⋯」の中の、操作の項目。押せない理由は項目ごとに、すぐ下に出す */
export function ControlItems({ control, only, after, force = false }: ControlItemsProps) {
  const { t } = useI18n();
  const kinds = kindsOf(control, only);
  const fix = fixOf(control, kinds);
  const items = kinds.map((kind) => {
    const block = control.block(kind);
    const forced = force ? FORCE_LABELS[kind] : undefined;
    const note = NOTES[kind];
    return (
      <MenuItem
        key={kind}
        icon={ICONS[kind]}
        data-control={kind}
        danger={kind === "delete"}
        disabled={isBusy(control)}
        reason={block === null ? null : t(block)}
        notes={note === undefined ? [] : [t(note)]}
        onSelect={() => {
          // 開くダイアログが、閉じた後に戻すフォーカスを消える項目に覚えないよう、先に閉じる
          after?.();
          control.press(kind, forced !== undefined);
        }}
      >
        {t(forced ?? (kind === "stop" && isRestarting(control.container) ? "local.control.cancelRestart" : LABELS[kind]))}
      </MenuItem>
    );
  });
  return (
    <>
      {items}
      {fix === null ? null : <MachineFix {...fix} />}
    </>
  );
}

/** 操作の項目だけのまとまり。出す操作が無ければ、まとまりごと出さない。tail は項目の後に置くもの（強制モードのチェック） */
export function ControlGroup({ labelKey, tail = null, ...items }: ControlItemsProps & { labelKey?: MessageKey; tail?: ReactNode }) {
  return kindsOf(items.control, items.only).length === 0 ? null : (
    <MenuGroup {...(labelKey === undefined ? {} : { labelKey })}>
      <ControlItems {...items} />
      {tail}
    </MenuGroup>
  );
}

/**
 * 「⋯」の中の「強制モード」のチェック（toggle。「セッション」のまとまりの末尾に置く）と、それに従う項目。メニューを開くたびに外れた状態にする
 * （メニューは開いている間だけ中身を描くので、ここに状態を置けば前の選択を覚えない）。入れると、メニューを閉じずに再起動・停止・削除の名前が強制の名前に替わる。
 * 止める操作（再起動・停止）が無い状態（止めたセッション）と、再起動の途中（停止と削除は再開を取りやめるだけ）には、チェックを出さない
 */
export function ForceMode({ control, children }: { control: SessionControl; children: (force: boolean, toggle: ReactNode) => ReactNode }) {
  const { t } = useI18n();
  const [force, setForce] = useState(false);
  const forceable = control.container.restarting !== true && control.kinds.some((kind) => kind === "restart" || kind === "stop");
  const toggle = forceable ? (
    <MenuToggle icon="stop" checked={force} onChange={setForce}>
      {t("local.control.forceMode")}
    </MenuToggle>
  ) : null;
  return children(forceable && force, toggle);
}

/** 「⋯」の外に置く操作のボタンと、押せない理由 */
export function ControlButtons({ control, only }: { control: SessionControl; only: readonly ControlKind[] }) {
  const { t } = useI18n();
  const note = useId();
  const kinds = kindsOf(control, only);
  if (kinds.length === 0) return null;
  const reasons = [...new Set(kinds.flatMap((kind) => control.block(kind) ?? []))];
  const fix = fixOf(control, kinds);
  return (
    <div className="nd-control-buttons">
      {kinds.map((kind) => (
        <Button
          key={kind}
          variant={kind === "resume" || kind === "unpause" ? "primary" : "normal"}
          data-control={kind}
          disabled={isBusy(control) || control.block(kind) !== null}
          aria-describedby={reasons.length === 0 ? undefined : note}
          onClick={() => control.press(kind)}
        >
          {t(LABELS[kind])}
        </Button>
      ))}
      {kinds.includes("resume") && control.move !== null ? <MovePicker move={control.move} disabled={isBusy(control)} /> : null}
      {reasons.length === 0 ? null : (
        <span className="nd-note" id={note} data-part="control-block">
          {reasons.map((reason) => t(reason)).join(" ・ ")}
        </span>
      )}
      {fix === null ? null : <MachineFix {...fix} />}
    </div>
  );
}

type StopLeft = NonNullable<ContainerRow["stop_left"]>;

/** 止める前の支度で済まなかったもの（push できなかったブランチ・区切れなかった実行・中断しなかったスーパーバイザー・引継ぎ文書を直さなかった会話。session-restarts.md の「止める前の支度と強制」） */
function StopLeftNotes({ left }: { left: StopLeft }) {
  const { t } = useI18n();
  const runs = [...left.runs.map((issue) => `#${issue}`), ...(left.sub_runs ?? []).map(({ repository, issue }) => `${repository}#${issue}`)];
  return (
    <>
      {left.unpushed.length === 0 ? null : (
        <div role="status" data-part="control-unpushed">
          <p>{t("local.control.left.unpushed")}</p>
          <ul>
            {left.unpushed.map(({ repository, branch, reason }) => (
              <li key={`${repository}/${branch}`} data-reason={reason}>
                {t("local.control.left.branch", { repository, branch, reason: t(`local.control.left.reason.${reason}`) })}
              </li>
            ))}
          </ul>
        </div>
      )}
      {runs.length === 0 ? null : (
        <p role="status" data-part="control-left-runs">
          {t("local.control.left.runs", { runs: runs.join(" ・ ") })}
        </p>
      )}
      {left.queue === true ? (
        <p role="status" data-part="control-left-queue">
          {t("local.control.left.queue")}
        </p>
      ) : null}
      {left.handoff_missed === undefined ? null : (
        <p role="status" data-part="control-left-handoff">
          {t("local.control.left.handoffMissed", { names: left.handoff_missed.join(" ・ ") })}
        </p>
      )}
      {left.handoff_skipped === undefined ? null : (
        <p role="status" data-part="control-left-handoff" data-reason={left.handoff_skipped}>
          {t(`local.control.left.handoffSkipped.${left.handoff_skipped}`)}
        </p>
      )}
    </>
  );
}

type ProjectImage = NonNullable<ContainerRow["project_image"]>;

/** セッションの中で、壊れたリポジトリを全部探すコマンド。リポジトリごとに場所を出し、壊れていればその下に Git のエラーか index.lock の場所を出す */
const FIND_BROKEN = "find /work -path /work/.nd -prune -o -name node_modules -prune -o -name .git -type d -print -exec git --git-dir={} fsck --connectivity-only --no-dangling --no-progress \\; -exec find {} -name index.lock \\;";

/** 壊れた可能性のあるリポジトリの場所と、載せきれなかった残りの数 */
function BrokenRepositories({ problem }: { problem: NonNullable<ContainerRow["problem"]> }) {
  const { t } = useI18n();
  return (
    <>
      <pre className="nd-plain" data-part="control-broken-repositories">{problem.text}</pre>
      <RemainingNote remaining={problem.repositories_remaining} all={t("local.control.brokenRemaining", { command: FIND_BROKEN })} />
    </>
  );
}

/** プロジェクトのイメージを用意できず、共通のイメージで始めたことと理由（project-images.md の「組み立ての失敗」）。答えを待つものではないので、承認の行にはしない */
function ProjectImageNote({ problem }: { problem: ProjectImage }) {
  const { t } = useI18n();
  return (
    <div role="status" data-part="control-project-image" data-reason={problem.code}>
      <p>{t("local.control.projectImage.title")}</p>
      <p>{t(`local.control.projectImage.reason.${problem.code}`)}</p>
      {problem.text === "" ? null : <pre data-part="control-project-image-text">{problem.text}</pre>}
      <p>{t("local.control.projectImage.next")}</p>
    </div>
  );
}

// 支度の段階ごとの進みの文言。状態の文言（PROGRESS）の下に出す。無い段階（止める・削除する）は、状態の文言だけにする
const PREP_TEXTS: Partial<Record<PrepStep, MessageKey>> = { settle: "local.control.prep.settle", handoff: "local.control.prep.handoff", push: "local.control.prep.push" };

/** 支度の間の知らせと操作。上限を過ぎたこと・強制への切り替え・取りやめ */
function PrepNotes({ control }: { control: SessionControl }) {
  const { t } = useI18n();
  const prep = control.prep;
  if (prep === null) return null;
  const busy = isBusy(control) || !control.online;
  const text = PREP_TEXTS[prep.step];
  return (
    <div data-part="control-prep" data-step={prep.step}>
      {text === undefined ? null : (
        <p role="status" data-part="control-prep-step">
          {t(text)}
        </p>
      )}
      {/* つながらない間は、上限でなく、つながるのを待っていることを出す（ProgressNotices） */}
      {prep.overdue && !control.unreachable ? (
        <p role="status" data-part="control-prep-overdue">
          {t("local.control.prep.overdue")}
        </p>
      ) : null}
      <div className="nd-control-buttons">
        <Button data-control="force-now" disabled={busy} onClick={control.forceNow}>
          {t(isRestarting(control.container) ? "local.control.prep.forceRestartNow" : "local.control.prep.forceNow")}
        </Button>
        {control.container.state === "stopping" ? (
          <Button data-control="cancel" disabled={busy} onClick={control.cancel}>
            {t("local.control.prep.cancel")}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** 再起動の途中か、再起動を取りやめた後か、別の PC で再開する途中・失敗・移した後（知らせを閉じるまで）か、引継ぎ文書から始める案内を出しているか。スマートフォンの幅の会話では、進みと理由を、流れて見えなくなる見出しでなく入力欄の上に出す（#1908） */
export const isProgressDocked = ({ container, move }: SessionControl): boolean => (move !== null && (move.phase !== null || move.handoff !== null)) || isRestarting(container) || ((container.state === "stopping" || container.state === "stopped") && container.problem?.code === "restart_cancelled");

/** 途中であること・待っている理由・支度の操作・失敗の直し方 */
export function ProgressNotices({ control }: { control: SessionControl }) {
  const { t } = useI18n();
  const { container } = control;
  const progress = progressOf(container);
  const { move } = control;
  const refusal = refusalOf(container);
  return (
    <>
      {move === null ? null : <MoveNotice move={move} disabled={isBusy(control) || !control.online} onCancel={control.cancelMove} onResume={control.resumeOn} sourceBlocked={move.choices.some((c) => c.isSource && c.block !== null)} />}
      {move === null || move.handoff === null ? null : <HandoffOffer handoff={move.handoff} disabled={isBusy(control) || !control.online} />}
      {progress === undefined ? null : (
        <div data-part="control-progress">
          <WorkingNote label={t(progress)} />
        </div>
      )}
      {control.unreachable ? (
        <p role="status" data-part="control-unreachable">
          {t("local.control.unreachable")}
        </p>
      ) : null}
      {control.prep === null ? null : <PrepNotes control={control} />}
      {/* 再起動を取りやめたときと、再起動の停止の後に再開を断られたときは、停止中のまま理由を出す。止めるのに失敗した後に動いている扱いに戻ったセッションも、理由を残す（#1602） */}
      {/* 別の PC での再開に失敗した理由は、MoveNotice が次の操作と一緒に出す */}
      {PROBLEM_STATES.includes(container.state) && container.problem !== null && move?.phase?.kind !== "failed" ? (
        <div role={container.problem.waiting === undefined ? "alert" : "status"} data-part="control-problem" data-code={container.problem.code}>
          <StartProblem problem={container.problem} again="local.control.resume" />
          {refusal === null ? null : <p>{t(refusal)}</p>}
          {container.problem.code === "repository_broken" ? <BrokenRepositories problem={container.problem} /> : null}
          {/* 止めるのに失敗したら、次にすることとして、もう一度止めるボタンを添える */}
          {container.problem.code === "stop_failed" ? <ControlButtons control={control} only={["stop"]} /> : null}
        </div>
      ) : null}
    </>
  );
}

/** 一時停止中であることと時刻。ndf run が流れていれば、長く止めるなら停止を勧める（ほかの PC が Issue を引き取りうるため。docs/nd-factory/session-pause.md の「流れている ndf run」） */
function PausedNotes({ container, isRunning }: { container: ContainerRow; isRunning: boolean }) {
  const i18n = useI18n();
  const { t } = i18n;
  return (
    <div role="status" data-part="control-paused">
      <p>{container.paused_at === undefined ? t("local.control.paused.body") : t("local.control.paused.since", { time: formatShortDateTime(container.paused_at, i18n.now(), i18n) })}</p>
      {isRunning ? <p data-part="control-paused-run">{t("local.control.paused.runLimit")}</p> : null}
    </div>
  );
}

/** セッションの行が持つ知らせ: 残っている変更の数・一緒に止めた手元の環境・止めたときに残したもの・支度で済まなかったもの・断ったこと */
function ContainerNotes({ container }: { container: ContainerRow }) {
  const { t } = useI18n();
  const hasLocalEnvs = useContext(FeatureFlagsContext).get("local_environment") === true;
  return (
    <>
      {container.unsaved === null ? null : (
        <p role="status" data-part="control-unsaved">
          {t("local.control.unsaved.kept")} <UnsavedCounts unsaved={container.unsaved} />
        </p>
      )}
      {container.state === "stopped" && container.stopped_local_env !== undefined && hasLocalEnvs ? (
        <p role="status" data-part="control-local-env">
          {t("local.env.stoppedWith")}
        </p>
      ) : null}
      {container.stop_left === undefined ? null : <StopLeftNotes left={container.stop_left} />}
      {container.project_image === undefined ? null : <ProjectImageNote problem={container.project_image} />}
      {container.docker_problem === undefined ? null : <DockerProblemNote text={container.docker_problem} />}
      {container.handoffs_unregistered === undefined ? null : <UnregisteredHandoffsNote count={container.handoffs_unregistered} projectId={container.project_id} />}
      {container.refusals === undefined ? null : <SessionRefusalsNote refusals={container.refusals} />}
      {container.front_notices === undefined ? null : <SessionFrontNotices notices={container.front_notices} />}
    </>
  );
}

/** 失うもののある操作の前の確かめ。残っている変更があれば、その数を添える */
function ControlConfirm({ asking, onConfirm, onClose }: { asking: NonNullable<SessionControl["asking"]>; onConfirm: () => void; onClose: () => void }) {
  const { t } = useI18n();
  const title = CONFIRMS[asking.force ? 1 : 0][asking.unsaved === null ? 0 : 1];
  return (
    <ConfirmDialog reason="lost" open title={t(`local.control.confirm.${title}.title`)} body={t(`local.control.confirm.${title}.body`)} confirmLabel={t(`local.control.confirm.${title}.action`)} danger onConfirm={onConfirm} onClose={onClose}>
      {asking.unsaved === null ? null : (
        <p data-part="confirm-unsaved">
          <strong>
            <UnsavedCounts unsaved={asking.unsaved} />
          </strong>
        </p>
      )}
    </ConfirmDialog>
  );
}

/** ProgressNotices と、セッションの行が持つ知らせ・操作の結果と、確かめのダイアログ。docked は、ProgressNotices を別の場所に出しているか。queue は、読んでいるページだけが渡す */
export function ControlNotices({ control, docked = false, queue = null }: { control: SessionControl; docked?: boolean; queue?: SessionQueue | null }) {
  const { container, asking, action } = control;
  const held = useContext(SessionFeedContext);
  return (
    <>
      {docked ? null : <ProgressNotices control={control} />}
      {isFrozen(container) ? <PausedNotes container={container} isRunning={hasQueueRunning(held, container)} /> : null}
      <ContainerNotes container={container} />
      {/* 止まったセッションのキューは止まる前の値なので、動いているか一時停止中だけ出す */}
      {queue?.sub_problems === undefined || (container.state !== "running" && !isFrozen(container)) ? null : <SubProblemsNote problems={queue.sub_problems} />}
      <ActionNotes action={control.moved && action.note?.alert === false ? { ...action, note: null } : action} online={control.online} />
      {container.state === "deleting" ? <LeftKept feed={held} left={leftBehind(held, container)} /> : null}
      {asking === null ? null : <ControlConfirm asking={asking} onConfirm={control.confirm} onClose={control.close} />}
      {control.resumeDialog}
      {control.giveDialog}
      {control.move?.handoffDialog}
      <AskDialog action={action} />
    </>
  );
}
