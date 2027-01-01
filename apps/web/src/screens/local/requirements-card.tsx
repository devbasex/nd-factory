import { INPUT_ANSWER_MAX } from "@nd-factory/contracts/rows/local";
import { ONBOARDING_LIMITS, type RequirementsBody, type RequirementsDraft } from "@nd-factory/contracts/onboarding";
import { contentDigest } from "@nd-factory/core/development/content-digest";
import { onboardingFiles, onboardingIssueText, repositoryBoundDigest } from "@nd-factory/core/development/onboarding-content";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { hasHeadingLine, readRequirementsBody, writeRequirementsBody } from "@nd-factory/core/requirements-body";
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import { type MessageKey, reasonKey, type Translator } from "../../i18n/translate.ts";
import { type LatestDraft, requirementsDraftOf } from "../../transcript/requirements-draft.ts";
import type { AssistantBlock } from "../../transcript/types.ts";
import { Button } from "../../ui/button.tsx";
import { useDraft } from "../../ui/draft.ts";
import { GuideText } from "../../ui/guide-text.tsx";
import { TextField } from "../../ui/text-field.tsx";
import { type ConfirmationAccess, DevelopmentConfirmationContext } from "./development-confirmation-card.tsx";
import type { KeptDrafts } from "./kept-draft.ts";

// 要件の案のカード（docs/nd-factory/onboarding.md の「要件の案を見せて決める」）。4 つの見出しをその場で直し、「作り始める」か「もう少し話す」で、
// 直した文を会話へ送る。「作り始める」は、見えている要件を渡してよい印を先に付ける。Issue とセッションは、その印のある要件からだけ AI が作る。
// Issue は閉じられ、セッションは止められるので、確認は出さない

type Block = Extract<AssistantBlock, { type: "tool_use" }>;

/** 手元の会話が渡す、要件の案に答える入口。送れない所（読むだけの会話・止まったセッション）では null */
export type RequirementsAnswers = {
  latest: LatestDraft | null;
  /** カードから送った文が、まだ会話に載っていない */
  sending: boolean;
  online: boolean;
  busy: boolean;
  send(text: string): void;
  /** この会話の書きかけの置き場。別のページから戻っても、直した所を残す */
  kept: KeptDrafts;
};

export const RequirementsAnswersContext = createContext<RequirementsAnswers | null>(null);

const LISTS = ["first", "later"] as const;
type ListId = (typeof LISTS)[number];
const OTHER: Readonly<Record<ListId, ListId>> = { first: "later", later: "first" };

const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");
/** 残した書きかけを、形が合うときだけ使う */
function keptBody(value: unknown): RequirementsBody | null {
  const body = value as Partial<RequirementsBody> | null;
  return typeof body?.what === "string" && typeof body.usage === "string" && isTexts(body.first) && isTexts(body.later) ? (body as RequirementsBody) : null;
}

/** 送る文にする中身。空の行は送らない */
const trimmed = (body: RequirementsBody): RequirementsBody => {
  const filled = (items: readonly string[]) => items.map((item) => item.trim()).filter((item) => item !== "");
  return { what: body.what.trim(), usage: body.usage.trim(), first: filled(body.first), later: filled(body.later) };
};

/** 見えている要件に、渡してよい印を付ける。渡す先は、決まっている所までを縛る。付けられなければ、その理由の文言を返す */
async function mark({ client, io }: ConfirmationAccess, { headings, destination = null }: RequirementsDraft, written: string): Promise<MessageKey | null> {
  // コマンドは会話に届いた文を読み直して照らすので、同じ読み方を通した中身から要約値を取る
  const files = onboardingFiles(onboardingIssueText(readRequirementsBody(written), headings));
  const idempotency_key = newIdempotencyKey(io.clock);
  const project = destination?.project ?? null;
  const item =
    destination === null || project === null
      ? { digest: destination === null ? contentDigest(files) : repositoryBoundDigest(files, { id: destination.repository_id, visibility: destination.visibility }), repository_id: null, project_id: null, idempotency_key }
      : { digest: contentDigest(files), repository_id: destination.repository_id, project_id: project.project_id, seen: { visibility: destination.visibility, team_id: project.team_id }, idempotency_key };
  const reply = await client.call("development_confirmations.create", [item]).catch(() => null);
  const result = reply?.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
  if (result === undefined) return "local.requirements.markFailed";
  if (result.ok) return null;
  return result.reason === "state_mismatch" ? "local.requirements.changed" : reasonKey(result.reason);
}

type Marking = {
  /** 印を付ける口があるか */
  isAvailable: boolean;
  busy: boolean;
  problem: MessageKey | null;
  /** 見えている要件（written）に印を付け、付いたら onMarked を呼ぶ */
  run: (written: string, onMarked: () => void) => Promise<void>;
};

/** 要件の案に印を付ける操作と、その様子 */
function useMarking(draft: RequirementsDraft): Marking {
  const access = useContext(DevelopmentConfirmationContext);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<MessageKey | null>(null);
  const run = async (written: string, onMarked: () => void): Promise<void> => {
    if (access === null) return;
    setBusy(true);
    setProblem(null);
    const failed = await mark(access, draft, written);
    setBusy(false);
    if (failed === null) onMarked();
    else setProblem(failed);
  };
  return { isAvailable: access !== null, busy, problem, run };
}

/** 作り始められない理由の文 */
function problemsOf(sent: RequirementsBody, headings: RequirementsDraft["headings"], { hasHeading, longest }: { hasHeading: boolean; longest: number }, t: Translator): string[] {
  return [
    ...(sent.what === "" ? [t("local.requirements.emptyWhat", { heading: headings.what })] : []),
    ...(sent.first.length === 0 ? [t("local.requirements.emptyFirst", { heading: headings.first })] : []),
    ...(hasHeading ? [t("local.requirements.headingLine")] : []),
    ...(longest > INPUT_ANSWER_MAX ? [t("local.requirements.tooLong", { max: INPUT_ANSWER_MAX, count: longest })] : []),
  ];
}

export function RequirementsCard({ block }: { block: Block }) {
  const { t } = useI18n();
  const answers = useContext(RequirementsAnswersContext);
  const draft = useMemo(() => requirementsDraftOf(block.result), [block.result]);
  if (draft === null) return null;
  const isOld = answers !== null && answers.latest !== null && answers.latest.id !== block.id;
  const note = isOld ? "replaced" : answers?.latest?.answered === true ? "answered" : answers?.sending === true ? "sending" : null;
  return (
    <section className="nd-requirements-card" data-state={note ?? "open"} aria-label={t("local.requirements.title")}>
      <h3>{t("local.requirements.title")}</h3>
      {note === null ? null : <p className="nd-note">{t(`local.requirements.${note}`)}</p>}
      {/* 送っている間は、取り下げたら続きを直せるよう、隠すだけで外さない */}
      {isOld || note === "answered" ? null : (
        <div hidden={note === "sending"}>
          <DraftForm draft={draft} answers={answers} name={`requirements:${block.id}`} />
        </div>
      )}
      {note === "answered" ? <ForgetKept answers={answers} name={`requirements:${block.id}`} /> : null}
    </section>
  );
}

/** 会話に載った後は、直した文が会話に残っているので、書きかけを消す */
function ForgetKept({ answers, name }: { answers: RequirementsAnswers | null; name: string }) {
  const kept = answers?.kept;
  useEffect(() => kept?.write(name, null), [kept, name]);
  return null;
}

function DraftForm({ draft, answers, name }: { draft: RequirementsDraft; answers: RequirementsAnswers | null; name: string }) {
  const { t } = useI18n();
  const { headings } = draft;
  const [body, setBody] = useState<RequirementsBody>(() => keptBody(answers?.kept.read(name)) ?? draft.body);
  const [talk, setTalk] = useState<string | null>(null);
  const marking = useMarking(draft);
  useDraft(JSON.stringify(body), JSON.stringify(draft.body));
  const change = (next: Partial<RequirementsBody>) => {
    const changed = { ...body, ...next };
    setBody(changed);
    answers?.kept.write(name, changed);
  };
  const sent = trimmed(body);
  const hasHeading = hasHeadingLine(sent.what) || hasHeadingLine(sent.usage);
  const written = hasHeading ? "" : writeRequirementsBody(sent, headings);
  const textOf = (lead: string) => `${lead}\n\n${written}`.trimEnd();
  const beginText = textOf(t("local.requirements.beginText"));
  const talkText = textOf(`${t("local.requirements.talkText")}\n${talk?.trim() ?? ""}`);
  const longest = Math.max(beginText.length, talk === null ? 0 : talkText.length);
  const problems = problemsOf(sent, headings, { hasHeading, longest }, t);
  return (
    <>
      <p className="nd-note">{t("local.requirements.lead")}</p>
      <fieldset className="nd-requirements-fields" disabled={answers === null || marking.busy}>
        <TextField label={headings.what} value={body.what} onChange={(what) => change({ what })} multiline />
        <TextField label={headings.usage} value={body.usage} onChange={(usage) => change({ usage })} multiline />
        {LISTS.map((id) => (
          <ItemList key={id} id={id} heading={headings[id]} body={body} onChange={change} />
        ))}
      </fieldset>
      <DraftNotes draft={draft} firstCount={sent.first.length} />
      {problems.map((problem) => (
        <p key={problem} className="nd-note" data-part="problem">
          {problem}
        </p>
      ))}
      {answers === null ? null : (
        <DraftActions
          answers={answers}
          marking={marking}
          isReady={problems.length === 0}
          onBegin={() => void marking.run(written, () => answers.send(beginText))}
          talk={talk}
          onTalk={setTalk}
          isTalkSendable={!hasHeading && longest <= INPUT_ANSWER_MAX}
          onSendTalk={() => answers.send(talkText)}
        />
      )}
    </>
  );
}

/** 要件の案に添える知らせ */
function DraftNotes({ draft, firstCount }: { draft: RequirementsDraft; firstCount: number }) {
  const { t, guideMode } = useI18n();
  return (
    <>
      {firstCount > ONBOARDING_LIMITS.first_scope ? <p className="nd-note" data-part="many">{t("local.requirements.many", { count: firstCount, limit: ONBOARDING_LIMITS.first_scope })}</p> : null}
      {draft.ai_decided.length === 0 ? null : (
        <details open={guideMode !== "beginner"} data-part="ai-decided">
          <summary>{t("local.requirements.aiDecided", { count: draft.ai_decided.length })}</summary>
          <p className="nd-note">{t("local.requirements.aiDecidedNote")}</p>
          <ul>
            {draft.ai_decided.map((text, i) => (
              <li key={i}>{text}</li>
            ))}
          </ul>
        </details>
      )}
      {draft.repository === null ? <p className="nd-note"><GuideText text={t("local.requirements.noRepository")} /></p> : null}
      {draft.destination?.visibility === "public" ? <p className="nd-note" data-part="public"><GuideText text={t("local.requirements.public")} /></p> : null}
    </>
  );
}

type ActionsProps = {
  answers: RequirementsAnswers;
  marking: Marking;
  /** 作り始められる案か */
  isReady: boolean;
  onBegin: () => void;
  /** 直したいことの書きかけ。閉じていれば null */
  talk: string | null;
  onTalk: (talk: string | null) => void;
  isTalkSendable: boolean;
  onSendTalk: () => void;
};

/** 「作り始める」と「もう少し話す」 */
function DraftActions({ answers, marking, isReady, onBegin, talk, onTalk, isTalkSendable, onSendTalk }: ActionsProps) {
  const { t } = useI18n();
  return (
    <>
      <div className="nd-requirements-actions">
        <Button variant="primary" needsConnection={!answers.online} disabled={!marking.isAvailable || answers.busy || !isReady} busy={marking.busy} onClick={onBegin}>
          {t("local.requirements.begin")}
        </Button>
        <Button aria-expanded={talk !== null} onClick={() => onTalk(talk === null ? "" : null)}>
          {t("local.requirements.talk")}
        </Button>
      </div>
      {marking.problem === null ? null : <p role="alert">{t(marking.problem)}</p>}
      {talk === null ? (
        <p className="nd-note">{t("local.requirements.beginNote")}</p>
      ) : (
        <div data-part="talk">
          <TextField label={t("local.requirements.talkField")} value={talk} onChange={onTalk} multiline />
          <Button needsConnection={!answers.online} disabled={answers.busy || marking.busy || !isTalkSendable || talk.trim() === ""} onClick={onSendTalk}>
            {t("local.requirements.talkSend")}
          </Button>
        </div>
      )}
    </>
  );
}

type ListProps = { id: ListId; heading: string; body: RequirementsBody; onChange: (next: Partial<RequirementsBody>) => void };

/** 1 行に 1 つの並び。行はもう一方の並びの終わりへ移せる */
function ItemList({ id, heading, body, onChange }: ListProps) {
  const { t } = useI18n();
  const items = body[id];
  const other = OTHER[id];
  const without = (at: number) => items.filter((_, i) => i !== at);
  const move = id === "first" ? ({ text: "toLater", label: "toLaterLabel" } as const) : ({ text: "toFirst", label: "toFirstLabel" } as const);
  return (
    <section data-part={id} aria-label={heading}>
      <h4>{heading}</h4>
      <ul className="nd-requirements-items">
        {items.map((item, i) => (
          <li key={i}>
            <input
              aria-label={t("local.requirements.item", { heading, number: i + 1 })}
              value={item}
              onChange={(event) => onChange({ [id]: items.map((one, at) => (at === i ? event.target.value : one)) })}
            />
            <Button aria-label={t(`local.requirements.${move.label}`, { text: item })} onClick={() => onChange({ [id]: without(i), [other]: [...body[other], item] })}>
              {t(`local.requirements.${move.text}`)}
            </Button>
            <Button aria-label={t("local.requirements.removeLabel", { text: item })} onClick={() => onChange({ [id]: without(i) })}>
              {t("local.requirements.remove")}
            </Button>
          </li>
        ))}
      </ul>
      <Button aria-label={t("local.requirements.addLabel", { heading })} onClick={() => onChange({ [id]: [...items, ""] })}>
        {t("local.requirements.add")}
      </Button>
    </section>
  );
}
