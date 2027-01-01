import { tokensText } from "@nd-factory/contracts/local-session-status";
import { useI18n } from "../../i18n/context.ts";
import { GithubRef } from "../../ui/github-ref.tsx";
import { MoneyText } from "../../ui/money-text.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { RemainingNote } from "../shared/truncated-note.tsx";
import { minutesOf, type QueueEntry, type QueueRun, type StateLabel, stepLabel } from "./queue-view.ts";

// 実行の詳細（queue-panel.tsx の RunDetailBody）のうち、実行の記録だけから描く所

export function Label({ label }: { label: StateLabel }) {
  const { t } = useI18n();
  return <>{"key" in label ? t(label.key) : label.text}</>;
}

/** 実行の PR・トークン量・費用・始めた時刻・更新の時刻。費用は、従量で払った分だけを出す */
export function RunFigures({ run, github, frozenAt }: { run: QueueRun; github: string | null; frozenAt: string | null }) {
  const { t } = useI18n();
  return (
    <>
      {run.pr === null ? null : (
        <span data-part="run-pr">
          <GithubRef repo={github} number={run.pr}>
            {t("local.queue.run.pr", { pr: run.pr })}
          </GithubRef>
        </span>
      )}
      {run.tokens === undefined ? null : (
        <span data-part="run-tokens">{t("local.queue.run.tokens", { used: tokensText(run.tokens.used), cached: tokensText(run.tokens.cache_read) })}</span>
      )}
      {run.usd_metered === undefined ? null : (
        <span>
          {t("local.queue.run.cost")} <MoneyText amount={run.usd_metered} currency="USD" />
        </span>
      )}
      {run.started_at === null ? null : (
        <span className="nd-note">
          {/* 「12 分前」は時間とともに進むので、一時停止中は時刻で出す */}
          {t("local.queue.run.started")} <TimeText iso={run.started_at} mode={frozenAt === null ? "relative" : "absolute"} />
        </span>
      )}
      <span className="nd-note">
        {t("local.queue.run.updated")} <TimeText iso={run.updated_at} mode="relative" />
      </span>
    </>
  );
}

type Step = NonNullable<QueueRun["steps"]>[number];

/** 工程ごとの経過が無いとき。版のせいにする文は、NDF が本当に返さなかったときだけ。読まなかったもの（前の nd ランタイムを含む）は、開いている間に読み込む（#1371） */
function StepsMissing({ run }: { run: QueueRun }) {
  const { t } = useI18n();
  return (
    <>
      {run.step === null ? null : <p>{t("local.queue.run.step", { step: run.step })}</p>}
      {run.steps_missing === "unsupported" ? (
        <p className="nd-note" data-part="run-no-steps">{t("local.queue.run.noSteps")}</p>
      ) : (
        <p className="nd-note" data-part="run-steps-loading">{t("local.queue.run.stepsLoading")}</p>
      )}
    </>
  );
}

/** 工程の状態。entry は実行の行、answerable は承認や質問に今答えられるか */
function stateOfStep({ state }: Step, { group, state: now }: Pick<QueueEntry, "group" | "state">, answerable: boolean): StateLabel {
  // 中断した実行の工程を、動いているように見せない
  if (state === "running" && group === "paused") return { key: "local.queue.result.paused" };
  // 承認の工程も、答えられる行が無ければ「承認待ち」と出さない（#2095）
  return state === "waiting" && !answerable ? now : stepLabel(state);
}

function StepRow({ step, label }: { step: Step; label: StateLabel }) {
  const { t } = useI18n();
  return (
    <li className="nd-local-row" data-step={step.id} data-step-state={step.state}>
      <p className="nd-local-meta">
        <code>{step.id}</code>
        <span>{step.label}</span>
        <span>
          <Label label={label} />
        </span>
        {step.seconds === null ? null : <span className="nd-note">{t("local.queue.run.duration", minutesOf(step.seconds))}</span>}
        {step.retries === 0 ? null : <span className="nd-note">{t("local.queue.run.retries", { count: step.retries })}</span>}
      </p>
      {step.output === null ? null : (
        <>
          <p className="nd-note">
            {t("local.queue.run.output")}
            {step.output.truncated ? ` ${t("local.queue.run.truncated")}` : ""}
          </p>
          <pre className="nd-run-output">{step.output.text}</pre>
        </>
      )}
    </li>
  );
}

/** 工程の並び・状態・かかった時間・失敗した工程の出力の末尾 */
export function RunStepList({ run, entry, answerable }: { run: QueueRun; entry: Pick<QueueEntry, "group" | "state">; answerable: boolean }) {
  const { t } = useI18n();
  if (run.steps === null) return <StepsMissing run={run} />;
  return (
    <section aria-label={t("local.queue.run.steps")}>
      <h4>{t("local.queue.run.steps")}</h4>
      <ol className="nd-local-rows" data-part="run-steps">
        {run.steps.map((step) => (
          <StepRow key={step.id} step={step} label={stateOfStep(step, entry, answerable)} />
        ))}
      </ol>
      <RemainingNote remaining={run.steps_rest} all={t("local.queue.rest.steps", { number: run.issue })} />
    </section>
  );
}
