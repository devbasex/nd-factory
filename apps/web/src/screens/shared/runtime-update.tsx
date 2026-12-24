import { displayVersion } from "@nd-factory/contracts/version";
import type { ReactNode } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { type I18n, useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import type { RouteId } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { WorkingNote } from "../../ui/working-note.tsx";
import { machineNotices } from "../local/machine-notices.ts";
import { MachineNotices } from "../local/machine-status.tsx";
import type { MessageStyle, SystemMessage } from "../../ui/system-messages.ts";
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
};

// 帯は、自動の更新がすぐ入れる版まで勧めない
const offered = (machine: Machine, band: boolean): string | null => (band && !machine.runtime_outdated ? null : (machine.runtime_update?.available_version ?? null));

type Problem = ReturnType<typeof problemOf>;
const isPressable = (update: Update, available: string | null, problem: Problem): boolean => update.supported && (available !== null || (problem !== null && update.available_version !== null));
const needsSteps = (update: Update, available: string | null, problem: Problem): boolean => problem?.manual === true || (available !== null && !update.supported);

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
        <WorkingNote label={t(stage.key, { version: displayVersion(state.version) })} steps={stage.step === null ? null : { step: stage.step, total: STAGE_TOTAL }} since={state.started_at} />
        {state.phase === "requested" && machine.state === "offline" ? <p className="nd-note">{t("local.runtimeUpdate.offline")}</p> : null}
      </div>
    );
  }
  const available = offered(machine, band);
  const problem = problemOf(state);
  const done = isJustDone(state, now());
  if (available === null && problem === null && !done) return null;
  return (
    <div data-part="runtime-update" data-phase={state?.phase}>
      {done ? <p role="status">{t("local.runtimeUpdate.done", { version: displayVersion(machine.runtime_version ?? state.version) })}</p> : null}
      {problem === null || state === null ? null : <p role="alert">{t(problem.key, { version: displayVersion(state.version) })}</p>}
      {available === null ? null : <p>{t("local.runtimeUpdate.available", { version: displayVersion(available) })}</p>}
      {available !== null && !update.supported ? <p className="nd-note">{t("local.runtimeUpdate.unsupported")}</p> : null}
      {/* 帯で失敗を知らせるときも、その場でやり直せるようにする */}
      {isPressable(update, available, problem) ? <UpdateButton machine={machine} client={client} io={io} returnTo={returnTo} reload={reload} /> : null}
      {needsSteps(update, available, problem) ? steps : null}
    </div>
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
      <Button variant="primary" needsConnection={!online} disabled={action.busy} onClick={() => action.run("machine_runtime.update", {}, { ids: { machine_id: machine.machine_id } }, "local.runtimeUpdate.requested")}>
        {t("local.runtimeUpdate.action")}
      </Button>
      <AskDialog action={action} />
    </>
  );
}

/** マシンの状態の文言と、nd ランタイムの更新。更新の部品が手を出さないときだけ、版の文言に更新の手順を添える */
export function MachineAlerts<R extends RouteId>(props: Props<R>) {
  const { machine, steps } = props;
  const update = machine.runtime_update ?? null;
  const handled = update !== null && (update.available_version !== null || stageOf(update.state) !== null);
  return (
    <>
      <MachineNotices notices={machineNotices(machine)} action={(notice) => (notice.steps === true && !(notice.kind === "outdated" && handled) ? steps : null)} />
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

/**
 * 更新のシステムメッセージ。1 台の PC に 1 つで、進んでいる段階が結果に替わる。出すことが無ければ null。
 * outdated は、最小の版より古いことの文（machineNotices の outdated）
 */
export function updateMessage<R extends RouteId>(props: Omit<Props<R>, "band">, { t, now }: I18n, outdated: string | null): Omit<SystemMessage, "scope" | "title"> | null {
  const { machine, steps, ...button } = props;
  const update = machine.runtime_update ?? null;
  const state = update?.state ?? null;
  const stage = stageOf(state);
  if (state !== null && stage !== null) {
    const waiting = state.phase === "requested" && machine.state === "offline" ? t("local.runtimeUpdate.offline") : null;
    return {
      kind: "update",
      // 段階が変わっても、同じ更新のトーストのままにする
      mark: `underway:${state.started_at}`,
      style: UPDATE_STYLES[state.phase],
      text: linesOf(t(stage.key, { version: displayVersion(state.version) }), waiting),
      detail: <WorkingNote steps={stage.step === null ? null : { step: stage.step, total: STAGE_TOTAL }} since={state.started_at} />,
    };
  }
  const available = offered(machine, true);
  const problem = problemOf(state);
  if (outdated === null && problem === null) {
    return isJustDone(state, now()) ? { kind: "update", mark: `done:${state.started_at}`, style: UPDATE_STYLES.succeeded, text: t("local.runtimeUpdate.done", { version: displayVersion(machine.runtime_version ?? state.version) }) } : null;
  }
  const failed = problem === null || state === null ? null : t(problem.key, { version: displayVersion(state.version) });
  const newer = available === null ? null : t("local.runtimeUpdate.available", { version: displayVersion(available) });
  const unsupported = available !== null && update?.supported === false ? t("local.runtimeUpdate.unsupported") : null;
  const pressable = update !== null && isPressable(update, available, problem);
  return {
    kind: "update",
    mark: failed === null ? `outdated:${machine.min_runtime_version}` : `failed:${state?.started_at ?? ""}`,
    style: UPDATE_STYLES.failed,
    text: linesOf(failed, outdated, newer, unsupported),
    detail: (
      <>
        {pressable ? <UpdateButton machine={machine} {...button} /> : null}
        {!pressable || problem?.manual === true ? steps : null}
      </>
    ),
  };
}

const linesOf = (...lines: readonly (string | null)[]): string => lines.filter((line) => line !== null).join("\n");
