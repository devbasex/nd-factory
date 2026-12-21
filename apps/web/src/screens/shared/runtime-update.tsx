import { displayVersion } from "@nd-factory/contracts/version";
import type { ReactNode } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import type { RouteId } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { WorkingNote } from "../../ui/working-note.tsx";
import { type MachineNotice, machineNotices } from "../local/machine-notices.ts";
import { MachineNotices } from "../local/machine-status.tsx";
import { StartButton } from "./machine-stop.tsx";
import { useSettingsAction } from "./settings-action.ts";
import { usePollWhile } from "./poll.ts";
import { ActionNotes, AskDialog } from "./settings-parts.tsx";

// 所有PC の nd ランタイムの更新（#700。runtime-update.md の「フロントからの更新」）。R19 の動作環境と、更新を求める帯（枠のセッションの一覧と R17）が使う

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

const stageOf = (state: State | null) => (state === null || state.phase === "succeeded" || state.phase === "failed" ? null : STAGES[state.phase]);

type Props<R extends RouteId> = {
  machine: Machine;
  client: RouteClient<R>;
  io: ScreenIo;
  returnTo: string;
  reload: () => void;
  // 更新の手順（PC での打ち直し）へ進む部品。要るときだけ出す
  steps: ReactNode;
  // 枠の一覧と会話の帯。自分で読み直している画面なのでここでは読み直さず、急がない更新（まだ最小の版を満たす）は勧めない
  band?: boolean;
};

// 帯は、自動の更新がすぐ入れる版まで勧めない
const offered = (machine: Machine, band: boolean): string | null => (band && !machine.runtime_outdated ? null : (machine.runtime_update?.available_version ?? null));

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
  const problem = state?.phase === "failed" && state.problem !== null ? PROBLEMS[state.problem] : null;
  const done = state?.phase === "succeeded" && now() - Date.parse(state.at) < DONE_SHOWN_MS;
  if (available === null && problem === null && !done) return null;
  return (
    <div data-part="runtime-update" data-phase={state?.phase}>
      {done ? <p role="status">{t("local.runtimeUpdate.done", { version: displayVersion(machine.runtime_version ?? state.version) })}</p> : null}
      {problem === null || state === null ? null : <p role="alert">{t(problem.key, { version: displayVersion(state.version) })}</p>}
      {available === null ? null : <p>{t("local.runtimeUpdate.available", { version: displayVersion(available) })}</p>}
      {available !== null && !update.supported ? <p className="nd-note">{t("local.runtimeUpdate.unsupported")}</p> : null}
      {/* 帯で失敗を知らせるときも、その場でやり直せるようにする */}
      {update.supported && (available !== null || (problem !== null && update.available_version !== null)) ? <UpdateButton machine={machine} client={client} io={io} returnTo={returnTo} reload={reload} /> : null}
      {problem?.manual === true || (available !== null && !update.supported) ? steps : null}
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

/** マシンの状態の文言と、nd ランタイムの更新。更新の部品が手を出さないときだけ、版の文言に更新の手順を添える。休止中の文言には「戻す」を添える */
export function MachineAlerts<R extends RouteId>({ notices, ...props }: Props<R> & { notices?: readonly MachineNotice[] }) {
  const { machine, steps } = props;
  const update = machine.runtime_update ?? null;
  const handled = update !== null && (update.available_version !== null || stageOf(update.state) !== null);
  return (
    <>
      <MachineNotices
        notices={notices ?? machineNotices(machine)}
        action={(notice) => {
          if (notice.kind === "rested") return <StartButton {...props} />;
          return notice.kind === "outdated" && !handled ? steps : null;
        }}
      />
      <RuntimeUpdate {...props} />
    </>
  );
}
