import type { UnderstandingStage } from "@nd-factory/contracts/values";
import { useContext, useMemo, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import { type LearnQuestion, learnQuestionOf } from "../../transcript/learn.ts";
import type { AssistantBlock } from "../../transcript/types.ts";
import { Button } from "../../ui/button.tsx";
import { type RefRepo, RefRepoContext } from "../../ui/github-ref.tsx";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { LearnContext, type LearnTalk } from "./learn-talk.ts";

// 学ぶ問いのカード（docs/nd-factory/beginner-mode.md の「学ぶ問いのカード」）。気づき・理由・問いを出し、答えると起きることと理由を見せる。
// 答えは会話へ送らず、理解の記録の段だけを進める。工程は答えを待たない

type Block = Extract<AssistantBlock, { type: "tool_use" }>;
type Option = LearnQuestion["options"][number];

/** カードの進み。told は「説明してほしい」を読んだか、later は「あとで」で畳んだか */
type Step = { picked: string | null; reason: string | null; told: boolean; later: boolean };
const START: Step = { picked: null, reason: null, told: false, later: false };

const nameOf = (option: Option): string => option.shown ?? option.label;

/** 問いの Issue の owner/name#番号。まだ Issue の無い問いと、リポジトリが分からないときと、課題を Redmine で管理するときは無し */
function issueRefOf({ about }: LearnQuestion, { repo, repositories = [], redmine }: RefRepo): string | undefined {
  if (about === null) return undefined;
  const name = about.repo.split("/").at(-1);
  const found = [...(repo === null ? [] : [repo]), ...repositories].find((one) => one.split("/")[1] === name);
  return found === undefined || redmine !== null ? undefined : `${found}#${about.issue}`;
}

/** 起きることと理由。NDF の問いは正解の印を持たないので、どれを選んでいても、選択肢ごとに同じ形で出す */
function Outcomes({ options, step }: { options: readonly Option[]; step: Step }) {
  const { t } = useI18n();
  return (
    <div role="status" data-part="outcomes">
      <p>{t("local.learn.outcomes")}</p>
      <ul>
        {options.map((option) => (
          <li key={option.label}>
            <strong className="nd-plain">{nameOf(option)}</strong>
            {option.label === step.picked ? <span className="nd-note"> {t("local.learn.picked")}</span> : null}
            <p className="nd-plain">{option.changes}</p>
            <p className="nd-plain nd-note">{t("local.learn.because", { reason: option.reason })}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}

function OpenCard({ id, question, learn, step, setStep }: { id: string; question: LearnQuestion; learn: LearnTalk; step: Step; setStep: (step: Step) => void }) {
  const { t } = useI18n();
  const { client, io, returnTo, online } = learn;
  const issue = issueRefOf(question, useContext(RefRepoContext));
  const action = useSettingsAction(client, io, { returnTo, failed: "local.learn.failed" });
  const { aspect: viewpoint, options } = question;
  const picked = options.find(({ label }) => label === step.picked) ?? null;
  // 選択肢の順のままだと、並びから分かってしまうので並べ替える
  const reasons = useMemo(() => [...new Set(options.map(({ reason }) => reason))].toSorted(), [options]);
  const revealed = step.told || step.reason !== null || (picked !== null && reasons.length < 2);
  const stageOf = (now: Step): Exclude<UnderstandingStage, "not_discussed"> =>
    now.reason !== null && options.some(({ label, reason }) => label === now.picked && reason === now.reason) ? "explained" : "discussed";
  const record = (now: Step) => {
    const stage = stageOf(now);
    action.run("understandings.advance", { viewpoint, stage, ...(issue === undefined ? {} : { issue }) }, { ids: {} }, { key: "local.learn.recorded", params: { stage: t(`understanding.stages.${stage}`) } });
  };
  const answer = (change: Partial<Step>) => {
    const now = { ...step, ...change };
    setStep(now);
    record(now);
  };
  const title = `learn-${id}`;

  return (
    <section className="nd-learn-card" data-viewpoint={viewpoint} aria-labelledby={title}>
      <p className="nd-note" id={title}>
        {t("local.learn.title", { viewpoint: t(`understanding.viewpoints.${viewpoint}`) })}
      </p>
      <p data-part="notice">{t(`local.learn.notices.${viewpoint}`)}</p>
      <p data-part="why">{t(`local.learn.whys.${viewpoint}`)}</p>
      <p data-part="question">
        <strong className="nd-plain">{question.question}</strong>
      </p>
      {revealed ? (
        <Outcomes options={options} step={step} />
      ) : (
        <div className="nd-learn-choices" role="group" aria-label={question.question} data-part="options">
          {options.map((option) => (
            <Button key={option.label} disabled={!online} busy={action.busy} aria-pressed={option.label === step.picked} onClick={() => answer({ picked: option.label })}>
              {nameOf(option)}
            </Button>
          ))}
        </div>
      )}
      {picked === null || revealed ? null : (
        <div data-part="reasons">
          <p className="nd-plain" role="status">
            {t("local.learn.changes", { changes: picked.changes })}
          </p>
          <p>{t("local.learn.askReason")}</p>
          <div className="nd-learn-choices" role="group" aria-label={t("local.learn.askReason")}>
            {reasons.map((reason) => (
              <Button key={reason} disabled={!online} busy={action.busy} onClick={() => answer({ reason })}>
                {reason}
              </Button>
            ))}
          </div>
        </div>
      )}
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
      <p className="nd-learn-choices">
        {action.note?.alert === true ? (
          <Button disabled={!online} busy={action.busy} onClick={() => record(step)}>
            {t("common.retry")}
          </Button>
        ) : null}
        {revealed ? null : (
          <Button needsConnection={!online} busy={action.busy} onClick={() => answer({ told: true })}>
            {t("local.learn.explain")}
          </Button>
        )}
        <Button onClick={() => setStep({ ...step, later: true })}>{t("local.learn.later")}</Button>
      </p>
      <p className="nd-note">{t("local.learn.optional")}</p>
    </section>
  );
}

function Card({ id, question, learn }: { id: string; question: LearnQuestion; learn: LearnTalk }) {
  const { t } = useI18n();
  const [step, setStep] = useState<Step>(() => ({ ...START, ...(learn.steps.read(id) as Partial<Step> | null) }));
  // 説明できた観点を、このカードで開いたか、このカードで答えたところか。答えた直後に畳んで、理由を隠さない
  const [opened, setOpened] = useState(false);
  const change = (next: Step) => {
    setStep(next);
    setOpened(!next.later);
    learn.steps.write(id, next);
  };
  const folded = step.later ? "later" : learn.explained.has(question.aspect) && !opened ? "explained" : null;
  if (folded === null) return <OpenCard id={id} question={question} learn={learn} step={step} setStep={change} />;
  const label = t(`local.learn.folded.${folded}`, { viewpoint: t(`understanding.viewpoints.${question.aspect}`) });
  return (
    <p className="nd-learn-line" data-folded={folded}>
      {label}{" "}
      <Button aria-label={t("local.learn.openLabel", { label })} aria-expanded={false} onClick={() => change({ ...step, later: false })}>
        {t("local.learn.open")}
      </Button>
    </p>
  );
}

/** 学ぶ問い。カードで出す呼び出し（LearnTalk の cards）にだけ使う */
export function LearnCard({ block }: { block: Block }) {
  const learn = useContext(LearnContext);
  const question = useMemo(() => learnQuestionOf(block.result), [block.result]);
  return learn === null || question === null ? null : <Card id={block.id} question={question} learn={learn} />;
}
