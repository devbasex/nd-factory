import { type ReactNode, useContext, useEffect, useId, useRef, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import { isDevelopmentConfirmationCall } from "../../transcript/development-confirmation.ts";
import { isDevelopmentProgressCall } from "../../transcript/development-progress.ts";
import { isRequirementsCall } from "../../transcript/requirements-draft.ts";
import { isSafetyCall } from "../../transcript/safety.ts";
import { shownUnits } from "../../transcript/shown.ts";
import type { AgentCall } from "../../transcript/subagent.ts";
import type { AssistantBlock, AssistantUnit, DisplayUnit, LocalSessionRow, ToolResult } from "../../transcript/types.ts";
import { ImageView, type ImageLoader } from "./image-view.tsx";
import { MessageMarkdown } from "./message-text.tsx";
import { QuestionCard } from "./question-card.tsx";
import { DevelopmentConfirmationCard } from "./development-confirmation-card.tsx";
import { DevelopmentProgressCard } from "./development-progress-card.tsx";
import { RequirementsCard } from "./requirements-card.tsx";
import { LearnCard } from "./learn-card.tsx";
import { LearnContext } from "./learn-talk.ts";
import { SafetyCard, useSafetyCards } from "./safety-card.tsx";
import { DiffText } from "../shared/diff-text.tsx";
import { RemainingNote } from "../shared/truncated-note.tsx";
import { foldText, looksLikeDiff } from "./text-fold.ts";
import { TranscriptDetailContext } from "./transcript-detail.ts";
import { UnitView } from "./unit-view.tsx";

// ツールの呼び出しと結果の描き方（docs/nd-factory/detail/local-conversation.md の「決めたことと理由」）。すべて React の要素で描き、文は文字としてだけ出す

type ToolUse = Extract<AssistantBlock, { type: "tool_use" }>;

/**
 * サブエージェントの会話の読み出し。購読を外すと読み出しを止める（`useTranscript` の流れから `LocalSession` が作る）。
 * onClose は、同時に開ける数を超えて読み出しの側が閉じたときに呼ばれる
 */
type SubagentStream = { subscribe(onUnits: (units: readonly DisplayUnit[]) => void, onClose: () => void): () => void };
export type SubagentSource = {
  find(call: Pick<AgentCall, "id" | "resultAgentId">): LocalSessionRow | null;
  // 上限で切って一覧に載らず、find で引けない会話の数。切っていなければ 0
  remaining(): number;
  open(row: LocalSessionRow): SubagentStream;
  // その会話の中の画像の読み口。会話を開いている間だけ読める
  images(row: LocalSessionRow): ImageLoader;
};

/** サブエージェントの会話を持たない流れ。会話の行が見つからないものとして描く */
export const NO_SUBAGENTS: SubagentSource = {
  find: () => null,
  remaining: () => 0,
  open: () => ({ subscribe: () => () => {} }),
  images: () => ({ load: () => Promise.reject(new Error("サブエージェントの会話が無い")) }),
};

const TOOL_OUTPUT_FOLD = { lines: 20, chars: 2000 };

/** 畳んだ見出しの行と、開いたときの中身。中身は開くまで描かない。control を渡すと、開閉を呼び出し元が持つ */
export function Disclosure({
  label,
  badge,
  control,
  children,
}: {
  label: ReactNode;
  badge?: ReactNode;
  control?: { open: boolean; onToggle: (open: boolean) => void };
  children: ReactNode;
}) {
  const [own, setOwn] = useState(false);
  const open = control?.open ?? own;
  const body = useId();
  const toggle = () => (control?.onToggle ?? setOwn)(!open);
  return (
    <div className="nd-disclosure" data-open={open}>
      <div className="nd-disclosure-head">
        <button type="button" aria-expanded={open} aria-controls={body} onClick={toggle}>
          <span aria-hidden="true">{open ? "▾" : "▸"}</span> {label}
        </button>
        {badge}
      </div>
      <div id={body}>{open ? children : null}</div>
    </div>
  );
}

type FoldedProps = {
  text: string;
  limit: { lines: number; chars: number };
  // plain は文字として、code は等幅の枠で、diff は等幅の枠で行ごとに色を付けて出す
  variant: "plain" | "code" | "diff";
  error?: boolean;
  // plain の文の描き方。無ければ文字のまま
  render?: (shown: string) => ReactNode;
};

/** 長い文を頭だけにして「残り N 行を表示」で全部を出す。文は変えず、色は CSS のクラスだけで付ける */
export function FoldedText({ text, limit, variant, error = false, render }: FoldedProps) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const { head, restLines } = foldText(text, limit);
  const shown = expanded ? text : head;
  const body = variant === "diff" ? <DiffText text={shown} /> : shown;
  const content =
    variant === "plain" ? (
      <div className="nd-plain">{render === undefined ? body : render(shown)}</div>
    ) : (
      <div className="nd-scroll nd-code" tabIndex={0} data-error={error}>
        <pre>{body}</pre>
      </div>
    );
  return (
    <>
      {content}
      {!expanded && restLines > 0 ? (
        <button type="button" className="nd-fold-more" onClick={() => setExpanded(true)}>
          {t("local.render.showRest", { count: restLines })}
        </button>
      ) : null}
    </>
  );
}

const str = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** ツールの名前と入力から 1 行の要約を作る。入力の形が違えば名前だけ（WebFetch の URL もリンクにしない） @internal */
export function toolSummary(name: string, input: unknown): string {
  if (!isObject(input)) return name;
  const key = { Bash: "command", Read: "file_path", Edit: "file_path", Write: "file_path", Grep: "pattern", Glob: "pattern", WebFetch: "url" }[name];
  const value = key === undefined ? null : str(input[key]);
  if (value === null) return name;
  return `${name}: ${name === "Bash" ? (value.split("\n")[0] ?? "") : value}`;
}

/** ツールの結果の文を畳み、差分の色を付け、画像を「画像を表示」の形で出す */
export function ToolOutput({ result, images }: { result: ToolResult; images: ImageLoader }) {
  return (
    <div className="nd-tool-output" data-error={result.isError}>
      {result.parts.map((part, i) => {
        if (part.type === "image") return <ImageView key={i} image={part.ref} images={images} />;
        const text = part.type === "text" ? part.text : part.json;
        const variant = part.type === "text" && looksLikeDiff(text) ? "diff" : "code";
        return <FoldedText key={i} text={text} limit={TOOL_OUTPUT_FOLD} variant={variant} error={result.isError} />;
      })}
    </div>
  );
}

function ResultBadge({ result }: { result: ToolResult | null }) {
  if (result === null) return <StatusBadge tone="pending" labelKey="local.render.toolWaiting" />;
  return result.isError ? <StatusBadge tone="failed" labelKey="local.render.toolError" /> : <StatusBadge tone="done" labelKey="local.render.toolOk" />;
}

function pretty(value: unknown): string | null {
  try {
    return JSON.stringify(value, null, 2) ?? null;
  } catch {
    return null;
  }
}

function ToolInput({ block }: { block: ToolUse }) {
  const { t } = useI18n();
  const input = block.input;
  if (block.name === "Edit" && isObject(input) && typeof input["old_string"] === "string" && typeof input["new_string"] === "string") {
    return (
      <>
        <p className="nd-note">{t("local.render.editBefore")}</p>
        <FoldedText text={input["old_string"]} limit={TOOL_OUTPUT_FOLD} variant="code" />
        <p className="nd-note">{t("local.render.editAfter")}</p>
        <FoldedText text={input["new_string"]} limit={TOOL_OUTPUT_FOLD} variant="code" />
      </>
    );
  }
  const json = pretty(input);
  return (
    <>
      <p className="nd-note">{t("local.render.toolInput")}</p>
      {json === null ? <p className="nd-plain">{String(input)}</p> : <FoldedText text={json} limit={TOOL_OUTPUT_FOLD} variant="code" />}
    </>
  );
}

/** ツールの呼び出し。要約と結果の状態を 1 行で出し、開くと入力と結果を出す。サブエージェントと問いと守りの検査の結果と要件の案と学ぶ問いは別のカードにする */
export function ToolCallCard({ block, images, subagents }: { block: ToolUse; images: ImageLoader; subagents: SubagentSource }) {
  const { t } = useI18n();
  const safetyCards = useSafetyCards();
  const learn = useContext(LearnContext);
  const developmentStart = useContext(FeatureFlagsContext).get("development_start") === true;
  if (block.name === "Agent" || block.name === "Task") return <SubagentCard block={block} images={images} subagents={subagents} />;
  if (block.name === "AskUserQuestion") return <QuestionCard block={block} />;
  if (safetyCards && isSafetyCall(block)) return <SafetyCard block={block} />;
  if (learn?.cards.has(block.id) === true) return <LearnCard block={block} />;
  if (isRequirementsCall(block)) return <RequirementsCard block={block} />;
  if (developmentStart && isDevelopmentConfirmationCall(block)) return <DevelopmentConfirmationCard block={block} />;
  if (developmentStart && isDevelopmentProgressCall(block)) return <DevelopmentProgressCard block={block} />;
  return (
    <div className="nd-tool-card" data-tool={block.name} data-error={block.result?.isError === true}>
      <Disclosure label={toolSummary(block.name, block.input)} badge={<ResultBadge result={block.result} />}>
        <ToolInput block={block} />
        {block.result === null ? null : (
          <>
            <p className="nd-note">{t("local.render.toolResult")}</p>
            <ToolOutput result={block.result} images={images} />
          </>
        )}
      </Disclosure>
    </div>
  );
}

const toolCalls = (unit: AssistantUnit): readonly ToolUse[] => unit.blocks.filter((block) => block.type === "tool_use");

/** 続いたツールの実行の 1 行。件数・種類ごとの数（多い順）・実行中と失敗を出し、開くと 1 回ごとの行（children）を出す */
export function ToolGroupCard({ units, children }: { units: readonly AssistantUnit[]; children: ReactNode }) {
  const { t } = useI18n();
  const calls = units.flatMap(toolCalls);
  const counts = new Map<string, number>();
  for (const { name } of calls) counts.set(name, (counts.get(name) ?? 0) + 1);
  const tools = [...counts].sort(([, a], [, b]) => b - a).map(([name, count]) => `${name} ${count}`).join(t("local.render.toolGroupSeparator"));
  const label = t("local.render.toolGroup", { count: calls.length, tools });
  const failed = calls.filter((call) => call.result?.isError === true).length;
  return (
    <div className="nd-tool-card" data-tool="group">
      <Disclosure
        label={<span title={label}>{label}</span>}
        badge={
          <>
            {calls.some((call) => call.result === null) ? <StatusBadge tone="running" labelKey="local.render.toolGroupRunning" /> : null}
            {failed > 0 ? <StatusBadge tone="failed" text={t("local.render.toolGroupFailed", { count: failed })} /> : null}
          </>
        }
      >
        {children}
      </Disclosure>
    </div>
  );
}

// 本体の発言と、ツールの呼び出しの数。読んだ後の見出しに添える
function countUnits(units: readonly DisplayUnit[]): { messages: number; tools: number } {
  let messages = 0;
  let tools = 0;
  for (const unit of units) {
    if (unit.kind === "human" || unit.kind === "assistant") messages += 1;
    if (unit.kind === "assistant") tools += toolCalls(unit).length;
  }
  return { messages, tools };
}

/** 会話の行が引けないとき。一覧を上限で切っていれば、PC に無いとは言い切れないので、残りの数と全部を見る方法を出す */
function MissingSubagent({ remaining }: { remaining: number }) {
  const { t } = useI18n();
  if (remaining === 0) return <p className="nd-note">{t("local.render.subagentMissing")}</p>;
  return (
    <>
      <p className="nd-note">{t("local.render.subagentUnlisted")}</p>
      <RemainingNote remaining={remaining} all={t("local.render.subagentRest")} />
    </>
  );
}

function SubagentConversation({ block, subagents }: { block: ToolUse; subagents: SubagentSource }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [units, setUnits] = useState<readonly DisplayUnit[] | null>(null);
  const row = subagents.find({ id: block.id, resultAgentId: block.resultAgentId });
  const detail = useContext(TranscriptDetailContext);
  const safetyCards = useSafetyCards();

  // 開いたときだけ読み出しを始め、閉じるか外れたら止める。行は一覧を読み直すたびに別のオブジェクトになるので、
  // 同じ会話を指す間は購読を作り直さないよう、会話を決める ID だけを依存値にする
  const rowRef = useRef(row);
  rowRef.current = row;
  const threadKey = row === null ? null : `${row.container_id}/${row.session_id}/${row.agent_id ?? ""}`;
  useEffect(() => {
    const target = rowRef.current;
    if (!open || threadKey === null || target === null) return;
    return subagents.open(target).subscribe(setUnits, () => setOpen(false));
  }, [open, threadKey, subagents]);

  const counts = units === null ? null : countUnits(units);
  return (
    <Disclosure
      label={t("local.render.subagentThread")}
      badge={counts === null ? null : <span className="nd-note">{t("local.render.subagentCount", counts)}</span>}
      control={{ open, onToggle: setOpen }}
    >
      {row === null ? (
        <MissingSubagent remaining={subagents.remaining()} />
      ) : (
        (units === null ? [] : shownUnits(units, detail, safetyCards)).map((unit) => <UnitView key={unit.key} unit={unit} images={subagents.images(row)} subagents={subagents} />)
      )}
    </Disclosure>
  );
}

/** サブエージェントのカード。結果（最後の報告）は Markdown で描き、サブエージェントの会話は開いたときだけ読む @internal */
export function SubagentCard({ block, images, subagents }: { block: ToolUse; images: ImageLoader; subagents: SubagentSource }) {
  const { t } = useI18n();
  const description = isObject(block.input) ? (str(block.input["description"]) ?? block.name) : block.name;
  const report = block.result?.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n\n") ?? "";
  return (
    <div className="nd-tool-card" data-tool="subagent" data-error={block.result?.isError === true}>
      <Disclosure label={t("local.render.subagent", { description })} badge={<ResultBadge result={block.result} />}>
        {report.length > 0 ? <MessageMarkdown markdown={report} /> : null}
        {block.result?.parts.map((part, i) => (part.type === "image" ? <ImageView key={i} image={part.ref} images={images} /> : null))}
        <SubagentConversation block={block} subagents={subagents} />
      </Disclosure>
    </div>
  );
}
