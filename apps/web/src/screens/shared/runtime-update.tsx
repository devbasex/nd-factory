import { displayVersion } from "@nd-factory/contracts/version";
import type { ReactNode } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { type I18n, useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import type { RouteId } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { WorkingNote } from "../../ui/working-note.tsx";
import { type MachineNotice, machineNotices } from "../local/machine-notices.ts";
import { MachineNotices } from "../local/machine-status.tsx";
import { RestBack } from "./machine-stop.tsx";
import type { MessageLine, MessageStyle, SystemMessage } from "../../ui/system-messages.ts";
import { ReasonStep } from "./refusal-next-step.tsx";
import { useSettingsAction } from "./settings-action.ts";
import { usePollWhile } from "./poll.ts";
import { ActionNotes, AskDialog } from "./settings-parts.tsx";

// 所有PC の nd ランタイムの更新（#700。runtime-update.md の「フロントからの更新」）。R19 の動作環境と、更新を求める帯（枠のセッションの一覧）と、会話のトースト（machine-messages.tsx）が使う

type Machine = ListRow<"machines.list">;
type Update = NonNullable<Machine["runtime_update"]>;
type State = NonNullable<Update["state"]>;
type Underway = Exclude<State["phase"], "succeeded" | "failed">;

const POLL_MS = 3_000;
const STAGE_TOTAL = 4;
// 終わった更新を知らせておく長さ。今の版は R19 の動作環境にいつも出す
const DONE_SHOWN_MS = 10 * 60_000;
// 進んでいる段階。requested は PC がまだ始めていないので、段の数を出さない
const STAGES: Record<Underway, { key: MessageKey; step: number | null }> = {
  requested: { key: "local.runtimeUpdate.phase.requested", step: null },
  fetching: { key: "local.runtimeUpdate.phase.fetching", step: 1 },
  verifying: { key: "local.runtimeUpdate.phase.verifying", step: 2 },
  replacing: { key: "local.runtimeUpdate.phase.replacing", step: 3 },
  restarting: { key: "local.runtimeUpdate.phase.restarting", step: 4 },
};
// 更新できなかった理由の文。manual は、PC での打ち直しが要る（ボタンを押し直しても直らない）もの
const PROBLEMS: Record<NonNullable<State["problem"]>, { key: MessageKey; manual: boolean }> = {
  fetch_failed: { key: "local.runtimeUpdate.problem.fetch_failed", manual: false },
  signature_invalid: { key: "local.runtimeUpdate.problem.signature_invalid", manual: false },
  version_refused: { key: "local.runtimeUpdate.problem.version_refused", manual: false },
  digest_mismatch: { key: "local.runtimeUpdate.problem.digest_mismatch", manual: false },
  node_missing: { key: "local.runtimeUpdate.problem.node_missing", manual: true },
  start_failed: { key: "local.runtimeUpdate.problem.start_failed", manual: true },
  replace_failed: { key: "local.runtimeUpdate.problem.replace_failed", manual: false },
  rolled_back: { key: "local.runtimeUpdate.problem.rolled_back", manual: false },
  not_installed: { key: "local.runtimeUpdate.problem.not_installed", manual: true },
  no_response: { key: "local.runtimeUpdate.problem.no_response", manual: false },
};

// 終わってから DONE_SHOWN_MS を過ぎていない更新
const isJustDone = (state: State | null, now: number): state is State => state?.phase === "succeeded" && now - Date.parse(state.at) < DONE_SHOWN_MS;
const problemOf = (state: State | null) => (state?.phase === "failed" && state.problem !== null ? PROBLEMS[state.problem] : null);
// 求めたが、PC がつながらず始まっていない更新
const isWaiting = (machine: Machine, state: State): boolean => state.phase === "requested" && machine.state === "offline";
const stageOf = (state: State | null) => (state === null || state.phase === "succeeded" || state.phase === "failed" ? null : STAGES[state.phase]);

type Props<R extends RouteId> = {
  machine: Machine;
  client: RouteClient<R>;
  io: ScreenIo;
  returnTo: string;
  reload: () => void;
  // 更新の手順（PC での打ち直し）へ進む部品。要るときだけ出す
  steps: ReactNode;
  // 枠の一覧の帯。自分で読み直しているページなのでここでは読み直さず、急がない更新（まだ最小の版を満たす）は勧めない
  band?: boolean;
  // 受信が途絶えた PC の文に添える部品
  offlineHelp?: ReactNode;
};

// 帯は、自動の更新がすぐ入れる版まで勧めない
const offered = (machine: Machine, band: boolean): string | null => (band && !machine.runtime_outdated ? null : (machine.runtime_update?.available_version ?? null));

type Problem = ReturnType<typeof problemOf>;
const isPressable = (update: Update, available: string | null, problem: Problem): boolean => update.supported && (available !== null || (problem !== null && update.available_version !== null));
const needsSteps = (update: Update, available: string | null, problem: Problem): boolean => problem?.manual === true || (available !== null && !update.supported);

const versionLine = (key: MessageKey, version: string): MessageLine => ({ key, values: { version: displayVersion(version) } });
// 終わった更新の文。PC の版がまだ分からなければ、求めた版を出す
const doneLine = (machine: Machine, state: State): MessageLine => versionLine("local.runtimeUpdate.done", machine.runtime_version ?? state.version);
/** 失敗した理由・入れられる版・フロントから更新できないことの文。当たらなければ null */
function resultLines(update: Update | null, available: string | null, problem: Problem): Record<"failed" | "newer" | "unsupported", MessageLine | null> {
  const state = update?.state ?? null;
  return {
    failed: problem === null || state === null ? null : versionLine(problem.key, state.version),
    newer: available === null ? null : versionLine("local.runtimeUpdate.available", available),
    unsupported: available !== null && update?.supported === false ? { key: "local.runtimeUpdate.unsupported" } : null,
  };
}
const stepsOf = ({ step }: (typeof STAGES)[Underway]) => (step === null ? null : { step, total: STAGE_TOTAL });

/** 更新のボタンと、進んでいる段階と、終わった結果。更新も結果も無ければ何も描かない */
function RuntimeUpdate<R extends RouteId>({ machine, client, io, returnTo, reload, steps, band = false }: Props<R>) {
  const { t, now } = useI18n();
  // runtime_update は、この項目ができる前に端末へ置いた写しには無い
  const update = machine.runtime_update ?? null;
  const state = update?.state ?? null;
  const stage = stageOf(state);
  usePollWhile(reload, stage !== null && !band, POLL_MS, io);
  if (update === null) return null;
  if (stage !== null && state !== null) {
    return (
      <div data-part="runtime-update" data-phase={state.phase}>
        <WorkingNote label={t(stage.key, { version: displayVersion(state.version) })} steps={stepsOf(stage)} since={state.started_at} />
        <WaitingNote machine={machine} state={state} />
      </div>
    );
  }
  const available = offered(machine, band);
  const problem = problemOf(state);
  const done = isJustDone(state, now()) ? doneLine(machine, state) : null;
  if (available === null && problem === null && done === null) return null;
  return (
    <div data-part="runtime-update" data-phase={state?.phase}>
      <ResultNotes done={done} {...resultLines(update, available, problem)} />
      {/* 帯で失敗を知らせるときも、その場でやり直せるようにする */}
      {isPressable(update, available, problem) ? <UpdateButton machine={machine} client={client} io={io} returnTo={returnTo} reload={reload} /> : null}
      {needsSteps(update, available, problem) ? steps : null}
    </div>
  );
}

function WaitingNote({ machine, state }: { machine: Machine; state: State }) {
  const { t } = useI18n();
  if (!isWaiting(machine, state)) return null;
  return (
    <>
      <p className="nd-note">{t("local.runtimeUpdate.offline")}</p>
      <ReasonStep reason="machine_offline" machineId={machine.machine_id} />
    </>
  );
}

function ResultNotes({ done, failed, newer, unsupported }: { done: MessageLine | null } & ReturnType<typeof resultLines>) {
  const { t } = useI18n();
  return (
    <>
      {done === null ? null : <p role="status">{t(done.key, done.values)}</p>}
      {failed === null ? null : <p role="alert">{t(failed.key, failed.values)}</p>}
      {newer === null ? null : <p>{t(newer.key, newer.values)}</p>}
      {unsupported === null ? null : <p className="nd-note">{t(unsupported.key, unsupported.values)}</p>}
    </>
  );
}

// 押した結果の文言は、段階が出たら要らないので、ボタンと一緒に消す
function UpdateButton<R extends RouteId>({ machine, client, io, returnTo, reload }: Pick<Props<R>, "machine" | "client" | "io" | "returnTo" | "reload">) {
  const { t } = useI18n();
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.me.failed", reload });
  const online = io.online();
  return (
    <>
      <ActionNotes action={action} online={online} />
      <Button variant="primary" needsConnection={!online} busy={action.busy} onClick={() => action.run("machine_runtime.update", {}, { ids: { machine_id: machine.machine_id } }, "local.runtimeUpdate.requested")}>
        {t("local.runtimeUpdate.action")}
      </Button>
      <AskDialog action={action} />
    </>
  );
}

/** マシンの状態の文言と、nd ランタイムの更新。休止中の知らせには「戻す」を添える（R19 の動作環境は、状態の行が出すので除く）。更新の部品が手を出さないときだけ、版の文言に更新の手順を添える */
export function MachineAlerts<R extends RouteId>(props: Props<R>) {
  const { machine, steps, band = false, offlineHelp = null } = props;
  const update = machine.runtime_update ?? null;
  const handled = update !== null && (update.available_version !== null || stageOf(update.state) !== null);
  const actionOf = (notice: MachineNotice) => {
    if (notice.kind === "rest") return <RestBack {...props} />;
    if (notice.kind === "offline") return offlineHelp;
    return notice.steps === true && !(notice.kind === "outdated" && handled) ? steps : null;
  };
  return (
    <>
      <MachineNotices notices={machineNotices(machine).filter(({ kind }) => band || kind !== "rest")} action={actionOf} />
      <RuntimeUpdate {...props} />
    </>
  );
}

// 更新のトーストの出し方。段階を足すと、ここに足すまで型検査が落ちる
const UPDATE_STYLES: Readonly<Record<State["phase"], MessageStyle>> = {
  requested: "progress",
  fetching: "progress",
  verifying: "progress",
  replacing: "progress",
  restarting: "progress",
  succeeded: "notice",
  failed: "action",
};

type UpdateMessage = Omit<SystemMessage, "scope" | "title">;

/**
 * 更新のシステムメッセージ。1 台の PC に 1 つで、進んでいる段階が結果に替わる。出すことが無ければ null。
 * outdated は、最小の版より古いことの知らせ（machineNotices の outdated）
 */
export function updateMessage<R extends RouteId>(props: Omit<Props<R>, "band">, { t, now }: I18n, outdated: MessageLine | null): UpdateMessage | null {
  const { machine } = props;
  const state = machine.runtime_update?.state ?? null;
  const stage = stageOf(state);
  if (state !== null && stage !== null) {
    const lines = linesOf(versionLine(stage.key, state.version), isWaiting(machine, state) ? { key: "local.runtimeUpdate.offline" } : null);
    // 段階が変わっても、同じ更新のトーストのままにする
    return { ...messageOf(machine, `underway:${state.started_at}`, state.phase, lines, t), detail: <WorkingNote steps={stepsOf(stage)} since={state.started_at} /> };
  }
  const problem = problemOf(state);
  if (outdated !== null || problem !== null) return actionMessage(props, t, outdated, problem);
  return isJustDone(state, now()) ? messageOf(machine, `done:${state.started_at}`, "succeeded", [doneLine(machine, state)], t) : null;
}

const messageOf = (machine: Machine, mark: string, phase: State["phase"], lines: readonly MessageLine[], t: I18n["t"]): UpdateMessage => ({
  kind: "update",
  mark,
  style: UPDATE_STYLES[phase],
  text: textOf(lines, t),
  record: { lines, targets: [{ machine_id: machine.machine_id }] },
});

/** 対処が要る知らせ。更新できなかったか、最小の版より古い */
function actionMessage<R extends RouteId>({ machine, steps, ...button }: Omit<Props<R>, "band">, t: I18n["t"], outdated: MessageLine | null, problem: Problem): UpdateMessage {
  const update = machine.runtime_update ?? null;
  const available = offered(machine, true);
  const { failed, newer, unsupported } = resultLines(update, available, problem);
  const pressable = update !== null && isPressable(update, available, problem);
  const mark = failed === null ? `outdated:${machine.min_runtime_version}` : `failed:${update?.state?.started_at ?? ""}`;
  return {
    ...messageOf(machine, mark, "failed", linesOf(failed, outdated, newer, unsupported), t),
    detail: (
      <>
        {pressable ? <UpdateButton machine={machine} {...button} /> : null}
        {!pressable || problem?.manual === true ? steps : null}
      </>
    ),
  };
}

/** 更新のまとめの出どころ。PC の ID と重ならない */
export const UPDATE_GROUP_SCOPE = "runtime-update";

type Calm = { machine: Machine; state: State };
// 対処が要らない更新（進んでいるか、終わったばかり）。失敗と、手での更新が要る PC は入らない
const calmOf = (machine: Machine, now: number): Calm[] => {
  const state = machine.runtime_update?.state ?? null;
  return state !== null && (stageOf(state) !== null || (!machine.runtime_outdated && isJustDone(state, now))) ? [{ machine, state }] : [];
};

/** 同じバージョンへ更新している PC と、そのまとめのメッセージ */
type UpdateGroup = { machineIds: ReadonlySet<string>; message: SystemMessage };

/**
 * 対処が要らない更新を、入れるバージョンごとに 1 つにまとめる。まとめに並べるのは shows の PC だけで、2 台に満たなければ quiet にする。
 * machines には全部の PC を渡す。どれかの更新が続く間はまとめがあるので、閉じたことを忘れない
 */
export function updateGroups(machines: readonly Machine[], shows: (machineId: string) => boolean, { t, now }: I18n): readonly UpdateGroup[] {
  const calm = machines.flatMap((machine) => calmOf(machine, now()));
  return [...new Set(calm.map(({ state }) => state.version))].map((version) => {
    const all = calm.filter(({ state }) => state.version === version);
    const rows = all.filter(({ machine }) => shows(machine.machine_id));
    const underway = rows.filter(({ state }) => stageOf(state) !== null);
    const since = underway.map(({ state }) => state.started_at).toSorted()[0];
    const title: MessageLine = { key: since === undefined ? "local.runtimeUpdate.group.done" : "local.runtimeUpdate.group.underway", values: { count: rows.length } };
    const message: SystemMessage = {
      scope: UPDATE_GROUP_SCOPE,
      kind: `update:${version}`,
      // 段階が進んでも PC が加わっても、同じ出来事のままにする
      mark: version,
      style: since === undefined ? UPDATE_STYLES.succeeded : "progress",
      title: textOf([title], t),
      text: rows.map(({ machine, state }) => t("local.runtimeUpdate.group.row", { name: machine.name, stage: stageText(machine, state, t) })).join("\n"),
      // PC ごとの行は今の言語の文を差し込むので残さず、どの PC かだけを残す
      record: { title, lines: [], targets: rows.map(({ machine }) => ({ machine_id: machine.machine_id })) },
      ...(since === undefined ? {} : { detail: <WorkingNote since={since} /> }),
      quiet: rows.length < 2,
    };
    return { machineIds: new Set(all.map(({ machine }) => machine.machine_id)), message };
  });
}

// まとめの 1 行に出す今の段階。まだつながらない PC は、始まる条件だけを言う
function stageText(machine: Machine, state: State, t: I18n["t"]): string {
  const stage = stageOf(state);
  if (stage === null) return t("local.runtimeUpdate.done", { version: displayVersion(machine.runtime_version ?? state.version) });
  return isWaiting(machine, state) ? t("local.runtimeUpdate.offline") : t(stage.key, { version: displayVersion(state.version) });
}

const linesOf = (...lines: readonly (MessageLine | null)[]): readonly MessageLine[] => lines.filter((line) => line !== null);
const textOf = (lines: readonly MessageLine[], t: I18n["t"]): string => lines.map(({ key, values }) => t(key, values)).join("\n");
