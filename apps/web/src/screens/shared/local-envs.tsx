import { type ReactNode, useContext, useMemo, useState } from "react";
import { Link } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatBytes, formatDate, formatDateTime } from "../../i18n/format.ts";
import { type MessageKey, reasonKey } from "../../i18n/translate.ts";
import { routePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { ConfirmDialog } from "../../ui/confirm-dialog.tsx";
import { NARROW_MEDIA, useMedia } from "../documents/media.ts";
import { refusesStart } from "../local/machine-rest.ts";
import { useRememberedFlag } from "../local/remembered-flag.ts";
import { SessionFeedContext } from "../local/session-feed.ts";
import { CapacityNote } from "./capacity-note.tsx";
import { usePollWhile } from "./poll.ts";
import { type ReadSpec, type ScreenReadView, useScreenRead } from "./read.ts";
import { ReasonStep } from "./refusal-next-step.tsx";
import { useSettingsAction } from "./settings-action.ts";
import { ActionNotes, AskDialog, ReadList } from "./settings-parts.tsx";
import { useShownReload } from "./visible-reload.ts";

// ローカル検証環境のカード（docs/nd-factory/local-environment.md の「フロント」）。プロジェクトの設定・所有PC の設定・会話の進捗のパネルが使う。
// フロントは頼みを送るだけで、動かす・止める・消すのは PC の nd ランタイムが行う。戻せない「消す」だけ、確認を出す。
// 置く側が、フィーチャートグル local_environment が On のときだけ描く

type LocalEnv = ListRow<"local_envs.list">;
type Machine = ListRow<"machines.list">;
type EnvRoute = "R17" | "R19" | "R28";
/** 絞り込み。両方を渡せば、1 つのプロジェクトの 1 台の PC の分だけになる */
type Target = { machineId?: string; projectId?: string };
type Source<R extends EnvRoute> = { client: RouteClient<R>; io: ScreenIo; target: Target; returnTo: string };

/** 頼みが済むのと、準備が終わるのを待つ間の読み直しの間隔 */
const POLL_MS = 3_000;

const isMoving = ({ state, requested }: LocalEnv): boolean => state === "preparing" || requested !== null;

/** 自分の検証環境を読む。変わるのを待つ間は、間隔を縮めて読み直す */
function useLocalEnvs<R extends EnvRoute>({ client, io, target: { machineId, projectId }, returnTo }: Source<R>): ScreenReadView<LocalEnv[]> {
  const spec = useMemo(
    (): ReadSpec<R, LocalEnv[]> => ({
      // どのルートもこの操作を持つが、型の引数のままでは絞れない
      reads: [{ op: "local_envs.list" as Parameters<RouteClient<R>["call"]>[0], item: { ...(machineId === undefined ? {} : { machine_id: machineId }), ...(projectId === undefined ? {} : { project_id: projectId }) }, pages: "all" }],
      offline: "unreadable",
      returnTo,
      // ダミーは行を絞らないので、対象の分だけを出す
      select: (parts) => ((parts["local_envs.list"] ?? []) as LocalEnv[]).filter((env) => (machineId === undefined || env.machine_id === machineId) && (projectId === undefined || env.project_id === projectId)),
    }),
    [machineId, projectId, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  useShownReload(read.reload, io);
  usePollWhile(read.reload, read.kind === "rows" && read.value.some(isMoving), POLL_MS, io);
  return read;
}

type Shown = "preparing" | "running" | "stopping" | "stopped" | "failed" | "removing";

/** 出す状態。頼みを nd ランタイムがまだ済ませていない間は、頼んだ先の途中として出す */
function shownOf({ state, requested }: LocalEnv): Shown {
  if (requested === "remove") return "removing";
  if (requested === "stop") return "stopping";
  return requested === "start" ? "preparing" : state;
}

const REASONS: Record<NonNullable<LocalEnv["reason"]>, MessageKey> = {
  user: "local.env.reason.user",
  last_session: "local.env.reason.last_session",
  idle: "local.env.reason.idle",
  machine: "local.env.reason.machine",
  storage: "local.env.reason.storage",
};

// too_many は、そのままキーにすると複数形の接尾辞と読まれる
const WAITING: Record<NonNullable<LocalEnv["waiting"]>["code"], MessageKey> = {
  storage_reserving: "local.env.waiting.storage_reserving",
  storage_recovering: "local.env.waiting.storage_recovering",
  too_many: "local.env.waiting.running_full",
};

type Unreachable = "machine_offline" | "machine_stopped";
/** PC に頼みが届かない理由。届くなら null。API は、オフラインと一時停止中の PC への頼みと、休ませている PC の検証環境を動かす頼みを断る */
function unreachableReason(machine: Machine | null): Unreachable | null {
  if (machine === null || machine.state !== "online" || machine.paused === true) return "machine_offline";
  return refusesStart(machine) ? "machine_stopped" : null;
}

const useMegabytes = (): ((megabytes: number) => string) => {
  const { locale } = useI18n();
  return (megabytes) => formatBytes(megabytes * 1024 ** 2, locale);
};

/** 使っているメモリ。動いていなければ、前に動いたときの量 */
function useMemoryText({ memory_mb: memory }: LocalEnv, shown: Shown): string {
  const { t } = useI18n();
  const size = useMegabytes();
  const isUp = shown === "running" || shown === "stopping";
  if (memory === null) return t(isUp ? "local.env.memory.unmeasured" : "local.env.memory.offUnmeasured");
  if (isUp) return t("local.env.memory.on", { total: size(memory.total), db: size(memory.db) });
  return t(shown === "preparing" ? "local.env.memory.preparing" : "local.env.memory.off", { total: size(memory.total) });
}

/** 「アプリを開く」。同じ PC のブラウザーかを初めに 1 回だけ聞いて覚え、同じ PC なら新しいタブで開く。ほかの端末から開く道は #2884 で足す */
function useOpening<R extends EnvRoute>(client: RouteClient<R>, { machine_id, project_id }: LocalEnv) {
  // どのルートもこの操作を持つが、型の引数のままでは絞れない
  const opener = client as unknown as RouteClient<"R28">;
  const narrow = useMedia(NARROW_MEDIA);
  const [isHere, setHere] = useRememberedFlag(`nd-local-env-here:${machine_id}`);
  const [isAway, setAway] = useRememberedFlag(`nd-local-env-away:${machine_id}`);
  const [step, setStep] = useState<"ask" | "away" | null>(null);
  // reason は、API が断った理由のコード。ほかの失敗では null
  const [failed, setFailed] = useState<{ key: MessageKey; reason: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const openHere = async () => {
    setStep(null);
    setFailed(null);
    // 応答を待った後では、ブラウザーが新しいタブを止める。押した中で空のタブを開いておき、開く先が分かったら移す
    const tab = window.open("about:blank");
    if (tab === null) return setFailed({ key: "local.env.open.blocked", reason: null });
    setBusy(true);
    const reply = await opener.call("local_envs.open", [{ machine_id, project_id }]).catch(() => null);
    setBusy(false);
    const result = reply?.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
    const item = result?.ok === true ? result.item : null;
    if (item === null || item.urls.local === null) {
      tab.close();
      setFailed(result?.ok === false ? { key: reasonKey(result.reason), reason: result.reason } : { key: "local.env.open.failed", reason: null });
      return;
    }
    tab.opener = null;
    // 受付が合言葉を Cookie に替え、合言葉の無い URL へ移す
    tab.location.replace(`${item.urls.local}/__nd/open?key=${encodeURIComponent(item.gate_key)}`);
  };
  const answer = (here: boolean) => {
    setHere(here);
    setAway(!here);
    if (here) void openHere();
    else setStep("away");
  };
  return {
    step,
    failed,
    busy,
    answer,
    // スマートフォンの幅では聞かず、ほかの端末として扱う
    press: () => {
      if (narrow || isAway) setStep("away");
      else if (isHere) void openHere();
      else setStep("ask");
    },
    // 覚えた答え。スマートフォンの幅と、まだ答えていないときは null
    answered: narrow || (!isHere && !isAway) ? null : isHere,
    forget: () => {
      setHere(false);
      setAway(false);
      setStep(null);
    },
  };
}
type Opening = ReturnType<typeof useOpening>;

/** 開く先の答えを聞く欄と、ほかの端末では開けないことと、開けなかった理由 */
function OpeningNotes({ opening, machineName, machineId }: { opening: Opening; machineName: string; machineId: string }) {
  const { t } = useI18n();
  return (
    <>
      {opening.step === "ask" ? (
        <div role="group" aria-label={t("local.env.open.ask", { machine: machineName })} data-part="env-where">
          <p>{t("local.env.open.ask", { machine: machineName })}</p>
          <div className="nd-control-buttons">
            <Button variant="primary" onClick={() => opening.answer(true)}>
              {t("local.env.open.here")}
            </Button>
            <Button onClick={() => opening.answer(false)}>{t("local.env.open.away")}</Button>
          </div>
        </div>
      ) : null}
      {opening.step === "away" ? (
        <p role="status" data-part="env-away">
          {t("local.env.open.awayNote", { machine: machineName })}
        </p>
      ) : null}
      {opening.failed === null ? null : (
        <>
          <p className="nd-error" role="alert">
            {t(opening.failed.key)}
          </p>
          {opening.failed.reason === null ? null : <ReasonStep reason={opening.failed.reason} machineId={machineId} />}
        </>
      )}
    </>
  );
}

/** いつも要るわけではないもの。ストレージと、このブラウザーが所有PC のものかの答え */
function EnvDetails({ env, opening, machineName }: { env: LocalEnv; opening: Opening; machineName: string }) {
  const { t } = useI18n();
  const size = useMegabytes();
  const { storage_mb: storage } = env;
  return (
    <details>
      <summary>{t("local.env.details")}</summary>
      <p>{storage === null ? t("local.env.storage.unmeasured") : t("local.env.storage.sizes", { data: size(storage.data), rebuildable: size(storage.rebuildable) })}</p>
      {opening.answered === null ? null : (
        <p data-part="env-answered">
          {t(opening.answered ? "local.env.open.isHere" : "local.env.open.isAway", { machine: machineName })} <Button onClick={opening.forget}>{t("local.env.open.forget")}</Button>
        </p>
      )}
    </details>
  );
}

/** 起動できなかった理由と次の一手。上限で始められなければ今の値・上限・減らし方を、空きが足りなければ、あとどれだけ要るかと、その PC のストレージの内訳へ進む道も出す */
function FailedHelp({ env: { machine_id: machineId, storage_shortage_mb: shortage, refused } }: { env: LocalEnv }) {
  const { t } = useI18n();
  const size = useMegabytes();
  const reason = () => {
    // 0 は、空きは見込みに足りたが、段階がまだ「停止」のとき
    if (shortage !== undefined) return shortage === 0 ? t("local.env.shortage.waiting") : t("local.env.shortage.more", { size: size(shortage) });
    return t(refused === undefined ? "local.env.failedHelp" : `local.env.refused.${refused.code}`);
  };
  return (
    <>
      <p data-part="env-reason">{reason()}</p>
      {refused === undefined ? null : <CapacityNote capacity={refused.capacity} />}
      {shortage === undefined ? null : (
        <p data-part="env-breakdown">
          <Link className="nd-link-block" to={`${routePath("R19")}?${new URLSearchParams({ machine: machineId, item: "environment" })}`}>
            {t("local.env.shortage.breakdown")}
          </Link>
        </p>
      )}
    </>
  );
}

/** 検証環境の題と状態と、そうなっている理由・動かす PC・使っているメモリ。unreachable は、フロントはつながっていて PC に届かないときの理由 */
function EnvFacts({ env, title, machineName, unreachable }: { env: LocalEnv; title: string; machineName: string; unreachable: Unreachable | null }) {
  const { t, locale, timeZone } = useI18n();
  const shown = shownOf(env);
  const memory = useMemoryText(env, shown);
  const at = (iso: string) => formatDateTime(iso, { locale, timeZone });
  return (
    <>
      <p data-part="env-title">
        <strong>{title}</strong>
      </p>
      <p data-part="env-state">
        {t(`local.env.state.${shown}`)}
      </p>
      {shown === "stopped" && env.reason !== null && env.waiting === undefined ? <p data-part="env-reason">{t(REASONS[env.reason])}</p> : null}
      {shown === "failed" ? <FailedHelp env={env} /> : null}
      {env.waiting !== undefined && env.requested === null ? (
        <p role="status" data-part="env-waiting">
          {t(WAITING[env.waiting.code])} {t(env.waiting.resumes ? "local.env.waiting.resumes" : "local.env.waiting.again")}
        </p>
      ) : null}
      {title === machineName ? null : <p className="nd-note">{t("local.env.machine", { machine: machineName })}</p>}
      {env.code_at === null ? null : <p className="nd-note">{t("local.env.code", { at: at(env.code_at) })}</p>}
      {unreachable !== null ? (
        <>
          <p role="status" data-part="env-offline">
            {unreachable === "machine_offline" ? t("local.env.offline", { machine: machineName, at: at(env.reported_at) }) : t(reasonKey(unreachable))}
          </p>
          <ReasonStep reason={unreachable} machineId={env.machine_id} />
        </>
      ) : null}
      <p data-part="env-memory">{memory}</p>
    </>
  );
}

type EnvOrder = "local_envs.start" | "local_envs.stop" | "local_envs.remove";
type ButtonsProps = { shown: Shown; online: boolean; reachable: boolean; busy: boolean; opening: Opening; send: (op: EnvOrder) => void; onRemove: () => void };

/** 動かす・開く・止める・消すのボタン。今の状態でできることだけを押せる */
function EnvButtons({ shown, online, reachable, busy, opening, send, onRemove }: ButtonsProps) {
  const { t } = useI18n();
  // 消す頼みの後は、どの頼みも受けない
  const isLocked = !online || !reachable || shown === "removing";
  const isUp = shown === "running" || shown === "preparing" || shown === "stopping";
  return (
    <div className="nd-control-buttons">
      {isUp ? null : (
        <Button variant="primary" needsConnection={!online} disabled={isLocked} busy={busy} onClick={() => send("local_envs.start")}>
          {t(shown === "failed" ? "local.env.startAgain" : "local.env.start")}
        </Button>
      )}
      <Button variant={isUp ? "primary" : "normal"} disabled={isLocked || shown !== "running"} busy={opening.busy} onClick={opening.press}>
        {t("local.env.open.button")}
      </Button>
      {isUp ? (
        <Button needsConnection={!online} disabled={isLocked || shown === "stopping"} busy={busy} onClick={() => send("local_envs.stop")}>
          {t("local.env.stop")}
        </Button>
      ) : null}
      <Button variant="danger" disabled={isLocked} busy={busy} onClick={onRemove}>
        {t("local.env.remove.button")}
      </Button>
    </div>
  );
}

type RemoveDialogProps = { env: LocalEnv; open: boolean; onConfirm: () => void; onClose: () => void };

/** 「消す」の前の確認。データは元に戻せない */
function RemoveDialog({ env: { storage_mb: storage }, open, onConfirm, onClose }: RemoveDialogProps) {
  const { t } = useI18n();
  const size = useMegabytes();
  return (
    <ConfirmDialog
      reason="lost"
      open={open}
      title={t("local.env.remove.title")}
      body={storage === null ? t("local.env.remove.body") : t("local.env.remove.bodySized", { size: size(storage.data) })}
      confirmLabel={t("local.env.remove.button")}
      danger
      onConfirm={() => {
        onClose();
        onConfirm();
      }}
      onClose={onClose}
    />
  );
}

type CardProps<R extends EnvRoute> = Omit<Source<R>, "target"> & { env: LocalEnv; title: string; reload: () => void };

/** 検証環境 1 つ */
function LocalEnvCard<R extends EnvRoute>({ env, title, client, io, returnTo, reload }: CardProps<R>) {
  const { t } = useI18n();
  const { machines } = useContext(SessionFeedContext);
  const machine = machines.find(({ machine_id }) => machine_id === env.machine_id) ?? null;
  const machineName = machine?.name ?? t("local.env.unknownMachine");
  const action = useSettingsAction(client, io, { returnTo, failed: "local.answer.actionFailed", reload });
  const opening = useOpening(client, env);
  const [removing, setRemoving] = useState(false);
  const online = io.online();
  const shown = shownOf(env);
  const unreachable = unreachableReason(machine);
  const send = (op: EnvOrder) => action.run(op, {}, { ids: { machine_id: env.machine_id, project_id: env.project_id } }, "local.env.sent");
  return (
    <section className="nd-local-env" aria-label={t("local.env.of", { name: title })} data-env={env.project_id} data-state={shown}>
      <EnvFacts {...{ env, title, machineName }} unreachable={online ? unreachable : null} />
      <EnvButtons {...{ shown, online, opening, send }} reachable={unreachable === null} busy={action.busy} onRemove={() => setRemoving(true)} />
      {/* 受けた後は状態が変わるので、断られたときと確かめられないときだけ文を出す */}
      {action.note?.alert === true || action.left !== null ? <ActionNotes action={action} online={online} /> : null}
      <AskDialog action={action} />
      <OpeningNotes opening={opening} machineName={machineName} machineId={env.machine_id} />
      {shown === "running" ? <p className="nd-note">{t("local.env.stopsWhen")}</p> : null}
      <EnvDetails env={env} opening={opening} machineName={machineName} />
      <RemoveDialog env={env} open={removing} onConfirm={() => send("local_envs.remove")} onClose={() => setRemoving(false)} />
    </section>
  );
}

/** カードの題。プロジェクトの設定では PC の名前、ほかではプロジェクトの名前を出す */
function useTitle({ projectId }: Target): (env: LocalEnv) => string {
  const { machines, projects } = useContext(SessionFeedContext);
  return (env) => (projectId === undefined ? projects.find(({ project_id }) => project_id === env.project_id)?.name : machines.find(({ machine_id }) => machine_id === env.machine_id)?.name) ?? env.name;
}

/** 対象の検証環境を並べる。empty は、まだ 1 つも無いときに文の下へ添えるもの */
export function LocalEnvs<R extends EnvRoute>({ empty = null, ...source }: Source<R> & { empty?: ReactNode }) {
  const read = useLocalEnvs(source);
  const titleOf = useTitle(source.target);
  const { client, io, returnTo } = source;
  return (
    <div data-part="local-envs">
      <ReadList read={read} emptyKey={source.target.projectId === undefined ? "local.env.noneOnMachine" : "local.env.none"}>
        {(envs) => envs.map((env) => <LocalEnvCard key={`${env.machine_id}/${env.project_id}`} env={env} title={titleOf(env)} {...{ client, io, returnTo }} reload={read.reload} />)}
      </ReadList>
      {read.kind === "empty" ? empty : null}
    </div>
  );
}

/** 閉じた行に出す、対象の検証環境ごとの状態。動いているものには使っているメモリを添える */
export function LocalEnvsSummary<R extends EnvRoute>(source: Source<R>): string | null {
  const { t } = useI18n();
  const size = useMegabytes();
  const read = useLocalEnvs(source);
  const titleOf = useTitle(source.target);
  if (read.kind === "empty") return t("local.env.summary.none");
  if (read.kind !== "rows") return null;
  return read.value
    .map((env) => {
      const shown = shownOf(env);
      const state = t(`local.env.state.${shown}`);
      return shown === "running" && env.memory_mb !== null ? t("local.env.summary.running", { name: titleOf(env), state, memory: size(env.memory_mb.total) }) : t("local.env.summary.one", { name: titleOf(env), state });
    })
    .join(" ・ ");
}

/** 片付けの候補に出すか。止まっていて、データが残るものだけ。消す頼みが済むまでは、行を残して途中と分かるようにする */
function isCandidate(env: LocalEnv): boolean {
  const shown = shownOf(env);
  return env.state === "stopped" && (shown === "stopped" || shown === "removing") && env.storage_mb?.data !== 0;
}

/** 片付けの候補の 1 行。大きさ・最後に使った日・「消す」 */
function CandidateRow<R extends EnvRoute>({ env, title, client, io, returnTo, reload, reachable }: CardProps<R> & { reachable: boolean }) {
  const { t, locale, timeZone } = useI18n();
  const size = useMegabytes();
  const action = useSettingsAction(client, io, { returnTo, failed: "local.answer.actionFailed", reload });
  const [removing, setRemoving] = useState(false);
  const online = io.online();
  const isRemoving = shownOf(env) === "removing";
  const { storage_mb: storage, last_used_at: usedAt } = env;
  return (
    <li data-candidate={env.project_id}>
      <span>{title}</span>
      <span className="nd-note" data-part="candidate-size">
        {storage === null ? t("local.env.storage.unmeasured") : t("local.env.candidates.size", { size: size(storage.data) })}
      </span>
      <span className="nd-note" data-part="candidate-used">
        {usedAt === undefined ? t("local.env.candidates.usedUnknown") : t("local.env.candidates.used", { date: formatDate(usedAt, { locale, timeZone }) })}
      </span>
      {isRemoving ? <span role="status">{t("local.env.state.removing")}</span> : null}
      <Button variant="danger" needsConnection={!online} disabled={!online || !reachable || isRemoving} busy={action.busy} onClick={() => setRemoving(true)}>
        {t("local.env.remove.button")}
      </Button>
      {action.note?.alert === true || action.left !== null ? <ActionNotes action={action} online={online} /> : null}
      <AskDialog action={action} />
      <RemoveDialog env={env} open={removing} onConfirm={() => action.run("local_envs.remove", {}, { ids: { machine_id: env.machine_id, project_id: env.project_id } }, "local.env.sent")} onClose={() => setRemoving(false)} />
    </li>
  );
}

/** ストレージの片付けの候補に出す、止まっている検証環境のデータ。人が選んで消し、片付けの AI には渡さない。読めないときは、同じページの「検証環境」の項目が伝える */
export function LocalEnvCandidates<R extends EnvRoute>({ machine, ...rest }: Omit<Source<R>, "target"> & { machine: Machine }) {
  const { t } = useI18n();
  const target = { machineId: machine.machine_id };
  const read = useLocalEnvs({ ...rest, target });
  const titleOf = useTitle(target);
  const rows = read.kind === "rows" ? read.value.filter(isCandidate) : [];
  if (rows.length === 0) return null;
  const unreachable = rest.io.online() ? unreachableReason(machine) : null;
  return (
    <div data-part="env-candidates">
      <p>
        <strong>{t("local.env.candidates.title")}</strong>
      </p>
      <p className="nd-note">{t("local.env.candidates.help")}</p>
      {unreachable === null ? null : (
        <>
          <p role="status">{t(reasonKey(unreachable))}</p>
          <ReasonStep reason={unreachable} machineId={machine.machine_id} />
        </>
      )}
      <ul className="nd-queue">
        {rows.map((env) => (
          <CandidateRow key={env.project_id} env={env} title={titleOf(env)} {...rest} reload={read.reload} reachable={unreachable === null} />
        ))}
      </ul>
    </div>
  );
}
